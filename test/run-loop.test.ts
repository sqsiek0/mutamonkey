import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";
import type { Mutant } from "../src/mutation/planner.ts";
import type { VerdictRecord } from "../src/run/verdict-record.ts";
import { stubSdk, type CliResult } from "./helpers/cli.ts";
import { fakeRun, fakeRunGated, readJson, runDirOf, runRecord, type Program, type SyntheticRecording } from "./helpers/fake-run.ts";
import { GOAL, loopProject, selectedMutants, sequence, THREE_MUTANTS, type AttemptSpec } from "./helpers/sequence.ts";

const RECORDINGS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "toolchain", "recordings");

type MutantVerdict = VerdictRecord;

type AttemptJson = {
  readonly purpose: Record<string, unknown>;
  readonly provenance: { tool: string; node: string; sdk: { dir: string; version: string | null }; inputManifestSha256: string };
  readonly build: { timeoutsMs: { build: number; start: number; test: number } };
};

type TestsJson = {
  readonly process?: { termination: string; durationMs: number };
  readonly kind: string;
};

const HOLD_MS = 20_000;
const SHORT_HOLD_MS = 2_000;
const PROGRAM_PUSH =
  '$ push exit 0: --transport=tcp --transport_args=127.0.0.1:58419 push "/tmp/mutamonkey-prg-x/ppp/mutamonkey.prg" "0:/GARMIN/APPS/mutamonkey.prg"';
const DEBUG_PUSH =
  '$ push exit 0: --transport=tcp --transport_args=127.0.0.1:58419 push "/tmp/mutamonkey-prg-x/ppp/mutamonkey.prg.debug.xml" "0:/GARMIN/Debug/MUTAMONKEY.PRG.DEBUG.XML"';
const FAILED_OUTPUT = ["Shell Version 0.1.0", "Could not open file: /tmp/mutamonkey-prg-x/pp Error: 1", "Connection Finished"];

const SYNTHETIC: readonly SyntheticRecording[] = [
  { scenario: "compile-deadline", operation: "compile", termination: "external-deadline", exitCode: null, signal: "SIGTERM" },
  { scenario: "simulator-deadline", operation: "startSimulator", termination: "external-deadline", exitCode: null, signal: "SIGTERM" },
  { scenario: "tests-aborted", operation: "runTests", termination: "aborted", exitCode: null, signal: "SIGTERM" },
  // The client printed a full (or contradictory) verdict but did not exit before the deadline.
  {
    scenario: "tests-pass-deadline",
    operation: "runTests",
    termination: "external-deadline",
    exitCode: null,
    signal: "SIGTERM",
    stdout: readFileSync(join(RECORDINGS, "tests-pass", "stdout.log"), "utf8"),
  },
  {
    scenario: "contradictory-deadline",
    operation: "runTests",
    termination: "external-deadline",
    exitCode: null,
    signal: "SIGTERM",
    stdout: readFileSync(join(RECORDINGS, "contradictory-counters", "stdout.log"), "utf8"),
  },
  // A copy of tests-hang under another name: the test stops the CLI when it reads it (fakeRunGated).
  {
    scenario: "tests-hang-gate",
    operation: "runTests",
    termination: "external-deadline",
    exitCode: null,
    signal: "SIGTERM",
    stdout: readFileSync(join(RECORDINGS, "tests-hang", "stdout.log"), "utf8"),
  },
  // The client reached the deadline without printing anything: no test started (as in #76, without a push log).
  { scenario: "tests-empty-deadline", operation: "runTests", termination: "external-deadline", exitCode: null, signal: "SIGTERM", stdout: "" },
  // #81 on SDK 9.2.0: `shell push` could not open the long PRG path and still exited 0, so the client waited for an app
  // that never started. The push log text is copied from a real run (paths shortened).
  {
    scenario: "tests-push-failed",
    operation: "runTests",
    termination: "external-deadline",
    exitCode: null,
    signal: "SIGTERM",
    stdout: "",
    push: [
      '$ push exit 0: --transport=tcp --transport_args=127.0.0.1:58419 push "/tmp/mutamonkey-prg-x/ppp/mutamonkey.prg" "0:/GARMIN/APPS/mutamonkey.prg"',
      "Found Transport: tcp",
      "Shell Version 0.1.0",
      "Could not open file: /tmp/mutamonkey-prg-x/pp Error: 1",
      "Connection Finished",
      "Closing shell and port ",
      '$ push exit 0: --transport=tcp --transport_args=127.0.0.1:58419 push "/tmp/mutamonkey-prg-x/ppp/mutamonkey.prg.debug.xml" "0:/GARMIN/Debug/MUTAMONKEY.PRG.DEBUG.XML"',
      "Could not open file: /tmp/mutamonkey-prg-x/pp Error: 1",
      "",
    ].join("\n"),
  },
  {
    scenario: "tests-pass-pushed",
    operation: "runTests",
    termination: "process-exit",
    exitCode: 0,
    signal: null,
    stdout: readFileSync(join(RECORDINGS, "tests-pass", "stdout.log"), "utf8"),
    push: [
      '$ push exit 0: --transport=tcp --transport_args=127.0.0.1:58419 push "/tmp/mutamonkey-prg-y/mutamonkey.prg" "0:/GARMIN/APPS/mutamonkey.prg"',
      "Shell Version 0.1.0",
      "Copying file.... 1% complete\rCopying file.... 100% complete",
      "File pushed successfully",
      "Connection Finished",
      "",
    ].join("\n"),
  },
  // #83: the same failed push, but the client would wait HOLD_MS unless the attempt stops it once the record is complete.
  {
    scenario: "tests-push-failed-held",
    operation: "runTests",
    termination: "aborted",
    exitCode: null,
    signal: "SIGTERM",
    stdout: "",
    holdMs: HOLD_MS,
    push: [PROGRAM_PUSH, ...FAILED_OUTPUT, DEBUG_PUSH, "Could not open file: /tmp/mutamonkey-prg-x/pp Error: 1", ""].join("\n"),
  },
  // A successful push: the client runs its tests to the end.
  {
    scenario: "tests-pass-pushed-held",
    operation: "runTests",
    termination: "process-exit",
    exitCode: 0,
    signal: null,
    stdout: readFileSync(join(RECORDINGS, "tests-pass", "stdout.log"), "utf8"),
    holdMs: SHORT_HOLD_MS,
    push: [PROGRAM_PUSH, "Shell Version 0.1.0", "File pushed successfully", DEBUG_PUSH, "File pushed successfully", ""].join("\n"),
  },
  // A record of the program push with no header after it may still be written (the launcher appends it in several
  // writes), so the attempt does not stop the client on it.
  {
    scenario: "tests-push-unsettled-held",
    operation: "runTests",
    termination: "process-exit",
    exitCode: 1,
    signal: null,
    stdout: "",
    holdMs: SHORT_HOLD_MS,
    push: [PROGRAM_PUSH, ...FAILED_OUTPUT, ""].join("\n"),
  },
  // The simulator opened the port and then exited on its own with code 42 after the client started (reviewer reproduction).
  { scenario: "simulator-dies", operation: "startSimulator", termination: "process-exit", exitCode: 42, signal: null, listening: true },
  // The same death of a simulator started hidden through Launch Services: not our child, so its exit status is unknown.
  { scenario: "simulator-dies-unknown", operation: "startSimulator", termination: "process-exit", exitCode: null, signal: null, listening: true },
];

const SIMULATOR_DIES_HANG = { start: "simulator-dies", tests: "tests-hang" } as const;

type LoopRun = { readonly project: string; readonly result: CliResult; readonly runDir: string; readonly mutants: readonly Mutant[] };

function runLoop(t: TestContext, program: Program, options: { source?: string; args?: readonly string[]; config?: object } = {}): LoopRun {
  const project = loopProject(t, options.config);
  if (options.source !== undefined) writeFileSync(join(project, GOAL), options.source);
  const result = fakeRun(t, ["--sdk", stubSdk(t), ...(options.args ?? [])], { cwd: project, program, synthetic: SYNTHETIC });
  const runDir = runDirOf(project);
  const mutants = selectedMutants(project);
  return { project, result, runDir, mutants };
}

const only = (run: LoopRun): Mutant => {
  assert.equal(run.mutants.length, 1, run.result.stderr);
  return run.mutants[0] as Mutant;
};
const mutantPath = (run: LoopRun, mutant: Mutant, ...parts: string[]): string => join(run.runDir, "mutants", mutant.dir, ...parts);
const verdictOf = (run: LoopRun, mutant: Mutant): MutantVerdict => readJson<MutantVerdict>(mutantPath(run, mutant, "verdict.json"));
const attemptsOf = (run: LoopRun, mutant: Mutant): readonly string[] =>
  existsSync(mutantPath(run, mutant, "attempts")) ? readdirSync(mutantPath(run, mutant, "attempts")).toSorted() : [];
const controlAttempts = (run: LoopRun): readonly string[] =>
  existsSync(join(run.runDir, "control-baseline", "attempts")) ? readdirSync(join(run.runDir, "control-baseline", "attempts")).toSorted() : [];

describe("run: evidence of the program push (#81)", () => {
  const pushOf = (attemptDir: string): unknown => readJson<{ push?: unknown }>(join(attemptDir, "tests.json")).push;
  const testsJson = (attemptDir: string) =>
    readJson<{ process: { durationMs: number }; simulator: { stop: { termination: string } } }>(join(attemptDir, "tests.json"));

  it("tests.json says the program was pushed when the shell confirmed it, and unknown without a push log", (t) => {
    const run = runLoop(t, sequence("tests-pass-pushed", "tests-pass"));

    const baseline = join(run.runDir, "baseline", "attempts", "0001");
    assert.deepEqual(pushOf(baseline), { kind: "pushed" });
    assert.ok(existsSync(join(baseline, "tests.push.log")));
    const mutant = mutantPath(run, only(run), "attempts", "0001");
    assert.deepEqual(pushOf(mutant), { kind: "unknown" });
    assert.equal(existsSync(join(mutant, "tests.push.log")), false);
  });

  it("tests.json gives the shell's message when it did not push the program, though it exited 0", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-push-failed", "tests-push-failed", "tests-pass"));

    const first = mutantPath(run, only(run), "attempts", "0001");
    assert.deepEqual(pushOf(first), { kind: "failed", reason: "Could not open file: /tmp/mutamonkey-prg-x/pp Error: 1" });
    assert.match(readFileSync(join(first, "tests.push.log"), "utf8"), /^\$ push exit 0: .* "0:\/GARMIN\/APPS\/mutamonkey\.prg"$/m);
  });

  // A failed push is a recognized tool failure (C2.3): whatever the client waited for was not the mutant's program, and
  // the same path fails the same way again, so there is no retry and no control baseline.
  it("a mutant whose program was not pushed is RuntimeError after one attempt, without a control baseline", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-push-failed"));

    assert.equal(run.result.code, 2, run.result.stderr);
    const verdict = verdictOf(run, only(run));
    assert.equal(verdict.state, "RuntimeError", verdict.reason);
    assert.match(verdict.reason, /the SDK shell did not push the program: Could not open file: \/tmp\/mutamonkey-prg-x\/pp Error: 1/);
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    assert.equal(verdict.timeoutCheck, null);
    assert.deepEqual(controlAttempts(run), []);
  });

  // #83: a failed push stops only the test client. The simulator keeps the run's signal and is stopped by its owner.
  it("a failed push of the mutant program ends the attempt early, without waiting for the client", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-push-failed-held"));

    assert.equal(run.result.code, 2, run.result.stderr);
    const verdict = verdictOf(run, only(run));
    assert.equal(verdict.state, "RuntimeError", verdict.reason);
    assert.match(verdict.reason, /the SDK shell did not push the program: Could not open file/);
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    const tests = testsJson(mutantPath(run, only(run), "attempts", "0001"));
    assert.ok(tests.process.durationMs < HOLD_MS / 4, `the client ran ${tests.process.durationMs} ms`);
    assert.equal(tests.simulator.stop.termination, "owner-stop");
    assert.equal(runRecord(run.project).interrupt, null);
  });

  it("a successful push or an unfinished push record does not stop the client", (t) => {
    for (const [scenario, state] of [
      ["tests-pass-pushed-held", "Survived"],
      ["tests-push-unsettled-held", "RuntimeError"],
    ] as const) {
      const run = runLoop(t, sequence("tests-pass", scenario));
      const verdict = verdictOf(run, only(run));
      assert.equal(verdict.state, state, `${scenario}: ${verdict.reason}`);
      const tests = testsJson(mutantPath(run, only(run), "attempts", "0001"));
      // An early stop comes within one poll of the push log (250 ms). The full hold can measure 1 ms short of
      // SHORT_HOLD_MS, since a timer may fire before the wall clock shows its full delay (#104).
      assert.ok(tests.process.durationMs >= SHORT_HOLD_MS / 2, `${scenario}: the client ran ${tests.process.durationMs} ms`);
    }
  });

  it("a baseline whose program was not pushed makes the run invalid, code 3", (t) => {
    const run = runLoop(t, sequence("tests-push-failed"));

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.match(run.result.stderr, /the SDK shell did not push the program: Could not open file/);
  });
});

describe("run: C2 timeout procedure", () => {
  it("two test timeouts and a passing control baseline yield Timeout, code 0, without a new mutant", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-hang", "tests-pass"));

    assert.equal(run.result.code, 0, run.result.stderr);
    const mutant = only(run);
    const verdict = verdictOf(run, mutant);
    assert.equal(verdict.state, "Timeout", verdict.reason);
    assert.deepEqual(verdict.attempts, ["attempts/0001", "attempts/0002"]);
    assert.equal(verdict.decidedBy, "attempts/0002");
    assert.deepEqual(verdict.timeoutCheck, {
      triggeredBy: "attempts/0001",
      retry: "attempts/0002",
      controlBaseline: "control-baseline/attempts/0001",
    });
    const record = runRecord(run.project);
    assert.equal(record.selection?.selected, 1);
    assert.deepEqual(record.controlBaselines, [
      { attempt: "control-baseline/attempts/0001", triggeredBy: { mutant: `mutants/${mutant.dir}`, attempt: "attempts/0001" }, passed: true },
    ]);
    assert.deepEqual(record.outcome?.counts?.Timeout, 1);
    assert.match(run.result.stdout, /Stage: retry \w+: attempts\/0001 after \d+\.\d s, tests exceeded the time limit .*\. Retrying in a fresh session, then the control baseline/);
    assert.match(run.result.stdout, /Stage: control baseline control-baseline\/attempts\/0001: passes \(\d+\.\d s\)/);
    assert.match(run.result.stdout, /Timeout: two test timeouts/);
    assert.match(run.result.stdout, /Assessment complete: all mutants decided\nStates: .*Timeout 1/);
  });

  it("the retry has a reason and points to an attempt, and the control baseline points to the mutant that triggered it", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-hang", "tests-pass"));

    const mutant = only(run);
    const first = readJson<AttemptJson>(mutantPath(run, mutant, "attempts", "0001", "attempt.json"));
    assert.deepEqual(first.purpose, { role: "mutant", mutantId: mutant.id, retryOf: null });
    const retry = readJson<AttemptJson>(mutantPath(run, mutant, "attempts", "0002", "attempt.json"));
    const retryOf = retry.purpose["retryOf"] as { attempt: string; reason: string };
    assert.equal(retryOf.attempt, "attempts/0001");
    assert.match(retryOf.reason, /tests exceeded the time limit \(stopped after 50000 ms, running: b2_first\)/);
    const control = readJson<AttemptJson>(join(run.runDir, "control-baseline", "attempts", "0001", "attempt.json"));
    assert.deepEqual(control.purpose, { role: "control-baseline", triggeredBy: { mutant: `mutants/${mutant.dir}`, attempt: "attempts/0001" } });
  });

  it("the retry writes a new directory, and 0001 stays with the first attempt's evidence", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-pass", "tests-pass"));

    const mutant = only(run);
    assert.deepEqual(attemptsOf(run, mutant), ["0001", "0002"]);
    const first = mutantPath(run, mutant, "attempts", "0001");
    assert.ok(readFileSync(join(first, "tests.stdout.log")).equals(readFileSync(join(RECORDINGS, "tests-hang", "stdout.log"))));
    assert.equal(readJson<TestsJson>(join(first, "tests.json")).process?.termination, "external-deadline");
    assert.equal(readJson<{ kind: string }>(join(first, "parse.json")).kind, "no-verdict");
    const second = mutantPath(run, mutant, "attempts", "0002");
    assert.ok(readFileSync(join(second, "tests.stdout.log")).equals(readFileSync(join(RECORDINGS, "tests-pass", "stdout.log"))));
    assert.deepEqual(readJson<{ kind: string; verdict: string }>(join(second, "parse.json")).verdict, "PASSED");
  });

  const inconclusiveAfterTimeout: readonly { name: string; retry: string; detail: RegExp }[] = [
    { name: "timeout, then pass", retry: "tests-pass", detail: /retry gave Survived/ },
    { name: "timeout, then detection", retry: "tests-fail", detail: /retry gave Killed/ },
    { name: "timeout, then no verdict", retry: "no-verdict", detail: /retry gave Inconclusive/ },
  ];
  for (const { name, retry, detail } of inconclusiveAfterTimeout) {
    it(`${name}: Inconclusive, code 2, and the control baseline runs anyway`, (t) => {
      const run = runLoop(t, sequence("tests-pass", "tests-hang", retry, "tests-pass"));

      assert.equal(run.result.code, 2, run.result.stderr);
      const verdict = verdictOf(run, only(run));
      assert.equal(verdict.state, "Inconclusive");
      assert.match(verdict.reason, detail);
      assert.equal(verdict.timeoutCheck?.controlBaseline, "control-baseline/attempts/0001");
    });
  }

  // Timeout needs evidence of the test phase in both attempts (C2, check 3): a test that started and did not finish.
  // An empty transcript shows only that the client hit the deadline, not that the mutant's program ran a test.
  const twoDeadlines: readonly { first: string; retry: string; state: string; detail: RegExp }[] = [
    { first: "tests-hang", retry: "tests-hang", state: "Timeout", detail: /two test timeouts in fresh sessions/ },
    { first: "tests-empty-deadline", retry: "tests-empty-deadline", state: "Inconclusive", detail: /no test started in attempts\/0001, attempts\/0002/ },
    { first: "tests-empty-deadline", retry: "tests-hang", state: "Inconclusive", detail: /no test started in attempts\/0001\b/ },
    { first: "tests-hang", retry: "tests-empty-deadline", state: "Inconclusive", detail: /no test started in attempts\/0002/ },
  ];
  for (const { first, retry, state, detail } of twoDeadlines) {
    it(`two deadlines (${first}, then ${retry}) and a passing control baseline: ${state}`, (t) => {
      const run = runLoop(t, sequence("tests-pass", first, retry, "tests-pass"));

      const verdict = verdictOf(run, only(run));
      assert.equal(verdict.state, state, verdict.reason);
      assert.match(verdict.reason, detail);
      assert.equal(run.result.code, state === "Timeout" ? 0 : 2, run.result.stderr);
      assert.deepEqual(verdict.timeoutCheck, {
        triggeredBy: "attempts/0001",
        retry: "attempts/0002",
        controlBaseline: "control-baseline/attempts/0001",
      });
    });
  }

  it("two empty deadlines keep the evidence and stay out of the score: partial, code 2, no threshold check", (t) => {
    const run = runLoop(
      t,
      sequence("tests-pass", "tests-empty-deadline", "tests-empty-deadline", "tests-pass", "tests-fail", "tests-pass"),
      { source: THREE_MUTANTS, args: ["--threshold", "50"] },
    );

    assert.equal(run.result.code, 2, run.result.stderr);
    const [timedOut] = run.mutants;
    assert.ok(timedOut !== undefined);
    assert.deepEqual(attemptsOf(run, timedOut), ["0001", "0002"]);
    for (const attempt of ["0001", "0002"]) {
      const dir = mutantPath(run, timedOut, "attempts", attempt);
      assert.equal(readFileSync(join(dir, "tests.stdout.log")).length, 0);
      assert.equal(readJson<TestsJson>(join(dir, "tests.json")).process?.termination, "external-deadline");
    }
    assert.deepEqual(controlAttempts(run), ["0001"]);
    const outcome = runRecord(run.project).outcome;
    assert.deepEqual(
      run.mutants.map((mutant) => verdictOf(run, mutant).state),
      ["Inconclusive", "Killed", "Survived"],
    );
    assert.equal(outcome?.completeness, "partial");
    assert.deepEqual(outcome?.score, { kind: "percent", percent: 50, detected: 1, evaluated: 2, binding: false });
    assert.equal(outcome?.threshold, null);
  });

  it("timeout then a failed simulator start: Inconclusive, not Timeout", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", { start: "simulator-deadline" }, "tests-pass"));

    assert.equal(run.result.code, 2, run.result.stderr);
    const verdict = verdictOf(run, only(run));
    assert.equal(verdict.state, "Inconclusive");
    assert.match(verdict.reason, /retry gave RuntimeError: simulator did not start listening \(external-deadline/);
  });

  const busyPort: readonly { name: string; checkPort: readonly string[]; code: number; check: (run: LoopRun) => void }[] = [
    {
      name: "busy port before the retry: Inconclusive, the control baseline runs",
      checkPort: ["port-free", "port-free", "port-busy", "port-free"],
      code: 2,
      check: (run) => {
        const verdict = verdictOf(run, only(run));
        assert.equal(verdict.state, "Inconclusive");
        assert.match(verdict.reason, /retry gave RuntimeError: simulator port 1234 is used/);
        assert.deepEqual(controlAttempts(run), ["0001"]);
      },
    },
    {
      name: "busy port before the control baseline: invalid run",
      checkPort: ["port-free", "port-free", "port-free", "port-busy"],
      code: 3,
      check: (run) => assert.match(run.result.stderr, /control baseline control-baseline\/attempts\/0001 fails: simulator port 1234/),
    },
  ];
  for (const { name, checkPort, code, check } of busyPort) {
    it(name, (t) => {
      const queues = sequence("tests-pass", "tests-hang", "tests-pass", "tests-pass");
      const busyAt = checkPort.indexOf("port-busy");
      const run = runLoop(t, {
        ...queues,
        checkPort,
        startSimulator: queues.startSimulator.filter((_, index) => index !== busyAt),
        runTests: queues.runTests.filter((_, index) => index !== busyAt),
      });

      assert.equal(run.result.code, code, run.result.stderr);
      check(run);
    });
  }

  const failingControls: readonly { name: string; control: AttemptSpec; reason: RegExp }[] = [
    { name: "the control baseline fails", control: "tests-fail", reason: /baseline fails: b2_first FAIL/ },
    { name: "the control baseline exceeds the limit", control: "tests-hang", reason: /tests exceeded the time limit/ },
    { name: "the control baseline runs different tests", control: "exit-1-pass", reason: /ran different tests \(goal_at_threshold\)/ },
    { name: "the control baseline does not compile", control: { compile: "compile-error-100" }, reason: /compiler rejected the program/ },
  ];
  for (const { name, control, reason } of failingControls) {
    it(`${name}: invalid run, code 3, evidence stays, no further mutants`, (t) => {
      const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-hang", control), { source: THREE_MUTANTS });

      assert.equal(run.result.code, 3, run.result.stderr);
      assert.match(run.result.stderr, /invalid run: after the timeout of mutant \w+, control baseline control-baseline\/attempts\/0001 fails/);
      assert.match(run.result.stderr, reason);
      assert.equal(run.mutants.length, 3);
      const [tried, ...rest] = run.mutants.filter((mutant) => existsSync(mutantPath(run, mutant, "attempts")));
      assert.ok(tried !== undefined);
      assert.deepEqual(rest, []);
      assert.match(run.result.stdout, new RegExp(`\\[1/3\\] ${tried.dir} .*Inconclusive: timeout procedure without a result`));
      const verdict = verdictOf(run, tried);
      assert.equal(verdict.state, "Inconclusive");
      assert.equal(verdict.timeoutCheck?.controlBaseline, "control-baseline/attempts/0001");
      for (const mutant of run.mutants.filter((m) => m !== tried)) {
        const pending = verdictOf(run, mutant);
        assert.equal(pending.state, "Pending");
        assert.match(pending.reason, /control baseline control-baseline\/attempts\/0001 did not pass, so the mutant was not run/);
        assert.deepEqual(pending.attempts, []);
        assert.equal(pending.decidedBy, null);
      }
      const record = runRecord(run.project);
      assert.equal(record.outcome?.completeness, "invalid");
      assert.equal(record.outcome?.counts?.Pending, 2);
      assert.equal(record.outcome?.counts?.Inconclusive, 1);
      assert.deepEqual(record.outcome?.score, { kind: "n/a", reason: record.outcome?.reason });
      assert.equal(record.outcome?.exitCode, 3);
      assert.equal(record.controlBaselines[0]?.passed, false);
      assert.ok(existsSync(join(run.runDir, "control-baseline", "attempts", "0001", "compile.json")));
    });
  }

  it("every mutant with a timeout gets its own control baseline with the next number", (t) => {
    const run = runLoop(
      t,
      sequence("tests-pass", "tests-hang", "tests-hang", "tests-pass", "tests-fail", "tests-hang", "tests-hang", "tests-pass"),
      { source: THREE_MUTANTS },
    );

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.deepEqual(controlAttempts(run), ["0001", "0002"]);
    const verdicts = run.mutants.map((mutant) => verdictOf(run, mutant));
    assert.deepEqual(
      verdicts.map((v) => [v.state, v.timeoutCheck?.controlBaseline ?? null]),
      [
        ["Timeout", "control-baseline/attempts/0001"],
        ["Killed", null],
        ["Timeout", "control-baseline/attempts/0002"],
      ],
    );
    assert.deepEqual(run.mutants.map((mutant) => attemptsOf(run, mutant).length), [2, 1, 2]);
    // Ignored 3: the silenced >= → < replacements (ONE_MUTANT_PER_COMPARISON). Retries do not change the counts.
    assert.deepEqual(runRecord(run.project).outcome?.counts, {
      Killed: 1, Survived: 0, Timeout: 2, CompileError: 0, RuntimeError: 0, Inconclusive: 0, Pending: 0, "NotRun(limit)": 0, Ignored: 3,
    });
  });

  it("the loop goes through all mutants, each in its own workspace with its own PRG", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-fail", "tests-pass", "assertion-error"), { source: THREE_MUTANTS, args: ["--keep-workspaces"] });

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.deepEqual(run.mutants.map((mutant) => verdictOf(run, mutant).state), ["Killed", "Survived", "Killed"]);
    const mutated = run.mutants.map((mutant) => readFileSync(mutantPath(run, mutant, "attempts", "0001", "workspace", GOAL), "utf8"));
    for (const [index, source] of mutated.entries()) {
      const edit = (run.mutants[index] as Mutant).edit;
      assert.equal(source, THREE_MUTANTS.slice(0, edit.start) + edit.replacement + THREE_MUTANTS.slice(edit.end));
      assert.ok(existsSync(mutantPath(run, run.mutants[index] as Mutant, "attempts", "0001", "build", "mutamonkey.prg")));
    }
    assert.match(run.result.stdout, /\[3\/3\]/);
  });
});

describe("run: a deadline outside the test phase and a missing verdict do not yield Timeout", () => {
  const cases: readonly { name: string; mutant: AttemptSpec; state: MutantVerdict["state"]; reason: RegExp }[] = [
    { name: "compile deadline", mutant: { compile: "compile-deadline" }, state: "Inconclusive", reason: /compilation stopped \(external-deadline/ },
    { name: "simulator start deadline", mutant: { start: "simulator-deadline" }, state: "RuntimeError", reason: /did not start listening \(external-deadline/ },
    { name: "tests aborted by the caller", mutant: "tests-aborted", state: "Inconclusive", reason: /tests stopped \(aborted/ },
    { name: "no verdict line", mutant: "no-verdict", state: "Inconclusive", reason: /transcript without a verdict/ },
    { name: "no tests", mutant: "no-tests", state: "Inconclusive", reason: /transcript without a verdict \(tests run: none\)/ },
    { name: "log truncated after a signal", mutant: "truncated-log", state: "RuntimeError", reason: /ended with signal SIGTERM/ },
  ];

  for (const { name, mutant: spec, state, reason } of cases) {
    it(`${name}: ${state}, without a retry or control baseline`, (t) => {
      const run = runLoop(t, sequence("tests-pass", spec));

      assert.equal(run.result.code, 2, run.result.stderr);
      const mutant = only(run);
      const verdict = verdictOf(run, mutant);
      assert.equal(verdict.state, state);
      assert.match(verdict.reason, reason);
      assert.equal(verdict.timeoutCheck, null);
      assert.deepEqual(attemptsOf(run, mutant), ["0001"]);
      assert.deepEqual(controlAttempts(run), []);
      assert.deepEqual(runRecord(run.project).controlBaselines, []);
    });
  }

  it("a baseline test timeout invalidates the run without mutant attempts", (t) => {
    const run = runLoop(t, sequence("tests-hang"));

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.match(run.result.stderr, /invalid run: the baseline must pass.*tests exceeded the time limit/);
    assert.deepEqual(attemptsOf(run, only(run)), []);
    assert.deepEqual(controlAttempts(run), []);
  });
});

describe("run: a client deadline after a full verdict is not a timeout", () => {
  const afterTimeout: readonly { name: string; retry: string; detail: RegExp }[] = [
    { name: "a full PASSED verdict", retry: "tests-pass-deadline", detail: /after a full PASSED verdict/ },
    { name: "a contradictory transcript", retry: "contradictory-deadline", detail: /after an inconsistent transcript/ },
  ];
  for (const { name, retry, detail } of afterTimeout) {
    it(`a retry with a client deadline and ${name}: Inconclusive, code 2, not Timeout`, (t) => {
      const run = runLoop(t, sequence("tests-pass", "tests-hang", retry, "tests-pass"));

      assert.equal(run.result.code, 2, run.result.stderr);
      const verdict = verdictOf(run, only(run));
      assert.equal(verdict.state, "Inconclusive", verdict.reason);
      assert.match(verdict.reason, /retry gave Inconclusive: test client reached the time limit/);
      assert.match(verdict.reason, detail);
      assert.equal(verdict.timeoutCheck?.controlBaseline, "control-baseline/attempts/0001");
    });
  }

  it("the first attempt with a client deadline after a full verdict: Inconclusive without a retry", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-pass-deadline"));

    assert.equal(run.result.code, 2, run.result.stderr);
    const mutant = only(run);
    const verdict = verdictOf(run, mutant);
    assert.equal(verdict.state, "Inconclusive");
    assert.match(verdict.reason, /test client reached the time limit after a full PASSED verdict/);
    assert.deepEqual(attemptsOf(run, mutant), ["0001"]);
    assert.deepEqual(controlAttempts(run), []);
  });

  it("a control baseline with a client deadline after a full verdict fails: code 3", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-hang", "tests-pass-deadline"));

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.match(run.result.stderr, /control baseline control-baseline\/attempts\/0001 fails: test client reached the time limit/);
    assert.equal(verdictOf(run, only(run)).state, "Inconclusive");
  });

  it("a baseline with a client deadline after a full verdict invalidates the run", (t) => {
    const run = runLoop(t, sequence("tests-pass-deadline"));

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.match(run.result.stderr, /invalid run: the baseline must pass.*test client reached the time limit/);
    assert.deepEqual(attemptsOf(run, only(run)), []);
  });
});

describe("run: simulator death during tests is a tool failure, not a timeout", () => {
  it("the simulator exits on its own during tests while the client reaches the deadline: RuntimeError without a retry", (t) => {
    const run = runLoop(t, sequence("tests-pass", SIMULATOR_DIES_HANG, SIMULATOR_DIES_HANG, "tests-pass"));

    assert.equal(run.result.code, 2, run.result.stderr);
    const mutant = only(run);
    const verdict = verdictOf(run, mutant);
    assert.equal(verdict.state, "RuntimeError", verdict.reason);
    assert.match(verdict.reason, /simulator exited before the tests finished \(process-exit, exit code 42, signal none\)/);
    assert.equal(verdict.timeoutCheck, null);
    assert.deepEqual(attemptsOf(run, mutant), ["0001"]);
    assert.deepEqual(controlAttempts(run), []);
    const tests = readJson<{ simulator: { stop: { termination: string; exitCode: number } } }>(
      mutantPath(run, mutant, "attempts", "0001", "tests.json"),
    );
    assert.deepEqual([tests.simulator.stop.termination, tests.simulator.stop.exitCode], ["process-exit", 42]);
  });

  it("a simulator whose exit status is unknown is described as such, not as an end without a code or signal", (t) => {
    const run = runLoop(t, sequence("tests-pass", { start: "simulator-dies-unknown", tests: "tests-pass" }));

    assert.equal(run.result.code, 2, run.result.stderr);
    const verdict = verdictOf(run, only(run));
    assert.equal(verdict.state, "RuntimeError");
    assert.match(verdict.reason, /simulator exited before the tests finished \(process-exit, exit status unknown\)$/);
  });

  it("the simulator exits on its own despite a full verdict: RuntimeError, not Survived", (t) => {
    const run = runLoop(t, sequence("tests-pass", { start: "simulator-dies", tests: "tests-pass" }));

    assert.equal(run.result.code, 2, run.result.stderr);
    assert.equal(verdictOf(run, only(run)).state, "RuntimeError");
  });

  it("a retry with simulator death after a timeout: Inconclusive, not Timeout", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", SIMULATOR_DIES_HANG, "tests-pass"));

    assert.equal(run.result.code, 2, run.result.stderr);
    const verdict = verdictOf(run, only(run));
    assert.equal(verdict.state, "Inconclusive", verdict.reason);
    assert.match(verdict.reason, /retry gave RuntimeError: simulator exited before the tests finished/);
  });

  it("a control baseline with simulator death fails: code 3", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-hang", { start: "simulator-dies", tests: "tests-pass" }));

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.match(run.result.stderr, /control baseline control-baseline\/attempts\/0001 fails: simulator exited before the tests finished/);
  });
});

// Numbers are compared as BigInt: Number loses precision above 2^53, so 9007199254740992 + 1 would give the same name.
const byNumber = (a: string, b: string): number => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

describe("run: attempt numbering after 9999", () => {
  const cases = [
    { title: "a retry after seeded 9999 and 10000 goes to 10001", seeded: ["9999", "10000"], next: "10001" },
    // Fix round 2: 2^53 is the last number for which Number(n) + 1 === Number(n).
    { title: "a retry after seeded 9007199254740992 goes to 9007199254740993", seeded: ["9007199254740992"], next: "9007199254740993" },
  ] as const;
  for (const { title, seeded: names, next } of cases) {
    it(`${title}, does not overwrite and does not end with code 5`, { timeout: 60_000 }, async (t) => {
      const project = loopProject(t);
      const seeded: string[] = [];
      const result = await fakeRunGated(t, ["--sdk", stubSdk(t)], {
        cwd: project,
        program: sequence("tests-pass", "tests-hang-gate", "tests-hang", "tests-pass"),
        synthetic: SYNTHETIC,
        // The CLI is stopped in the first mutant attempt's tests: attempts/0001 already exists.
        gate: {
          scenario: "tests-hang-gate",
          whileHeld: () => {
            const [mutant] = selectedMutants(project);
            assert.ok(mutant !== undefined);
            for (const name of names) {
              const dir = join(runDirOf(project), "mutants", mutant.dir, "attempts", name);
              mkdirSync(dir);
              seeded.push(dir);
            }
          },
        },
      });

      assert.equal(result.code, 0, result.stderr);
      const runDir = runDirOf(project);
      const [mutant] = selectedMutants(project);
      assert.ok(mutant !== undefined);
      const attempts = readdirSync(join(runDir, "mutants", mutant.dir, "attempts")).toSorted(byNumber);
      assert.deepEqual(attempts, ["0001", ...names, next]);
      for (const dir of seeded) assert.deepEqual(readdirSync(dir), [], `${dir}: the seeded directory stays untouched`);
      const verdict = readJson<MutantVerdict>(join(runDir, "mutants", mutant.dir, "verdict.json"));
      assert.equal(verdict.state, "Timeout", verdict.reason);
      assert.deepEqual(verdict.attempts, ["attempts/0001", `attempts/${next}`]);
      const retry = readJson<AttemptJson>(join(runDir, "mutants", mutant.dir, "attempts", next, "attempt.json"));
      assert.equal((retry.purpose["retryOf"] as { attempt: string }).attempt, "attempts/0001");
    });
  }
});

describe("run: separate phase limits", () => {
  it("--timeout-* flags reach each phase request and run.json", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", { start: "simulator-deadline" }, { compile: "compile-deadline" }), {
      args: ["--timeout-build", "11", "--timeout-start", "2.5", "--timeout-test", "7"],
    });

    const mutant = only(run);
    assert.deepEqual(runRecord(run.project).timeoutsMs, { build: 11_000, start: 2_500, test: 7_000 });
    const first = mutantPath(run, mutant, "attempts", "0001");
    assert.equal(readJson<TestsJson>(join(first, "tests.json")).process?.durationMs, 7_000);
    assert.deepEqual(readJson<AttemptJson>(join(first, "attempt.json")).build.timeoutsMs, { build: 11_000, start: 2_500, test: 7_000 });
    const retry = readJson<TestsJson>(mutantPath(run, mutant, "attempts", "0002", "tests.json"));
    assert.equal(retry.kind, "simulator-failed");
    assert.equal(retry.process?.durationMs, 2_500);
    const control = readJson<{ process: { durationMs: number; termination: string } }>(
      join(run.runDir, "control-baseline", "attempts", "0001", "compile.json"),
    );
    assert.deepEqual([control.process.termination, control.process.durationMs], ["external-deadline", 11_000]);
    assert.equal(run.result.code, 3, run.result.stderr);
  });

  it("timeouts from the config work, and a flag overrides a single limit", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-pass"), {
      config: { timeouts: { build: 30, start: 5, test: 3 } },
      args: ["--timeout-test", "4"],
    });

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.deepEqual(runRecord(run.project).timeoutsMs, { build: 30_000, start: 5_000, test: 4_000 });
  });
});

describe("run: full C2 evidence in every attempt", () => {
  const TESTED = [
    "attempt.json", "compile.json", "compile.stderr.log", "compile.stdout.log", "parse.json", "program.json",
    "simulator-tmp", "simulator.stderr.log", "simulator.stdout.log", "tests.json", "tests.stderr.log", "tests.stdout.log",
  ];

  it("baseline, attempt, retry and control baseline have the same evidence files and run provenance", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-hang", "tests-hang", "tests-pass"));

    const mutant = only(run);
    const record = runRecord(run.project);
    const dirs = {
      baseline: join(run.runDir, "baseline", "attempts", "0001"),
      first: mutantPath(run, mutant, "attempts", "0001"),
      retry: mutantPath(run, mutant, "attempts", "0002"),
      control: join(run.runDir, "control-baseline", "attempts", "0001"),
    };
    for (const [name, dir] of Object.entries(dirs)) {
      assert.deepEqual(readdirSync(dir).toSorted(), TESTED, name);
      const attempt = readJson<AttemptJson>(join(dir, "attempt.json"));
      assert.deepEqual(
        attempt.provenance,
        { tool: record.tool.version, node: record.node, sdk: { dir: record.invocation.study.sdk, version: record.sdkVersion }, inputManifestSha256: record.input.manifestSha256 },
        name,
      );
      const compile = readJson<{ process: Record<string, unknown>; programBefore: boolean; programAfter: { sha256: string } }>(join(dir, "compile.json"));
      for (const field of ["argv", "exitCode", "signal", "termination", "startedAtUnixMs", "durationMs"]) assert.ok(field in compile.process, `${name}: ${field}`);
      assert.equal(compile.programBefore, false, name);
      assert.equal(readJson<{ sha256: string }>(join(dir, "program.json")).sha256, compile.programAfter.sha256, name);
      const tests = readJson<{ process: Record<string, unknown>; simulator: { stop: { termination: string } } }>(join(dir, "tests.json"));
      for (const field of ["argv", "exitCode", "signal", "termination", "durationMs"]) assert.ok(field in tests.process, `${name}: ${field}`);
      assert.equal(tests.simulator.stop.termination, "owner-stop", name);
    }
    assert.equal(readJson<{ mutatedSource: { path: string } }>(join(dirs.retry, "compile.json")).mutatedSource.path, GOAL);
    assert.equal(readJson<{ mutatedSource: null }>(join(dirs.control, "compile.json")).mutatedSource, null);
  });

  it("tests run a temporary copy of the PRG in the system temporary directory, removed after the attempt (#76)", (t) => {
    const run = runLoop(t, sequence("tests-pass", "tests-pass"));

    const mutant = only(run);
    for (const dir of [join(run.runDir, "baseline", "attempts", "0001"), mutantPath(run, mutant, "attempts", "0001")]) {
      const prg = readJson<{ process: { argv: readonly string[] } }>(join(dir, "tests.json")).process.argv[1] ?? "";
      assert.equal(basename(prg), "mutamonkey.prg", dir);
      assert.ok(prg.startsWith(join(tmpdir(), "mutamonkey-prg-")), `${dir}: ${prg} is not in the system temporary directory`);
      assert.ok(!prg.startsWith(run.project), `${dir}: ${prg} lies in the project`);
      assert.equal(existsSync(dirname(prg)), false, `${dir}: ${prg} was not removed`);
    }
  });

  it("an attempt without a fresh PRG has compile evidence but no test evidence", (t) => {
    const run = runLoop(t, sequence("tests-pass", { compile: "compile-deadline" }));

    const dir = mutantPath(run, only(run), "attempts", "0001");
    assert.deepEqual(readdirSync(dir).toSorted(), ["attempt.json", "compile.json", "compile.stderr.log", "compile.stdout.log"]);
  });
});
