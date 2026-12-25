import assert from "node:assert/strict";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import { projectDir, runCli } from "./helpers/cli.ts";
import { comparisons } from "./helpers/sequence.ts";
import { completeRun, interruptedRun, invalidRun, type StudyRun } from "./helpers/study-runs.ts";

const readReport = (runDir: string): RunReport => JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as RunReport;

// A copy of the run directory in a foreign place, without the project or SDK: the report as on another machine.
function moveAway(t: TestContext, run: StudyRun): { readonly copy: string; readonly cwd: string } {
  const cwd = projectDir(t);
  const copy = join(cwd, "run-copy");
  cpSync(run.runDir, copy, { recursive: true });
  rmSync(run.project, { recursive: true, force: true });
  rmSync(run.sdkRoot, { recursive: true, force: true });
  return { copy, cwd };
}

const SCENARIOS: readonly { readonly name: string; readonly code: number; readonly make: (t: TestContext) => StudyRun | Promise<StudyRun> }[] = [
  { name: "complete", code: 0, make: (t) => completeRun(t) },
  { name: "invalid (baseline rejected, code 3)", code: 3, make: (t) => invalidRun(t) },
  { name: "interrupted (code 130)", code: 130, make: (t) => interruptedRun(t) },
];

describe("report: rebuilding from a run directory", () => {
  for (const { name, code, make } of SCENARIOS) {
    it(`${name}: report from a directory copy without project or SDK gives byte-identical report.json to run`, async (t) => {
      const run = await make(t);
      assert.equal(run.code, code, run.stderr);
      const original = readFileSync(join(run.runDir, "report.json"));
      const { copy, cwd } = moveAway(t, run);
      rmSync(join(copy, "report.json"));

      const result = runCli(["report", "--run", copy], { cwd });

      assert.equal(result.code, 0, result.stderr);
      assert.ok(readFileSync(join(copy, "report.json")).equals(original));
    });
  }

  it("losing a selected verdict leaves only a provisional score and preserves the run's exit code", (t) => {
    const run = completeRun(t, { args: ["--threshold", "80"] });
    assert.equal(run.code, 1, run.stderr);
    const { copy, cwd } = moveAway(t, run);
    const survived = readReport(copy).mutants.find((mutant) => mutant.state === "Survived");
    assert.ok(survived?.files.verdict);
    rmSync(join(copy, survived.files.verdict));

    const result = runCli(["report", "--run", copy], { cwd });

    assert.equal(result.code, 0, result.stderr);
    const { outcome, mutants, totals } = readReport(copy);
    assert.equal(mutants.find((mutant) => mutant.id === survived.id)?.state, "Pending");
    assert.equal(outcome.completeness, "partial");
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.interrupted, false);
    assert.equal(outcome.counts.Pending, 1);
    assert.equal(outcome.counts.Survived, 0);
    assert.equal(outcome.missing, 1);
    assert.equal(totals.decided, 4);
    assert.deepEqual(outcome.score, { kind: "percent", percent: 100, detected: 3, evaluated: 3, binding: false });
    assert.equal(outcome.threshold, null);
    assert.match(result.stdout, /^Provisional mutation score/m);
    assert.doesNotMatch(result.stdout, /^Threshold /m);
  });

  it("losing the only selected verdict leaves no score", (t) => {
    const { project, runDir } = completeRun(t, { source: comparisons(1), attempts: ["tests-pass", "tests-pass"] });
    const selected = readReport(runDir).mutants.find((mutant) => mutant.selected);
    assert.ok(selected?.files.verdict);
    rmSync(join(runDir, selected.files.verdict));

    const result = runCli(["report", "--run", runDir], { cwd: project });

    assert.equal(result.code, 0, result.stderr);
    const { outcome } = readReport(runDir);
    assert.equal(outcome.score.kind, "n/a");
    assert.equal(outcome.completeness, "partial");
    assert.equal(outcome.exitCode, 0);
  });

  for (const kind of ["invalid", "interrupted"] as const) {
    it(`losing a decided verdict keeps the ${kind} run's termination`, async (t) => {
      const run = kind === "interrupted" ? await interruptedRun(t) : completeRun(t, {
        source: comparisons(3), attempts: ["tests-pass", "tests-fail", "tests-hang", "tests-hang", "tests-fail"],
      });
      assert.equal(run.code, kind === "interrupted" ? 130 : 3, run.stderr);
      const original = readReport(run.runDir);
      const killed = original.mutants.find((mutant) => mutant.state === "Killed");
      assert.ok(killed?.files.verdict);
      rmSync(join(run.runDir, killed.files.verdict));

      const result = runCli(["report", "--run", run.runDir], { cwd: run.project });

      assert.equal(result.code, 0, result.stderr);
      const { outcome, interrupt } = readReport(run.runDir);
      assert.equal(outcome.counts.Killed, 0);
      assert.equal(outcome.counts.Pending, original.outcome.counts.Pending + 1);
      assert.equal(outcome.missing, 3);
      assert.equal(outcome.score.kind, "n/a");
      assert.equal(outcome.completeness, original.outcome.completeness);
      assert.equal(outcome.exitCode, run.code);
      assert.equal(outcome.interrupted, kind === "interrupted");
      assert.deepEqual(interrupt, original.interrupt);
    });
  }

  it("missing verdicts outside the selection keep their plan dispositions", (t) => {
    const { project, runDir } = completeRun(t, { source: comparisons(2), args: ["--limit", "1"], attempts: ["tests-pass", "tests-pass"] });
    const original = readReport(runDir);
    for (const mutant of original.mutants.filter((mutant) => !mutant.selected)) {
      assert.ok(mutant.files.verdict);
      rmSync(join(runDir, mutant.files.verdict));
    }

    const result = runCli(["report", "--run", runDir], { cwd: project });

    assert.equal(result.code, 0, result.stderr);
    const { outcome, mutants } = readReport(runDir);
    assert.deepEqual(outcome, original.outcome);
    assert.equal(outcome.exitCode, 2);
    assert.deepEqual(mutants.map((mutant) => mutant.state).sort(), ["Ignored", "Ignored", "NotRun(limit)", "Survived"]);
  });

  it("the report comes only from the run directory: changing the project, config and SDK after the run changes nothing", (t) => {
    const run = completeRun(t);
    const original = readFileSync(join(run.runDir, "report.json"));
    const originalHtml = readFileSync(join(run.runDir, "report.html"));
    writeFileSync(join(run.project, "source", "GoalBoundary.mc"), "module GoalBoundary {}\n");
    writeFileSync(join(run.project, "mutamonkey.config.json"), "this is not JSON");
    rmSync(run.sdkRoot, { recursive: true, force: true });
    rmSync(join(run.runDir, "report.json"));
    rmSync(join(run.runDir, "report.html"));

    const result = runCli(["report", "--run", run.runDir], { cwd: run.project });

    assert.equal(result.code, 0, result.stderr);
    assert.ok(readFileSync(join(run.runDir, "report.json")).equals(original));
    assert.ok(readFileSync(join(run.runDir, "report.html")).equals(originalHtml));
  });

  it("a directory without run.json exits with code 4 and an explanation", (t) => {
    const cwd = projectDir(t);

    const result = runCli(["report", "--run", cwd], { cwd });

    assert.equal(result.code, 4);
    assert.match(result.stderr, /not a run directory/);
  });
});

describe("report.json", () => {
  it("carries the schema version, the result recorded by run and every mutant with location, change and reason", (t) => {
    const run = completeRun(t);
    const report = readReport(run.runDir);

    assert.equal(report.reportSchemaVersion, 1);
    assert.equal(report.outcome.exitCode, 0);
    assert.equal(report.outcome.completeness, "complete");
    assert.deepEqual(report.outcome.score, { kind: "percent", percent: 75, detected: 3, evaluated: 4, binding: true });
    assert.equal(report.mutants.length, 10);
    const survived = report.mutants.filter((mutant) => mutant.state === "Survived");
    assert.equal(survived.length, 1);
    const [only] = survived as [(typeof survived)[number]];
    assert.equal(only.file, "source/GoalBoundary.mc");
    assert.equal(only.location.columnUnit, "utf-16");
    assert.match(only.change?.before ?? "", />=/);
    assert.match(only.change?.after ?? "", />/);
    assert.ok(only.reason.length > 0);
  });

  it("contains no absolute paths of the run directory or project", (t) => {
    const run = completeRun(t);
    const text = readFileSync(join(run.runDir, "report.json"), "utf8");

    assert.equal(text.includes(run.runDir), false);
    assert.equal(text.includes(run.project), false);
  });

  it("the exit code and threshold result of a regular run are in the report result", (t) => {
    const run = completeRun(t, { args: ["--threshold", "75.5"] });

    assert.equal(run.code, 1);
    assert.equal(readReport(run.runDir).outcome.exitCode, 1);
    assert.deepEqual(readReport(run.runDir).outcome.threshold, { percent: 75.5, met: false });
  });

  it("report overwrites an existing report.json", (t) => {
    const run = completeRun(t);
    writeFileSync(join(run.runDir, "report.json"), "old");

    const result = runCli(["report", "--run", run.runDir], { cwd: run.project });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(readReport(run.runDir).reportSchemaVersion, 1);
  });
});
