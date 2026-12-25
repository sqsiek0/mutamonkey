import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Mutant } from "../../src/mutation/planner.ts";
import type { Verdict } from "../../src/run/classify.ts";
import { projectDir, runCli } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey, isSimulatorOrClient, leftovers, processes } from "../helpers/sdk-processes.ts";

// Slow test on the real SDK (`npm run test:sdk`): reproduces B3 through `mutamonkey run`, with the simulator and monkeydo.
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;

describe("run on the real SDK", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("both >= mutants from B3 are detected by a native test, and the baseline passes", { timeout: 600_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = projectDir(t, "b3-boundary");

    const result = runCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t))], { cwd: project });
    t.diagnostic(`stdout:\n${result.stdout}`);
    if (result.stderr !== "") t.diagnostic(`stderr:\n${result.stderr}`);

    assert.equal(result.code, 0, result.stderr);
    const record = runRecord(project);
    assert.deepEqual(record.baseline, { attempt: "baseline/attempts/0001", valid: true, expectedTests: ["goal_at_threshold"] });
    const runDir = runDirOf(project);
    // The full initial-1 catalogue yields two mutants from one >= token: > and <.
    const mutants = readdirSync(join(runDir, "mutants")).map((dir) =>
      readJson<Mutant>(join(runDir, "mutants", dir, "mutant.json")),
    );
    assert.equal(mutants.length, 2);
    assert.deepEqual(new Set(mutants.map((mutant) => mutant.edit.replacement)), new Set([">", "<"]));
    for (const mutant of mutants) {
      assert.deepEqual([mutant.edit.path, mutant.edit.start, mutant.edit.end], ["source/GoalBoundary.mc", 157, 159]);
      const verdict = readJson<Verdict>(join(runDir, "mutants", mutant.dir, "verdict.json"));
      assert.ok(verdict.state === "Killed", verdict.reason);
      assert.deepEqual(verdict.detectedBy, ["goal_at_threshold"]);
      assert.deepEqual(verdict.failedTests.map((test) => [test.name, test.status, test.entry?.kind]), [["goal_at_threshold", "FAIL", "returned-false"]]);
    }
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });
});
