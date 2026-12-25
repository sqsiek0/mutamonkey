import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { exampleDir, projectDir, runCli } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey, isSimulatorOrClient, leftovers, portListening, processes } from "../helpers/sdk-processes.ts";
import { waitFor } from "../helpers/wait.ts";

// Slow test on the real SDK (`npm run test:sdk`): a run next to a simulator someone else runs on the default port 1234,
// as another project's QA does. The run talks only to its own sessions and leaves the foreign simulator alone.
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;
const DEFAULT_PORT = 1234;

type Tests = { readonly kind: string; readonly simulator: { readonly port: number; readonly stop: { readonly termination: string } } | null };

describe("run next to a foreign simulator on the real SDK", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("a run with a simulator on port 1234 uses its own sessions and leaves the foreign one untouched", { timeout: 300_000 }, async (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    assert.equal(portListening(DEFAULT_PORT), false, "port 1234 is already taken before the test");

    // The foreign simulator listens on the SDK default port. Its own home keeps it from touching the user's settings;
    // its TMPDIR holds the device file system, where a program pushed to it would land.
    const foreignDir = realpathSync(mkdtempSync(join(tmpdir(), "mutamonkey-foreign-")));
    t.after(() => rmSync(foreignDir, { recursive: true, force: true }));
    const foreign = spawn(join(sdkDir, "bin", "ConnectIQ.app", "Contents", "MacOS", "simulator"), [], {
      env: { ...process.env, TMPDIR: `${foreignDir}/`, HOME: foreignDir, CFFIXED_USER_HOME: foreignDir },
      stdio: "ignore",
    });
    t.after(() => foreign.kill("SIGKILL"));
    await waitFor("the foreign simulator on port 1234", () => portListening(DEFAULT_PORT), 30_000, 100);

    const project = exampleDir(t, "validation");
    const result = runCli(
      ["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--scope", "source/Intervals.mc,source/History.mc", "--limit", "3", "--no-color"],
      { cwd: project },
    );
    t.diagnostic(`stdout:\n${result.stdout}`);
    if (result.stderr !== "") t.diagnostic(`stderr:\n${result.stderr}`);

    // The limit leaves the assessment partial (NotRun(limit)), so the code is 2; every attempted mutant is decided.
    assert.equal(result.code, 2, result.stderr);
    const runDir = runDirOf(project);
    const record = runRecord(project);
    const counts: Partial<Record<string, number>> = record.outcome?.counts ?? {};
    assert.equal((counts["Killed"] ?? 0) + (counts["Survived"] ?? 0), 3, JSON.stringify(counts));
    assert.equal(counts["RuntimeError"] ?? 0, 0);
    assert.equal(counts["Inconclusive"] ?? 0, 0);

    // Every session had its own port and ended by the owner's stop.
    const attempts = [
      join(runDir, "baseline", "attempts", "0001"),
      ...record.mutants.map((entry) => join(runDir, entry.dir, "attempts", "0001")).filter((dir) => existsSync(dir)),
    ];
    assert.equal(attempts.length, 4);
    for (const attempt of attempts) {
      const tests = readJson<Tests>(join(attempt, "tests.json"));
      assert.equal(tests.kind, "ran", attempt);
      assert.notEqual(tests.simulator?.port, DEFAULT_PORT, `${attempt}: the session used the foreign simulator's port`);
      assert.equal(tests.simulator?.stop.termination, "owner-stop", attempt);
    }

    // The foreign simulator still runs, and no program reached its device file system (a pushed one lands in APPS/MEDIA).
    assert.equal(foreign.exitCode, null, "the foreign simulator ended during the run");
    assert.equal(portListening(DEFAULT_PORT), true, "the foreign simulator stopped listening");
    const apps = join(foreignDir, "com.garmin.connectiq", "GARMIN", "APPS");
    const pushed = existsSync(apps) ? readdirSync(apps, { recursive: true }).map(String).filter((path) => path.toLowerCase().endsWith(".prg")) : [];
    assert.deepEqual(pushed, [], "the run pushed a program to the foreign simulator");

    // The run left none of its own processes; the foreign simulator is not one of them.
    const foreignPid = foreign.pid ?? -1;
    assert.deepEqual(
      leftovers(sdkDir, before).filter((line) => !line.startsWith(`${foreignPid} `)),
      [],
      "SDK processes of the run remained",
    );
  });
});
