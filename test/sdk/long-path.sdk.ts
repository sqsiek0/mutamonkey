import assert from "node:assert/strict";
import { cpSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import type { VerdictRecord } from "../../src/run/verdict-record.ts";
import { projectDir, runCli } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey, isSimulatorOrClient, leftovers, processes } from "../helpers/sdk-processes.ts";

// Slow test on the real SDK (`npm run test:sdk`), issues #76 and #81: on SDK 9.2.0 `shell push` cannot open a PRG whose
// absolute path is long, exits 0 anyway, and monkeydo waits for an app that never starts (mutamonkey.prg: 257 characters
// passed, 261 failed). Other SDK tests
// copy projects into short temporary directories, so here the project lies deep enough that every PRG path of the run
// is over that length. The default --out lies in the user cache directory (#94), outside the project, so the run writes
// to the project's own `.mutamonkey` instead (#102).
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;
const PROJECT_PATH_LENGTH = 200;
const LONG_PRG_PATH = 270;
const PRG = join("build", "mutamonkey.prg");

// A directory under `base` whose absolute path has at least `length` characters, in segments below the name limit.
function deepDir(base: string, length: number): string {
  let dir = base;
  while (dir.length < length) {
    const segment = Math.max(1, Math.min(60, length - dir.length - 1));
    dir = join(dir, "d".repeat(segment));
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("run with long paths on the real SDK", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("covered mutants are Killed, not Timeout, when the PRG path is long (#76)", { timeout: 600_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = deepDir(projectDir(t), PROJECT_PATH_LENGTH);
    cpSync(resolve(import.meta.dirname, "..", "..", "examples", "validation"), project, { recursive: true });

    const out = join(project, ".mutamonkey");
    const args = ["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--out", out, "--scope", "source/Intervals.mc", "--limit", "2", "--no-color"];
    const result = runCli(args, { cwd: project });
    t.diagnostic(`stdout:\n${result.stdout}`);
    if (result.stderr !== "") t.diagnostic(`stderr:\n${result.stderr}`);

    const runDir = runDirOf(project, out);
    const record = runRecord(project, out);
    assert.ok(join(runDir, record.baseline?.attempt ?? "", PRG).length > LONG_PRG_PATH, "the baseline PRG path is long");
    // --limit leaves NotRun(limit) mutants, so the assessment is partial (code 2); a hanging baseline gives code 3.
    assert.equal(result.code, 2, result.stderr);
    const attempted = record.mutants.filter((entry) => readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json")).state !== "NotRun(limit)");
    assert.equal(attempted.length, 2);
    for (const entry of attempted) {
      assert.ok(join(runDir, entry.dir, "attempts", "0001", PRG).length > LONG_PRG_PATH, `${entry.dir}: the PRG path is long`);
      const verdict = readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json"));
      assert.equal(verdict.state, "Killed", `${entry.dir}: ${verdict.reason}`);
    }
    assert.deepEqual(leftovers(sdkDir, before), [], "no simulator or monkeydo is left after the run");
  });
});
