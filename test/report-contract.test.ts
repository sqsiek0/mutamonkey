import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { LogLinks, MutantReport, RunReport } from "../src/report/model.ts";
import { completeRun, interruptedRun, type StudyRun } from "./helpers/study-runs.ts";

// The consumer contract described in docs/report.md. It checks fields and links, never the wording of `reason`.

const readReport = (runDir: string): RunReport => JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as RunReport;

function assertLink(base: string, path: string, owner: string): void {
  assert.equal(isAbsolute(path), false, `${owner}: ${path} is relative`);
  assert.equal(path.split("/").includes(".."), false, `${owner}: ${path} stays inside its base directory`);
  assert.ok(existsSync(join(base, path)), `${owner}: ${path} exists under ${base}`);
}

function assertLog(runDir: string, path: string, owner: string): void {
  assertLink(runDir, path, owner);
  assert.ok(statSync(join(runDir, path)).size > 0, `${owner}: ${path} has content`);
}

const LOG_FILES: Readonly<Record<keyof LogLinks, string>> = {
  compileStdout: "compile.stdout.log",
  compileStderr: "compile.stderr.log",
  testsStdout: "tests.stdout.log",
  testsStderr: "tests.stderr.log",
  simulatorStdout: "simulator.stdout.log",
  simulatorStderr: "simulator.stderr.log",
};

const presentLogs = (logs: LogLinks): readonly string[] => Object.values(logs).filter((path): path is string => path !== null);

function mutantLinks(mutant: MutantReport): readonly string[] {
  return [mutant.dir, mutant.files.mutant, mutant.files.verdict, mutant.transcript, ...mutant.attempts.map((attempt) => attempt.dir)].filter(
    (path): path is string => path !== null,
  );
}

// The changed line as the consumer reads it: the original at the reported column, the replacement in its place,
// and the line before the change equal to the line in the input image copy of the file.
function assertChange(runDir: string, mutant: MutantReport): void {
  const { change, location, original, replacement } = mutant;
  assert.notEqual(change, null, `${mutant.id} has a change`);
  if (change === null) return;
  const at = location.column - 1;
  assert.equal(change.line, location.line);
  assert.equal(change.before.slice(at, at + original.length), original);
  assert.equal(change.after, change.before.slice(0, at) + replacement + change.before.slice(at + original.length));
  const inputLines = readFileSync(join(runDir, "input", mutant.file), "utf8").split("\n");
  assert.equal(inputLines[location.line - 1], change.before, `${mutant.id}: the line in input/${mutant.file}`);
  assert.deepEqual(change.contextBefore, inputLines.slice(Math.max(0, location.line - 3), location.line - 1));
  assert.deepEqual(change.contextAfter, inputLines.slice(location.line, location.line + 2));
}

const onlyState = (report: RunReport, state: MutantReport["state"]): readonly MutantReport[] => report.mutants.filter((mutant) => mutant.state === state);

describe("report.json consumer contract", () => {
  const scenarios: readonly { readonly name: string; readonly make: (t: TestContext) => StudyRun | Promise<StudyRun> }[] = [
    { name: "complete", make: (t) => completeRun(t) },
    { name: "interrupted", make: (t) => interruptedRun(t) },
  ];
  for (const { name, make } of scenarios) {
    it(`${name}: run-directory paths are relative, exist under the mutant directory, and log links have content`, async (t) => {
      const run = await make(t);
      const report = readReport(run.runDir);

      for (const mutant of report.mutants) {
        for (const path of mutantLinks(mutant)) {
          assertLink(run.runDir, path, mutant.id);
          assert.ok(path === mutant.dir || path.startsWith(`${mutant.dir}/`), `${mutant.id}: ${path} lies under ${mutant.dir}`);
        }
        for (const attempt of mutant.attempts) {
          for (const log of presentLogs(attempt.logs)) assertLog(run.runDir, log, mutant.id);
          for (const [key, name] of Object.entries(LOG_FILES)) {
            const path = join(run.runDir, attempt.dir, name);
            if (existsSync(path) && statSync(path).size === 0) assert.equal(attempt.logs[key as keyof LogLinks], null, `${attempt.dir}: empty ${name} has no link`);
          }
        }
      }
      if (report.baseline !== null) assertLink(run.runDir, report.baseline.attempt, "baseline");
      for (const log of presentLogs(report.baseline?.logs ?? ({} as LogLinks))) assertLog(run.runDir, log, "baseline");
    });
  }

  it("attempt references of the timeout procedure are relative to the mutant directory, the control baseline to the run directory", (t) => {
    const run = completeRun(t);
    const report = readReport(run.runDir);
    const checked = report.mutants.filter((mutant) => mutant.timeoutCheck !== null);

    assert.ok(checked.length > 0);
    for (const mutant of checked) {
      const mutantDir = join(run.runDir, mutant.dir);
      const check = mutant.timeoutCheck as NonNullable<MutantReport["timeoutCheck"]>;
      assertLink(mutantDir, check.triggeredBy, mutant.id);
      assertLink(mutantDir, check.retry, mutant.id);
      assertLink(run.runDir, check.controlBaseline, mutant.id);
      for (const retry of mutant.attempts.flatMap((attempt) => (attempt.retryOf === null ? [] : [attempt.retryOf]))) assertLink(mutantDir, retry.attempt, mutant.id);
    }
    assert.ok(report.controlBaselines.length > 0);
    for (const control of report.controlBaselines) {
      assertLink(run.runDir, control.attempt, "control baseline");
      assertLink(run.runDir, control.triggeredBy.mutant, "control baseline");
      assertLink(join(run.runDir, control.triggeredBy.mutant), control.triggeredBy.attempt, "control baseline");
    }
  });

  it("Killed: the change, detecting tests among failed and expected tests, and the test transcript of an attempt", (t) => {
    const run = completeRun(t);
    const report = readReport(run.runDir);
    const expected = report.baseline?.expectedTests ?? [];
    const killed = onlyState(report, "Killed");

    assert.ok(killed.length > 0);
    for (const mutant of killed) {
      assertChange(run.runDir, mutant);
      assert.ok(mutant.detectedBy.length > 0, `${mutant.id} names its detecting tests`);
      const failed = mutant.failedTests.map((test) => test.name);
      for (const test of mutant.detectedBy) assert.ok(failed.includes(test), `${test} is among the failed tests of ${mutant.id}`);
      for (const test of mutant.failedTests) {
        assert.ok(expected.includes(test.name), `${test.name} is a baseline test`);
        assert.ok(test.status === "FAIL" || test.status === "ERROR", `${test.name} failed (${test.status})`);
      }
      assert.notEqual(mutant.transcript, null);
      assert.ok(mutant.attempts.some((attempt) => attempt.logs.testsStdout === mutant.transcript), `${mutant.id}: the transcript is an attempt's test stdout`);
      assertLog(run.runDir, mutant.transcript ?? "", mutant.id);
      assert.notEqual(mutant.files.verdict, null);
    }
  });

  it("Survived: the change, no detecting or failed tests, and the test transcript of the last attempt", (t) => {
    const run = completeRun(t);
    const survived = onlyState(readReport(run.runDir), "Survived");

    assert.ok(survived.length > 0);
    for (const mutant of survived) {
      assertChange(run.runDir, mutant);
      assert.deepEqual(mutant.detectedBy, []);
      assert.deepEqual(mutant.failedTests, []);
      assert.ok(mutant.attempts.length > 0);
      assert.notEqual(mutant.transcript, null);
      assert.equal(mutant.transcript, mutant.attempts.at(-1)?.logs.testsStdout);
      assert.notEqual(mutant.files.verdict, null);
    }
  });

  for (const { name, make, states } of [
    { name: "complete", make: (t: TestContext) => completeRun(t), states: ["Timeout", "CompileError", "Ignored"] },
    { name: "interrupted", make: (t: TestContext) => interruptedRun(t), states: ["Pending"] },
  ] as const) {
    it(`${name}, other than Killed: no detecting or failed tests, and the transcript is the first log of the last attempt: tests stdout, compiler stderr, compiler stdout`, async (t) => {
      const report = readReport((await make(t)).runDir);
      const others = report.mutants.filter((mutant) => mutant.state !== "Killed");

      for (const state of states) assert.ok(others.some((mutant) => mutant.state === state), `the run has a ${state} mutant`);
      for (const mutant of others) {
        assert.deepEqual(mutant.detectedBy, [], `${mutant.id} (${mutant.state}) has no detecting tests`);
        assert.deepEqual(mutant.failedTests, [], `${mutant.id} (${mutant.state}) has no failed tests`);
        const logs = mutant.attempts.at(-1)?.logs;
        assert.equal(mutant.transcript, logs === undefined ? null : (logs.testsStdout ?? logs.compileStderr ?? logs.compileStdout), `${mutant.id} (${mutant.state})`);
      }
    });
  }
});
