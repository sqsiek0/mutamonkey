import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "./helpers/cli.ts";
import { comparisons, GOAL, loopProject, sequence } from "./helpers/sequence.ts";
import { fakeRun } from "./helpers/fake-run.ts";
import { stubSdk } from "./helpers/cli.ts";
import { completeRun, interruptedRun, invalidRun } from "./helpers/study-runs.ts";

const summaryOf = (stdout: string): string => stdout.slice(stdout.indexOf("\nAssessment ") + 1);

describe("terminal summary", () => {
  it("complete assessment: completeness, nine counts, score, mutant and attempt numbers, detecting tests, paths", (t) => {
    const run = completeRun(t);
    const summary = summaryOf(run.stdout);

    assert.match(summary, /^Assessment complete: all mutants decided$/m);
    assert.match(summary, /^States: Killed 2, Survived 1, Timeout 1, CompileError 1, RuntimeError 0, Inconclusive 0, Pending 0, NotRun\(limit\) 0, Ignored 5$/m);
    assert.match(summary, /^Mutants: found 10, excluded 5, selected 5, over limit 0$/m);
    // 5 selected: 4 decided plus a Timeout with a retry; attempts: baseline, 5 mutants + 1 retry, 1 control baseline.
    assert.match(summary, /^Run: started 5, decided 5, not executed 0; attempts 8 \(mutants 6, baseline 1, control baselines 1\)$/m);
    assert.match(summary, /^Mutation score: 75\.00% \(detected 3 of 4 assessed\)$/m);
    assert.match(summary, /^Detecting tests: b2_first \(2\)$/m);
    assert.match(summary, new RegExp(`^Reports: json ${run.runDir}/report\\.json`, "m"));
    assert.match(summary, new RegExp(`^Evidence: ${run.runDir}$`, "m"));
  });

  it("score N/A with a cause when there is nothing to assess", (t) => {
    const run = invalidRun(t);
    const summary = summaryOf(run.stdout);

    assert.equal(run.code, 3);
    assert.match(summary, /^Assessment invalid/m);
    assert.match(summary, /^Mutation score: N\/A, an invalid run/m);
  });

  it("Survived: a priority list with file, line, column and change, files with the most undetected changes first", (t) => {
    const project = loopProject(t);
    writeFileSync(join(project, GOAL), comparisons(1));
    writeFileSync(join(project, "source", "Zeta.mc"), comparisons(2).replace("module GoalBoundary", "module Zeta"));
    const result = fakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program: sequence("tests-pass", "tests-pass", "tests-pass", "tests-pass") });
    const lines = summaryOf(result.stdout).split("\n");
    const heading = lines.findIndex((line) => line.includes("Tests to add (Survived 3)"));

    assert.notEqual(heading, -1, result.stdout);
    const entries = lines.slice(heading + 1, heading + 4);
    assert.match(entries[0] as string, /^  1\. source\/Zeta\.mc:5:\d+  >= → >  \[[0-9a-f]{12}\]$/);
    assert.match(entries[1] as string, /^  2\. source\/Zeta\.mc:8:\d+  >= → >  \[[0-9a-f]{12}\]$/);
    assert.match(entries[2] as string, /^  3\. source\/GoalBoundary\.mc:5:\d+  >= → >  \[[0-9a-f]{12}\]$/);
  });

  it("interruption: the signal, the evidence path and the number of Pending mutants", async (t) => {
    const run = await interruptedRun(t, "SIGTERM");
    const summary = summaryOf(run.stdout);

    assert.equal(run.code, 130, run.stderr);
    assert.match(summary, /^Assessment partial: interrupted by signal SIGTERM during attempt /m);
    assert.match(summary, new RegExp(`^Interrupted by signal SIGTERM\\. Evidence of started attempts stays in ${run.runDir}\\.$`, "m"));
    assert.match(summary, /^Mutants without a result \(Pending\): 2\.$/m);
  });

  it("report after run prints the same summary as run", (t) => {
    const run = completeRun(t);
    const result = runCli(["report", "--run", run.runDir], { cwd: run.project });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, run.stdout.slice(run.stdout.indexOf("\nAssessment ")));
  });
});
