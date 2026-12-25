import type { AttemptEvidence, CompileEvidence, ProcessFacts, TestEvidence } from "./evidence.ts";
import type { MutantState } from "./results.ts";
import type { TestRun, TranscriptReading } from "./transcript.ts";

// Attempt classifier in the C2 model. The test client's exit code never carries the verdict.

// States that follow from attempts. Pending, NotRun(limit) and Ignored come from the orchestrator or planner, not evidence.
export type VerdictState = Exclude<MutantState, "Pending" | "NotRun(limit)" | "Ignored">;

// Killed: failedTests are all tests with status FAIL or ERROR, detectedBy only those with evidence of entering the test
// body. transcript is the client stdout relative to the mutant directory; lines in failedTests point to test blocks in it.
export type Verdict =
  | {
      readonly state: "Killed";
      readonly reason: string;
      readonly detectedBy: readonly string[];
      readonly failedTests: readonly TestRun[];
      readonly transcript: string;
    }
  | { readonly state: Exclude<VerdictState, "Killed">; readonly reason: string };

export type ValidBaseline = { readonly valid: true; readonly expectedTests: readonly string[] };

export type BaselineJudgement = ValidBaseline | { readonly valid: false; readonly reason: string };

// Evidence for the mutant procedure. `dir` is the attempt label that verdict.json records in its pointers.
export type MutantEvent =
  | { readonly kind: "attempt"; readonly dir: string; readonly evidence: AttemptEvidence }
  | { readonly kind: "control-baseline"; readonly dir: string; readonly evidence: AttemptEvidence };

// Timeout procedure pointers: the attempt that triggered the check, the retry and the control baseline.
export type TimeoutCheck = { readonly triggeredBy: string; readonly retry: string; readonly controlBaseline: string };

// A test client deadline on a fresh PRG without a verdict in the transcript. testStarted: the transcript has an
// "Executing test" line, i.e. the test runner inside the mutant's program started a test. Without it nothing ties the
// deadline to the program (e.g. #76: the SDK shell did not push it), so it cannot become Timeout (C2, check 3).
type TestTimeout = { readonly kind: "test-timeout"; readonly reason: string; readonly testStarted: boolean };

// Reading of one mutant attempt: a result or a suspected timeout. A deadline after a full or contradictory verdict is a
// result (Inconclusive), not a timeout.
type Reading = { readonly kind: "result"; readonly verdict: Verdict } | TestTimeout;

// The C2 timeout procedure as a state machine. The state follows only from the evidence list, so the same evidence gives the same state.
//   awaiting-first    attempt with a result                -> decided
//   awaiting-first    attempt with a test timeout          -> awaiting-retry (client deadline without a verdict,
//                                                             simulator alive until the tests ended)
//   awaiting-retry    attempt in a fresh session (any)     -> awaiting-control
//   awaiting-control  control baseline passes              -> decided: Timeout after two timeouts with a started test,
//                                                             otherwise Inconclusive
//   awaiting-control  control baseline fails               -> run-invalid
export type MutantProcedure =
  | { readonly state: "awaiting-first" }
  | { readonly state: "awaiting-retry"; readonly suspect: { readonly dir: string; readonly reason: string; readonly testStarted: boolean } }
  | {
      readonly state: "awaiting-control";
      readonly suspect: string;
      readonly suspectTestStarted: boolean;
      readonly retry: { readonly dir: string; readonly reading: Reading };
    }
  | { readonly state: "decided"; readonly verdict: Verdict; readonly timeoutCheck: TimeoutCheck | null }
  | { readonly state: "run-invalid"; readonly reason: string; readonly verdict: Verdict; readonly timeoutCheck: TimeoutCheck };

// Test result of an attempt, or a state settled earlier (compilation, simulator, test process).
type TestReport =
  | { readonly kind: "decided"; readonly verdict: Verdict }
  | TestTimeout
  | { readonly kind: "complete"; readonly verdict: "PASSED" | "FAILED"; readonly tests: readonly TestRun[]; readonly transcript: string };

export function judgeBaseline(attempt: AttemptEvidence): BaselineJudgement {
  const report = testReport(attempt);
  if (report.kind === "decided") return { valid: false, reason: report.verdict.reason };
  if (report.kind === "test-timeout") return { valid: false, reason: report.reason };
  if (report.tests.length === 0) return { valid: false, reason: "baseline ran no tests" };
  const failed = report.tests.filter((test) => test.status !== "PASS");
  if (report.verdict === "FAILED" || failed.length > 0) {
    return { valid: false, reason: `baseline fails: ${failed.map((t) => `${t.name} ${t.status}`).join(", ")}` };
  }
  return { valid: true, expectedTests: report.tests.map((test) => test.name) };
}

export function classifyMutant(events: readonly MutantEvent[], baseline: ValidBaseline): MutantProcedure {
  return events.reduce<MutantProcedure>((procedure, event) => step(procedure, event, baseline), { state: "awaiting-first" });
}

function step(procedure: MutantProcedure, event: MutantEvent, baseline: ValidBaseline): MutantProcedure {
  switch (procedure.state) {
    case "awaiting-first": {
      const reading = readAttempt(expect(procedure, event, "attempt"), event.dir, baseline.expectedTests);
      if (reading.kind === "result") return { state: "decided", verdict: reading.verdict, timeoutCheck: null };
      return { state: "awaiting-retry", suspect: { dir: event.dir, reason: reading.reason, testStarted: reading.testStarted } };
    }
    case "awaiting-retry": {
      const reading = readAttempt(expect(procedure, event, "attempt"), event.dir, baseline.expectedTests);
      const { dir, testStarted } = procedure.suspect;
      return { state: "awaiting-control", suspect: dir, suspectTestStarted: testStarted, retry: { dir: event.dir, reading } };
    }
    case "awaiting-control": {
      const timeoutCheck = { triggeredBy: procedure.suspect, retry: procedure.retry.dir, controlBaseline: event.dir };
      const control = judgeControl(expect(procedure, event, "control-baseline"), baseline);
      if (!control.valid) {
        const reason = `control baseline ${event.dir} fails: ${control.reason}`;
        return { state: "run-invalid", reason, verdict: inconclusive(`timeout procedure without a result: ${reason}`), timeoutCheck };
      }
      return { state: "decided", verdict: afterRetry(procedure), timeoutCheck };
    }
    case "decided":
    case "run-invalid":
      throw new Error(`the mutant procedure is finished (${procedure.state}) but received ${event.kind} evidence ${event.dir}.`);
  }
}

function expect(procedure: MutantProcedure, event: MutantEvent, kind: MutantEvent["kind"]): AttemptEvidence {
  if (event.kind !== kind) throw new Error(`the mutant procedure in state ${procedure.state} expects ${kind} evidence, got ${event.kind}.`);
  return event.evidence;
}

// A timeout after which the mutant passes or gives another result stays Inconclusive: we do not pick the score-friendly result.
// Two timeouts give Timeout only when a test started in both attempts.
function afterRetry(procedure: Extract<MutantProcedure, { state: "awaiting-control" }>): Verdict {
  const { reading } = procedure.retry;
  if (reading.kind === "result") return inconclusive(`after a test timeout the retry gave ${reading.verdict.state}: ${reading.verdict.reason}`);
  const silent = [
    { dir: procedure.suspect, testStarted: procedure.suspectTestStarted },
    { dir: procedure.retry.dir, testStarted: reading.testStarted },
  ].filter((attempt) => !attempt.testStarted);
  if (silent.length > 0) {
    const dirs = silent.map((attempt) => attempt.dir).join(", ");
    return inconclusive(
      `two test timeouts, but no test started in ${dirs} (no "Executing test" line), so nothing ties the timeout to the mutant's program; the control baseline passes`,
    );
  }
  return { state: "Timeout", reason: `two test timeouts in fresh sessions, and the control baseline passes; retry: ${reading.reason}` };
}

function judgeControl(attempt: AttemptEvidence, baseline: ValidBaseline): BaselineJudgement {
  const control = judgeBaseline(attempt);
  if (!control.valid) return control;
  if (!sameTests(control.expectedTests, baseline.expectedTests)) {
    return { valid: false, reason: `ran different tests (${control.expectedTests.join(", ")}) than the baseline (${baseline.expectedTests.join(", ")})` };
  }
  return control;
}

function readAttempt(attempt: AttemptEvidence, dir: string, expectedTests: readonly string[]): Reading {
  const report = testReport(attempt);
  if (report.kind === "decided") return { kind: "result", verdict: report.verdict };
  if (report.kind === "test-timeout") return report;

  const names = report.tests.map((test) => test.name);
  if (!sameTests(names, expectedTests)) {
    return result(inconclusive(`test set (${names.join(", ") || "empty"}) differs from the baseline (${expectedTests.join(", ")})`));
  }
  // The SDK reports an assertion or exception in a running test as ERROR; that is also detection, if the test entered its body.
  const failedTests = report.tests.filter((test) => test.status !== "PASS");
  const detecting = failedTests.filter((test) => test.entry !== null);
  const listed = (tests: readonly TestRun[]): string => tests.map((t) => `${t.name} ${t.status}`).join(", ");
  if (detecting.length > 0) {
    return result({
      state: "Killed",
      reason: `tests detected the change: ${listed(detecting)}`,
      detectedBy: detecting.map((test) => test.name),
      failedTests,
      transcript: `${dir}/${report.transcript}`,
    });
  }
  if (failedTests.length > 0) {
    return result(inconclusive(`tests ${listed(failedTests)} without evidence of entering the test body (no test frame on the exception stack)`));
  }
  return result({ state: "Survived", reason: `all expected tests pass (${names.length})` });
}

const sameTests = (names: readonly string[], expected: readonly string[]): boolean =>
  names.length === expected.length && expected.every((name) => names.includes(name));

function testReport(attempt: AttemptEvidence): TestReport {
  if (attempt.outcome === "no-program") return { kind: "decided", verdict: compileVerdict(attempt.compile) };
  return testsVerdict(attempt.tests);
}

// An attempt without a fresh PRG. CompileError only with an error diagnostic: the baseline compiled with the same settings,
// so the rejection concerns the changed program. A compile deadline is never a mutant timeout.
function compileVerdict(compile: CompileEvidence): Verdict {
  if (compile.kind === "toolchain-error") return runtimeError(`compiler did not start: ${compile.message}`);
  const { process } = compile;
  if (process.termination !== "process-exit") return inconclusive(`compilation stopped (${describeEnd(process)})`);
  if (process.signal !== null) return runtimeError(`compiler process ended with signal ${process.signal}`);
  if (process.exitCode !== 0 && compile.errorLines.length > 0) {
    return { state: "CompileError", reason: `compiler rejected the program (exit code ${process.exitCode}): ${compile.errorLines[0]}` };
  }
  if (process.exitCode !== 0) return inconclusive(`compiler exited with code ${process.exitCode} without an error diagnostic`);
  if (!compile.buildSuccessful) return inconclusive("compiler exited with code 0 without a success diagnostic");
  return inconclusive("compiler reported success, but no PRG file was produced; tests were not run");
}

// A simulator start deadline comes back as simulator-failed, so only the test client deadline can be a timeout.
function testsVerdict(tests: TestEvidence): TestReport {
  switch (tests.kind) {
    case "toolchain-error":
      return decided(runtimeError(`${tests.phase === "simulator" ? "simulator" : "test client"} did not start: ${tests.message}`));
    case "port-busy":
      return decided(runtimeError(`simulator port ${tests.port} is used by another process`));
    case "simulator-failed":
      return decided(runtimeError(`simulator did not start listening (${describeEnd(tests.process)})`));
    case "ran":
      break;
  }
  const { process, transcript, simulator, push } = tests;
  // A simulator that did not survive until the tests ended is a recognized tool failure (C2.3): neither a timeout nor a reliable verdict.
  if (simulator.stop.termination !== "owner-stop") {
    return decided(runtimeError(`simulator exited before the tests finished (${describeEnd(simulator.stop)})`));
  }
  // So is a program the SDK shell did not push (#81): whatever the client then waited for, it was not this program.
  if (push.kind === "failed") return decided(runtimeError(`the SDK shell did not push the program: ${push.reason}`));
  if (process.termination === "external-deadline") return deadlineReport(process, transcript);
  if (process.termination !== "process-exit") return decided(inconclusive(`tests stopped (${describeEnd(process)})`));
  if (process.signal !== null) return decided(runtimeError(`test process ended with signal ${process.signal}`));
  if (transcript.kind === "no-verdict") {
    return decided(inconclusive(`transcript without a verdict (tests run: ${transcript.executed.join(", ") || "none"})`));
  }
  if (transcript.kind === "inconsistent") return decided(inconclusive(`inconsistent transcript: ${transcript.reason}`));
  return { kind: "complete", verdict: transcript.verdict, tests: transcript.tests, transcript: process.stdoutLog };
}

// Only a client deadline without a verdict is a suspected timeout. A verdict (full or contradictory) before the deadline
// means the tests ran and the client did not exit on its own: neither a timeout nor a reliable pass.
function deadlineReport(process: ProcessFacts, transcript: TranscriptReading): TestReport {
  switch (transcript.kind) {
    case "no-verdict": {
      const executed = transcript.executed.join(", ") || "none";
      const reason = `tests exceeded the time limit (stopped after ${process.durationMs} ms, running: ${executed})`;
      return { kind: "test-timeout", reason, testStarted: transcript.executed.length > 0 };
    }
    case "complete":
      return decided(inconclusive(`test client reached the time limit after a full ${transcript.verdict} verdict (stopped after ${process.durationMs} ms)`));
    case "inconsistent":
      return decided(inconclusive(`test client reached the time limit after an inconsistent transcript: ${transcript.reason}`));
  }
}

// A process ends with an exit code or a signal. Neither is known for a simulator started through Launch Services,
// which is not our child (hidden-simulator.ts).
const describeEnd = (process: ProcessFacts): string =>
  process.exitCode === null && process.signal === null
    ? `${process.termination}, exit status unknown`
    : `${process.termination}, exit code ${process.exitCode ?? "none"}, signal ${process.signal ?? "none"}`;

const decided = (verdict: Verdict): TestReport => ({ kind: "decided", verdict });
const result = (verdict: Verdict): Reading => ({ kind: "result", verdict });
const inconclusive = (reason: string): Verdict => ({ state: "Inconclusive", reason });
const runtimeError = (reason: string): Verdict => ({ state: "RuntimeError", reason });
