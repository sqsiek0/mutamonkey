import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { PlannedMutant } from "../../src/mutation/selection.ts";
import type { MutationPlan } from "../../src/plan.ts";
import type { Verdict } from "../../src/run/classify.ts";
import type { TranscriptReading } from "../../src/run/transcript.ts";
import { defaultOutOf, exampleDir, projectDir, runCli, startCli, type CliResult } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { renderTiming, timingOf } from "../helpers/run-timing.ts";
import { developerKey, isSimulatorOrClient, leftovers, portListening, processes, sessionSimulator } from "../helpers/sdk-processes.ts";
import { waitFor } from "../helpers/wait.ts";

// Slow test on the real SDK (`npm run test:sdk`): the C1 control set on the validation project examples/validation.
// Five cases, each with its own state and exit code: a detected mutation, a deliberately uncovered mutation, a separate
// build error, a separate execution failure and stopping on a failing baseline.
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;
// The C1 goal: a full run takes at most 10 minutes from invocation to a finished report. The test time limit is that goal.
const TEN_MINUTES_MS = 600_000;

// Pinned set: functions of the validation project with their mutant counts. A comparison yields two mutants (the
// neighbouring and the opposite operator), other operators one. A change in examples/validation that adds or removes a
// mutation site changes the count and requires deliberately updating this table.
const COVERED: Readonly<Record<string, number>> = {
  remaining: 1,
  isDone: 2,
  isOver: 2,
  stepChanged: 1,
  planSeconds: 2,
  fullRounds: 1,
  pastRounds: 1,
  isWarning: 6,
  needsBeep: 4,
  beepEnabled: 1,
  savesWorkout: 1,
};
// source/History.mc: deliberately without tests, so all mutants pass.
const UNCOVERED: Readonly<Record<string, number>> = { average: 2, isImproving: 2, needsRest: 5, wholeMinutes: 1 };
// source/Caption.mc: string concatenation whose mutant fails type checking.
const COMPILE_ERROR_FILE = "source/Caption.mc";
const COMPILE_ERROR_MUTANTS = 1;

const KILLED = Object.values(COVERED).reduce((sum, count) => sum + count, 0);
const SURVIVED = Object.values(UNCOVERED).reduce((sum, count) => sum + count, 0);
const PINNED = KILLED + SURVIVED + COMPILE_ERROR_MUTANTS;

// Project tests in transcript order: the tests/ directory alphabetically, functions in file order.
const TESTS: readonly string[] = ["test_interval", ...Object.keys(COVERED).map((fn) => `test_${fn}`)];

const STATES = ["Killed", "Survived", "Timeout", "CompileError", "RuntimeError", "Inconclusive", "Pending", "NotRun(limit)", "Ignored"] as const;
type StateCounts = Record<(typeof STATES)[number], number>;
// Counts of all nine states without zeros, in model order.
const countsOf = (nonZero: Partial<StateCounts>): Record<string, number> =>
  Object.fromEntries(STATES.filter((state) => (nonZero[state] ?? 0) !== 0).map((state) => [state, nonZero[state] ?? 0]));

type Expected =
  | { readonly state: "Killed"; readonly test: string }
  | { readonly state: "Survived" }
  | { readonly state: "CompileError" };

// The expected state without failures depends on the function the mutant lies in. undefined: a mutant outside the table.
function expectedIn(path: string, fn: string): Expected | undefined {
  if (path === "source/Intervals.mc" && fn in COVERED) return { state: "Killed", test: `test_${fn}` };
  if (path === "source/History.mc" && fn in UNCOVERED) return { state: "Survived" };
  if (path === COMPILE_ERROR_FILE && fn === "interval") return { state: "CompileError" };
  return undefined;
}

// Name of the function a line lies in: the closest function declaration above it.
function functionAt(lines: readonly string[], line: number): string {
  for (let index = line - 1; index >= 0; index--) {
    const match = /^\s*function (\w+)\(/.exec(lines[index] ?? "");
    if (match !== null) return match[1] as string;
  }
  throw new Error(`line ${line} is not inside any function`);
}

type MutantVerdict = Verdict & { readonly attempts: readonly string[]; readonly timeoutCheck: unknown };
type PlacedMutant = {
  readonly dir: string;
  readonly path: string;
  readonly fn: string;
  readonly mutant: PlannedMutant;
  readonly verdict: MutantVerdict;
};

function mutantsOf(project: string, runDir: string): readonly PlacedMutant[] {
  return runRecord(project).mutants.map((entry) => {
    const mutant = readJson<PlannedMutant>(join(runDir, entry.dir, "mutant.json"));
    const lines = readFileSync(join(project, mutant.edit.path), "utf8").split("\n");
    const verdict = readJson<MutantVerdict>(join(runDir, entry.dir, "verdict.json"));
    return { dir: entry.dir, path: mutant.edit.path, fn: functionAt(lines, mutant.location.line), mutant, verdict };
  });
}

// The mutant count in every project function matches the table: the table pins the set.
function assertPinnedSet(mutants: readonly PlacedMutant[]): void {
  assert.equal(mutants.length, PINNED, "mutant count of the pinned set");
  for (const [path, table] of [
    ["source/Intervals.mc", COVERED],
    ["source/History.mc", UNCOVERED],
  ] as const) {
    for (const [fn, count] of Object.entries(table)) {
      assert.equal(mutants.filter((entry) => entry.path === path && entry.fn === fn).length, count, `${path}: ${fn}`);
    }
  }
  assert.equal(mutants.filter((entry) => entry.path === COMPILE_ERROR_FILE).length, COMPILE_ERROR_MUTANTS);
}

// States without failures per project: every mutant has exactly one attempt, no retry or control baseline.
function assertNaturalStates(mutants: readonly PlacedMutant[], except: readonly string[] = []): void {
  for (const { dir, path, fn, verdict } of mutants) {
    if (except.includes(dir)) continue;
    const expected = expectedIn(path, fn);
    assert.ok(expected !== undefined, `${dir}: mutant in ${path}:${fn}, which is not in the table`);
    assert.equal(verdict.state, expected.state, `${dir}: ${verdict.reason}`);
    assert.deepEqual(verdict.attempts, ["attempts/0001"], dir);
    assert.equal(verdict.timeoutCheck, null, dir);
  }
}

type ProcessJson = { readonly pid: number; readonly exitCode: number | null; readonly signal: string | null; readonly termination: string; readonly startedAtUnixMs: number; readonly durationMs: number };
type Compile = { readonly kind: string; readonly process: ProcessJson; readonly buildSuccessful: boolean; readonly errorLines: readonly string[] };
type Tests = { readonly kind: string; readonly simulator: { readonly port: number; readonly stop: ProcessJson } | null };
type Program = { readonly sha256: string; readonly size: number };
type Outcome = NonNullable<ReturnType<typeof runRecord>["outcome"]>;

// The assessment from run.json; null only after an error that stopped the run before assessment.
function outcomeOf(record: ReturnType<typeof runRecord>): Outcome & { readonly counts: StateCounts; readonly score: Exclude<Outcome["score"], null> } {
  const { outcome } = record;
  if (outcome === null || outcome.counts === null || outcome.score === null) throw new Error("no assessment in run.json");
  return outcome as Outcome & { readonly counts: StateCounts; readonly score: Exclude<Outcome["score"], null> };
}

function timedRun(t: TestContext, project: string, sdkDir: string): { readonly result: CliResult; readonly wallMs: number } {
  const startedAt = performance.now();
  const result = runCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--no-color"], { cwd: project });
  return { result, wallMs: Math.round(performance.now() - startedAt) };
}

// The run directory while the CLI runs, once the plan is written (the plan is made before the baseline).
function plannedRunDir(project: string): string | null {
  const out = defaultOutOf(project);
  if (!existsSync(out)) return null;
  const runs = readdirSync(out);
  const runDir = runs.length === 1 ? join(out, runs[0] as string) : null;
  return runDir !== null && existsSync(join(runDir, "plan.json")) ? runDir : null;
}

describe("C1 control set on the validation project", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("1–3: full run: detected, deliberately uncovered and build-error mutations have separate states, and the assessment is complete with code 0", { timeout: TEN_MINUTES_MS }, (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = exampleDir(t, "validation");

    const { result, wallMs } = timedRun(t, project, sdkDir);
    // Run time from the evidence, before any result check can fail.
    if (existsSync(defaultOutOf(project)) && readdirSync(defaultOutOf(project)).length === 1) {
      t.diagnostic(renderTiming("run time", timingOf(runDirOf(project), wallMs)));
    }

    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout.slice(-3000)}`);
    const runDir = runDirOf(project);
    const record = runRecord(project);
    assert.deepEqual(record.baseline, { attempt: "baseline/attempts/0001", valid: true, expectedTests: TESTS });

    // Every mutant has the state from the project table and full evidence of its single attempt.
    const mutants = mutantsOf(project, runDir);
    assertPinnedSet(mutants);
    for (const { dir, path, fn, mutant, verdict } of mutants) {
      const expected = expectedIn(path, fn);
      assert.ok(expected !== undefined, `${dir}: mutant in ${path}:${fn}, which is not in the table`);
      const swap = `${dir} (${path}:${fn}, ${mutant.edit.original} → ${mutant.edit.replacement})`;
      assert.equal(verdict.state, expected.state, `${swap}: ${verdict.reason}`);
      assert.deepEqual(verdict.attempts, ["attempts/0001"], swap);
      assert.equal(verdict.timeoutCheck, null, swap);
      const attempt = join(runDir, dir, "attempts/0001");
      for (const name of ["attempt.json", "compile.json", "compile.stdout.log", "compile.stderr.log"]) assert.ok(existsSync(join(attempt, name)), `${swap}: missing ${name}`);
      const compile = readJson<Compile>(join(attempt, "compile.json"));
      assert.equal(compile.kind, "ran", swap);
      if (expected.state === "CompileError") {
        assert.deepEqual([compile.process.exitCode, compile.buildSuccessful], [105, false], swap);
        assert.ok(compile.errorLines.some((line) => line.includes("Cannot perform operation 'sub' on types")), `${swap}: ${compile.errorLines.join(" | ")}`);
        for (const name of ["program.json", "tests.json", "parse.json"]) assert.equal(existsSync(join(attempt, name)), false, `${swap}: no ${name} without a program`);
        continue;
      }
      assert.deepEqual([compile.process.exitCode, compile.buildSuccessful], [0, true], swap);
      assert.ok(readJson<Program>(join(attempt, "program.json")).size > 0, swap);
      for (const name of ["tests.json", "parse.json", "tests.stdout.log", "tests.stderr.log", "simulator.stdout.log", "simulator.stderr.log"]) {
        assert.ok(existsSync(join(attempt, name)), `${swap}: missing ${name}`);
      }
      const tests = readJson<Tests>(join(attempt, "tests.json"));
      assert.equal(tests.simulator?.stop.termination, "owner-stop", `${swap}: the simulator did not survive the tests`);
      const transcript = readJson<TranscriptReading>(join(attempt, "parse.json"));
      assert.equal(transcript.kind, "complete", `${swap}: ${JSON.stringify(transcript)}`);
      if (transcript.kind !== "complete") continue;
      if (expected.state === "Killed") {
        assert.equal(transcript.verdict, "FAILED", swap);
        assert.deepEqual(verdict.state === "Killed" ? verdict.detectedBy : [], [expected.test], swap);
        assert.deepEqual(
          transcript.tests.filter((test) => test.status !== "PASS").map((test) => [test.name, test.status, test.entry?.kind]),
          [[expected.test, "FAIL", "returned-false"]],
          swap,
        );
      } else {
        assert.equal(transcript.verdict, "PASSED", swap);
        assert.deepEqual(transcript.tests.map((test) => test.status), TESTS.map(() => "PASS"), swap);
      }
    }

    // Every tested mutant's program differs from the baseline program: the tests ran on the mutated program.
    const baseline = readJson<Program>(join(runDir, "baseline/attempts/0001/program.json"));
    for (const { dir, verdict } of mutants) {
      if (verdict.state === "CompileError") continue;
      const program = readJson<Program>(join(runDir, dir, "attempts/0001/program.json"));
      assert.match(program.sha256, /^[0-9a-f]{64}$/, dir);
      assert.notEqual(program.sha256, baseline.sha256, `${dir}: the mutant PRG equals the baseline`);
    }

    // A build error is outside the score, and the assessment is complete: detected out of detected and undetected.
    const outcome = outcomeOf(record);
    assert.equal(outcome.completeness, "complete", outcome.reason);
    assert.deepEqual(countsOf(outcome.counts), { Killed: KILLED, Survived: SURVIVED, CompileError: COMPILE_ERROR_MUTANTS });
    assert.deepEqual(outcome.score, {
      kind: "percent",
      percent: (KILLED * 100) / (KILLED + SURVIVED),
      detected: KILLED,
      evaluated: KILLED + SURVIVED,
      binding: true,
    });
    assert.match(result.stdout, /^Assessment complete: all mutants decided$/m);
    assert.match(
      result.stdout,
      new RegExp(`^States: Killed ${KILLED}, Survived ${SURVIVED}, Timeout 0, CompileError ${COMPILE_ERROR_MUTANTS}, RuntimeError 0, Inconclusive 0, Pending 0, NotRun\\(limit\\) 0, Ignored 0$`, "m"),
    );
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });

  it("4: an execution failure of one attempt is RuntimeError and code 2, and the other mutants have the failure-free states", { timeout: TEN_MINUTES_MS }, async (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = exampleDir(t, "validation");

    const running = startCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--no-color"], { cwd: project });
    // A failing test: first the tool's own cleanup, so no CLI process or simulator stays.
    t.after(async () => {
      running.child.kill("SIGINT");
      await Promise.race([running.finished, new Promise((resolve) => setTimeout(resolve, 10_000))]);
      running.child.kill("SIGKILL");
    });

    // The failure hits the last attempt in execution order (mutants go in ascending ID order) that starts the simulator.
    // The Caption.mc mutant does not start the simulator (CompileError), so it cannot be the target.
    const runDir = await waitFor("the run plan", () => plannedRunDir(project), 60_000);
    const plan = readJson<MutationPlan>(join(runDir, "plan.json"));
    const target = plan.mutants.findLast((mutant) => mutant.disposition.state === "Pending" && mutant.edit.path !== COMPILE_ERROR_FILE);
    assert.ok(target !== undefined, "the plan has no mutant that starts the simulator");
    // In the plan and terminal the mutant directory is just the ID prefix; in run.json and verdict.json it has the mutants/ prefix.
    const targetDir = join("mutants", target.dir);
    const attempt = join(runDir, "mutants", target.dir, "attempts/0001");
    // The session simulator of the target attempt dies from SIGKILL once its test client runs. The simulator is the
    // one with this attempt's private TMPDIR, so no other simulator on the machine is touched.
    await waitFor("the target test client", () => (existsSync(join(attempt, "tests.stdout.log")) ? true : null), TEN_MINUTES_MS, 20);
    const simulatorPid = await waitFor("the target session simulator", () => sessionSimulator(`${join(attempt, "simulator-tmp")}/`), 5_000, 20);
    process.kill(simulatorPid, "SIGKILL");
    const killedAtUnixMs = Date.now();

    const result = await running.finished;
    t.diagnostic(`stdout (from the assessment line):\n${result.stdout.slice(result.stdout.lastIndexOf("\nAssessment ") + 1)}`);
    if (result.stderr !== "") t.diagnostic(`stderr:\n${result.stderr}`);

    assert.equal(result.code, 2, result.stderr);
    assert.doesNotMatch(result.stderr, /invalid run/);

    const record = runRecord(project);
    const mutants = mutantsOf(project, runDir);
    assertPinnedSet(mutants);
    const blocked = mutants.filter(({ verdict }) => verdict.state === "RuntimeError");
    assert.deepEqual(blocked.map(({ dir }) => dir), [targetDir]);
    assertNaturalStates(mutants, [targetDir]);
    const verdict = blocked[0]?.verdict;
    if (verdict === undefined || verdict.state !== "RuntimeError") throw new Error("no RuntimeError verdict");
    assert.match(verdict.reason, /simulator exited before the tests finished \(process-exit, exit status unknown\)/);
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    assert.equal(verdict.timeoutCheck, null);
    assert.match(result.stdout, new RegExp(`^\\[${PINNED}/${PINNED}\\] ${target.dir} .*  RuntimeError: simulator exited before the tests finished`, "m"));

    // Attempt evidence: the real compiler built the program, the test client ran, and the session ended on its own
    // (our SIGKILL) before the owner stopped it, on the session's own port.
    const compile = readJson<Compile>(join(attempt, "compile.json"));
    assert.deepEqual([compile.kind, compile.process.exitCode, compile.buildSuccessful], ["ran", 0, true]);
    assert.ok(readJson<Program>(join(attempt, "program.json")).size > 0);
    const tests = readJson<Tests>(join(attempt, "tests.json"));
    assert.equal(tests.kind, "ran");
    const session = tests.simulator;
    if (session === null) throw new Error("the target attempt has no simulator session");
    // Launch Services started the simulator, so its exit status is unknown; the evidence names the killed process itself.
    assert.deepEqual(
      [session.stop.termination, session.stop.exitCode, session.stop.signal, session.stop.pid],
      ["process-exit", null, null, simulatorPid],
    );
    assert.notEqual(session.port, 1234, "the session used the shared default port");
    assert.equal(portListening(session.port), false, "the session port still listens after the run");
    const stopEndUnixMs = session.stop.startedAtUnixMs + session.stop.durationMs;
    t.diagnostic(`simulator killed ${stopEndUnixMs - killedAtUnixMs} ms before its session ended`);

    // The failure is outside the score and is not detection: the assessment is partial with one undecided mutant,
    // and the provisional score does not count the failure target.
    const outcome = outcomeOf(record);
    assert.equal(outcome.completeness, "partial");
    assert.equal(outcome.reason, "undecided mutants: RuntimeError 1");
    assert.equal(outcome.missing, 1);
    const natural = expectedIn(target.edit.path, functionAt(readFileSync(join(project, target.edit.path), "utf8").split("\n"), target.location.line));
    if (natural === undefined || natural.state === "CompileError") throw new Error("the failure target is not in the state table");
    const detected = KILLED - (natural.state === "Killed" ? 1 : 0);
    const evaluated = KILLED + SURVIVED - 1;
    assert.deepEqual(countsOf(outcome.counts), {
      ...(natural.state === "Killed" ? { Killed: KILLED - 1, Survived: SURVIVED } : { Killed: KILLED, Survived: SURVIVED - 1 }),
      CompileError: COMPILE_ERROR_MUTANTS,
      RuntimeError: 1,
    });
    assert.deepEqual(outcome.score, { kind: "percent", percent: (detected * 100) / evaluated, detected, evaluated, binding: false });
    assert.match(result.stdout, /^Assessment partial: undecided mutants: RuntimeError 1$/m);
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });

  it("5: a failing baseline stops the study with code 3 without any mutant attempt", { timeout: 120_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = exampleDir(t, "validation");
    // The always_fails test from failing/ enters the build only after the directory is added to sourcePath.
    const sources = "base.sourcePath = source;tests\n";
    const jungle = readFileSync(join(project, "monkey.jungle"), "utf8");
    assert.ok(jungle.includes(sources), "the validation project's monkey.jungle changed its sourcePath");
    writeFileSync(join(project, "monkey.jungle"), jungle.replace(sources, "base.sourcePath = source;tests;failing\n"));

    const { result } = timedRun(t, project, sdkDir);
    t.diagnostic(`stderr:\n${result.stderr}`);

    assert.equal(result.code, 3, result.stderr);
    assert.match(
      result.stderr,
      /^mutamonkey: invalid run: the baseline must pass with at least one test and no FAIL or ERROR, and no mutants were run\. Reason: baseline fails: always_fails FAIL\.$/m,
    );

    const runDir = runDirOf(project);
    const record = runRecord(project);
    assert.deepEqual(record.baseline, { attempt: "baseline/attempts/0001", valid: false, reason: "baseline fails: always_fails FAIL" });
    // A real client ran the baseline tests: the project tests pass, always_fails returns false.
    const transcript = readJson<TranscriptReading>(join(runDir, "baseline/attempts/0001/parse.json"));
    assert.equal(transcript.kind, "complete", JSON.stringify(transcript));
    if (transcript.kind === "complete") {
      assert.equal(transcript.verdict, "FAILED");
      assert.equal(transcript.tests.length, TESTS.length + 1);
      assert.deepEqual(
        transcript.tests.filter((test) => test.status !== "PASS").map((test) => [test.name, test.status, test.entry?.kind]),
        [["always_fails", "FAIL", "returned-false"]],
      );
    }

    // No mutant ran: there are no attempt directories, and every mutant is Pending with a reason.
    assert.equal(existsSync(join(runDir, "control-baseline")), false);
    const mutants = mutantsOf(project, runDir);
    assert.equal(mutants.length, PINNED);
    for (const { dir, mutant, verdict } of mutants) {
      assert.equal(existsSync(join(runDir, dir, "attempts")), false, `${dir}: a mutant attempt after a failed baseline`);
      assert.deepEqual(verdict, {
        id: mutant.id,
        state: "Pending",
        reason: "baseline baseline/attempts/0001 did not pass, so the mutant was not run",
        attempts: [],
        decidedBy: null,
        timeoutCheck: null,
      });
    }
    const outcome = outcomeOf(record);
    assert.equal(outcome.completeness, "invalid");
    assert.deepEqual(countsOf(outcome.counts), { Pending: PINNED });
    assert.equal(outcome.score.kind, "n/a");
    assert.match(result.stdout, /^Assessment invalid \(invalid run\): invalid run: the baseline must pass/m);
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });
});
