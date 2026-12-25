import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import { projectDir, stubSdk } from "./helpers/cli.ts";
import { readJson, startFakeRun, type SyntheticRecording } from "./helpers/fake-run.ts";
import { comparisons, GOAL, loopProject, sequence } from "./helpers/sequence.ts";
import { completeRun } from "./helpers/study-runs.ts";
import { waitFor } from "./helpers/wait.ts";

const lines = (stdout: string): readonly string[] => stdout.split("\n");

describe("run: progress in the terminal", () => {
  it("stages come in order: prepare, input image, plan, source check, baseline, mutants", (t) => {
    const run = completeRun(t);
    const stages = lines(run.stdout).flatMap((line) => /^Stage: ([^:]+)/.exec(line)?.[1] ?? []);

    assert.deepEqual(stages.slice(0, 6), ["prepare", "input image", "plan", "source check", "baseline", "mutants"]);
    assert.match(run.stdout, /^Stage: input image: \d+ files in .*\/input$/m);
    assert.match(run.stdout, /^Stage: mutants: 5 to attempt$/m);
  });

  it("for each mutant: short ID, operator, file with line and column, change, result and time", (t) => {
    const run = completeRun(t);
    const report = readJson<RunReport>(`${run.runDir}/report.json`);
    const survived = report.mutants.find((mutant) => mutant.state === "Survived");

    assert.ok(survived);
    const expected = new RegExp(
      `^\\[\\d/5\\] ${survived.id.slice(0, 12)}  ${survived.operators.join("\\+")}  ${survived.file}:${survived.location.line}:${survived.location.column}  >= → >  Survived: .* \\(\\d+\\.\\d s, attempts 1\\)$`,
      "m",
    );
    assert.match(run.stdout, expected);
    assert.match(run.stdout, /^Baseline: passes, tests \(2\): b2_first, b2_second \(\d+\.\d s\)$/m);
  });

  it("a retry prints the reason and attempt time, and the control baseline its result and time", (t) => {
    const run = completeRun(t);

    assert.match(run.stdout, /^ {6}Stage: retry \w+: attempts\/0001 after \d+\.\d s, tests exceeded the time limit \(.*\)\. Retrying in a fresh session, then the control baseline$/m);
    assert.match(run.stdout, /^ {6}Stage: control baseline control-baseline\/attempts\/0001: passes \(\d+\.\d s\)$/m);
    assert.match(run.stdout, /Timeout: .*\(\d+\.\d s, attempts 3\)$/m);
  });
});

describe("run: waiting for the time limit", () => {
  const HELD: readonly SyntheticRecording[] = [
    { scenario: "tests-held", operation: "runTests", termination: "aborted", exitCode: null, signal: "SIGTERM", stdout: "Executing test: partial\n", holdMs: 120_000 },
  ];

  it("a long attempt prints a notice with the phase limits instead of staying silent", async (t) => {
    const project = loopProject(t);
    writeFileSync(join(project, GOAL), comparisons(2));
    const running = startFakeRun(t, ["--sdk", stubSdk(t, projectDir(t)), "--timeout-build", "0.4", "--timeout-start", "0.4", "--timeout-test", "0.4"], {
      cwd: project,
      program: sequence("tests-pass", "tests-held"),
      synthetic: HELD,
    });
    t.after(() => running.child.kill("SIGKILL"));

    await waitFor("the mutant waiting notice", () => /waiting for the result: mutant /.test(running.stdoutSoFar()));
    running.child.kill("SIGINT");
    const result = await running.finished;

    assert.equal(result.code, 130, result.stderr);
    assert.match(result.stdout, /^ {6}… waiting for the result: mutant [0-9a-f]{12}, running \d+\.\d s; time limits: build 0\.4 s, simulator start 0\.4 s, tests 0\.4 s$/m);
  });

  it("fast attempts print no waiting notice", (t) => {
    const run = completeRun(t);

    assert.doesNotMatch(run.stdout, /waiting for the result/);
  });
});
