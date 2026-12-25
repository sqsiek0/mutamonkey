import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Mutant } from "../src/mutation/planner.ts";
import type { TimeoutCheck } from "../src/run/classify.ts";
import type { MutantState } from "../src/run/results.ts";
import { fileURLToPath } from "node:url";
import { runCli, startCli, stubSdk, type CliResult } from "./helpers/cli.ts";
import { countFiles, readJson, runDirOf, runRecord, startFakeRun, type Program, type SyntheticRecording } from "./helpers/fake-run.ts";
import { GOAL, loopProject, selectedMutants, sequence, THREE_MUTANTS } from "./helpers/sequence.ts";
import { waitFor } from "./helpers/wait.ts";

const RECORDINGS = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "toolchain", "recordings");

// Run interruption through the CLI seam with the fake toolchain. `*-held` recordings hold an attempt until interruption
// (replay waits for the AbortSignal), so the test has a window for a signal; after interruption they return as `aborted`.
const HELD: readonly SyntheticRecording[] = [
  { scenario: "tests-held", operation: "runTests", termination: "aborted", exitCode: null, signal: "SIGTERM", stdout: "Executing test: partial\n", holdMs: 120_000 },
  { scenario: "compile-held", operation: "compile", termination: "aborted", exitCode: null, signal: "SIGTERM", holdMs: 120_000 },
  // The phase limit has passed, and the boundary is still cleaning up (until SIGKILL): the process has `external-deadline` when the signal arrives.
  { scenario: "tests-deadline-held", operation: "runTests", termination: "external-deadline", exitCode: null, signal: "SIGKILL", stdout: "Executing test: partial\n", holdMs: 120_000 },
  { scenario: "compile-deadline-held", operation: "compile", termination: "external-deadline", exitCode: null, signal: "SIGKILL", holdMs: 120_000 },
  // The client leader exited on its own (process-exit) while a descendant holds the pipes: the boundary keeps `process-exit`
  // even after our `stop()` caused by the signal, so the signal does not interrupt this attempt. The recording carries a full verdict.
  {
    scenario: "tests-fail-exit-held",
    operation: "runTests",
    termination: "process-exit",
    exitCode: 1,
    signal: null,
    stdout: readFileSync(join(RECORDINGS, "tests-fail", "stdout.log"), "utf8"),
    holdMs: 120_000,
  },
  {
    scenario: "tests-pass-exit-held",
    operation: "runTests",
    termination: "process-exit",
    exitCode: 0,
    signal: null,
    stdout: readFileSync(join(RECORDINGS, "tests-pass", "stdout.log"), "utf8"),
    holdMs: 120_000,
  },
  // The program push already failed (one complete record, the debug push not started yet), and the client waits.
  {
    scenario: "tests-push-failed-held",
    operation: "runTests",
    termination: "aborted",
    exitCode: null,
    signal: "SIGTERM",
    stdout: "",
    holdMs: 120_000,
    push: [
      '$ push exit 0: --transport=tcp --transport_args=127.0.0.1:58419 push "/tmp/mutamonkey-prg-x/ppp/mutamonkey.prg" "0:/GARMIN/APPS/mutamonkey.prg"',
      "Could not open file: /tmp/mutamonkey-prg-x/pp Error: 1",
      "",
    ].join("\n"),
  },
];

type PendingVerdict = {
  readonly id: string;
  readonly state: MutantState;
  readonly reason: string;
  readonly interruptedBy?: string;
  readonly attempts: readonly string[];
  readonly decidedBy: string | null;
  readonly timeoutCheck: TimeoutCheck | null;
};

type Interrupted = { project: string; result: CliResult & { signal: NodeJS.Signals | null }; runDir: string; mutants: readonly Mutant[] };

// Starts `run`, waits until the fake toolchain has written `held` test logs (that many attempts reached the test phase,
// or a compilation is in progress), sends the signal and waits for the process to end.
async function interrupt(
  t: TestContext,
  program: Program,
  options: { signal: NodeJS.Signals; logs: { file: string; count: number }; source?: string },
): Promise<Interrupted> {
  const project = loopProject(t);
  if (options.source !== undefined) writeFileSync(join(project, GOAL), options.source);
  const running = startFakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program, synthetic: HELD });
  t.after(() => running.child.kill("SIGKILL"));
  await waitFor(`${options.logs.count} × ${options.logs.file}`, () => countFiles(project, options.logs.file) >= options.logs.count);
  running.child.kill(options.signal);
  const result = await running.finished;
  const runDir = runDirOf(project);
  const mutants = selectedMutants(project);
  return { project, result, runDir, mutants };
}

const verdictOf = (run: Interrupted, mutant: Mutant): PendingVerdict =>
  readJson<PendingVerdict>(join(run.runDir, "mutants", mutant.dir, "verdict.json"));
const mutantAttempts = (run: Interrupted, mutant: Mutant): readonly string[] => {
  const dir = join(run.runDir, "mutants", mutant.dir, "attempts");
  return existsSync(dir) ? readdirSync(dir).toSorted() : [];
};

describe("run: interruption by a signal during a mutant attempt", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal}: code 130, evidence of the interrupted attempt, Pending with a reason, the reason in run.json`, async (t) => {
      const run = await interrupt(t, sequence("tests-pass", "tests-fail", "tests-held"), {
        signal,
        logs: { file: "tests.stdout.log", count: 3 },
        source: THREE_MUTANTS,
      });

      assert.equal(run.result.code, 130, run.result.stderr);
      assert.equal(run.result.signal, null);
      assert.match(run.result.stderr, new RegExp(`received ${signal}`));
      const [killed, held, unstarted] = run.mutants as [Mutant, Mutant, Mutant];

      assert.equal(verdictOf(run, killed).state, "Killed");

      const heldVerdict = verdictOf(run, held);
      assert.equal(heldVerdict.state, "Pending");
      assert.equal(heldVerdict.interruptedBy, signal);
      assert.match(heldVerdict.reason, new RegExp(`interrupted by signal ${signal} during attempt mutants/${held.dir}/attempts/0001`));
      assert.deepEqual(heldVerdict.attempts, ["attempts/0001"]);
      assert.equal(heldVerdict.decidedBy, null);
      const attempt = join(run.runDir, "mutants", held.dir, "attempts", "0001");
      const tests = readJson<{ kind: string; process: { termination: string; signal: string | null } }>(join(attempt, "tests.json"));
      assert.equal(tests.process.termination, "aborted");
      assert.equal(readFileSync(join(attempt, "tests.stdout.log"), "utf8"), "Executing test: partial\n");
      assert.ok(existsSync(join(attempt, "attempt.json")) && existsSync(join(attempt, "compile.json")));

      const unstartedVerdict = verdictOf(run, unstarted);
      assert.equal(unstartedVerdict.state, "Pending");
      assert.equal(unstartedVerdict.interruptedBy, signal);
      assert.match(unstartedVerdict.reason, new RegExp(`interrupted by signal ${signal} before this mutant's attempts started`));
      assert.deepEqual(unstartedVerdict.attempts, []);
      assert.deepEqual(mutantAttempts(run, unstarted), []);

      const record = runRecord(run.project);
      assert.equal(record.outcome?.exitCode, 130);
      assert.equal(record.outcome?.completeness, "partial");
      // Ignored 3: the silenced >= → < replacements (ONE_MUTANT_PER_COMPARISON).
      assert.deepEqual(record.outcome?.counts, {
        Killed: 1, Survived: 0, Timeout: 0, CompileError: 0, RuntimeError: 0, Inconclusive: 0, Pending: 2, "NotRun(limit)": 0, Ignored: 3,
      });
      assert.match(record.outcome?.reason ?? "", new RegExp(`interrupted by signal ${signal} during attempt`));
      assert.notEqual(record.finishedAt, null);
      assert.equal(record.interrupt?.signal, signal);
      assert.equal(record.interrupt?.during, "mutant");
      assert.equal(record.interrupt?.attempt, `mutants/${held.dir}/attempts/0001`);
      assert.deepEqual(record.interrupt?.later, []);
      assert.equal(existsSync(join(run.runDir, "run.json.tmp")), false);

      assert.match(run.result.stdout, new RegExp(`Interrupted by signal ${signal}`));
      assert.match(run.result.stdout, /Assessment partial: .*\nStates: .*Killed 1.*Pending 2/);
      assert.match(run.result.stdout, new RegExp(`\\[2/3\\] ${held.dir} .*Pending: interrupted by signal`));
    });
  }

  it("an interrupted mutant compilation: Pending with compile evidence, without tests.json", async (t) => {
    const run = await interrupt(t, { ...sequence("tests-pass"), compile: ["compile-pass", "compile-held"] }, {
      signal: "SIGINT",
      logs: { file: "compile.stdout.log", count: 2 },
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    const [mutant] = run.mutants as [Mutant];
    const verdict = verdictOf(run, mutant);
    assert.equal(verdict.state, "Pending");
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    const attempt = join(run.runDir, "mutants", mutant.dir, "attempts", "0001");
    assert.equal(readJson<{ process: { termination: string } }>(join(attempt, "compile.json")).process.termination, "aborted");
    assert.equal(existsSync(join(attempt, "tests.json")), false);
    assert.equal(runRecord(run.project).interrupt?.during, "mutant");
  });

  // #73, point 5: writing the interrupted mutant's result fails. The run ends with an error, and run.json still says
  // which attempt the signal interrupted.
  it("an error while saving the interrupted mutant: code 5, and run.json keeps the interrupted attempt", async (t) => {
    const project = loopProject(t);
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program: sequence("tests-pass", "tests-held"), synthetic: HELD });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the mutant attempt's tests", () => countFiles(project, "tests.stdout.log") >= 2);
    const runDir = runDirOf(project);
    const [mutant] = selectedMutants(project);
    assert.ok(mutant !== undefined);
    // A taken verdict.json makes writing the mutant's result (flag wx) fail.
    writeFileSync(join(runDir, "mutants", mutant.dir, "verdict.json"), "{}\n");
    running.child.kill("SIGINT");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    const record = runRecord(project);
    assert.equal(record.outcome?.exitCode, 5);
    assert.match(record.outcome?.reason ?? "", /EEXIST/);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.interrupt?.during, "mutant");
    assert.equal(record.interrupt?.attempt, `mutants/${mutant.dir}/attempts/0001`);
    assert.equal(runCli(["report", "--run", runDir, "--format", "json,html"], { cwd: project }).code, 0);
  });
});

describe("run: interrupting the baseline and control baseline", () => {
  it("an interrupted baseline is not a failed baseline: code 130, all mutants Pending, no baseline judgement", async (t) => {
    const run = await interrupt(t, sequence("tests-held"), { signal: "SIGINT", logs: { file: "tests.stdout.log", count: 1 }, source: THREE_MUTANTS });

    assert.equal(run.result.code, 130, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /invalid run/);
    assert.deepEqual(run.mutants.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending", "Pending"]);
    for (const mutant of run.mutants) {
      assert.match(verdictOf(run, mutant).reason, /interrupted by signal SIGINT during the baseline \(baseline\/attempts\/0001\); no mutants were run/);
      assert.deepEqual(mutantAttempts(run, mutant), []);
    }
    const record = runRecord(run.project);
    assert.equal(record.baseline, null);
    assert.equal(record.outcome?.completeness, "partial");
    assert.equal(record.outcome?.counts?.Pending, 3);
    assert.equal(record.interrupt?.during, "baseline");
    assert.equal(record.interrupt?.attempt, "baseline/attempts/0001");
    const baseline = join(run.runDir, "baseline", "attempts", "0001");
    assert.equal(readJson<{ process: { termination: string } }>(join(baseline, "tests.json")).process.termination, "aborted");
  });

  it("an interrupted control baseline: the mutant is Pending with pointers, without Timeout or an invalid run", async (t) => {
    const run = await interrupt(t, sequence("tests-pass", "tests-hang", "tests-hang", "tests-held"), {
      signal: "SIGTERM",
      logs: { file: "tests.stdout.log", count: 4 },
      source: THREE_MUTANTS,
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /invalid run/);
    const [triggering, ...rest] = run.mutants as [Mutant, Mutant, Mutant];
    const verdict = verdictOf(run, triggering);
    assert.equal(verdict.state, "Pending");
    assert.deepEqual(verdict.attempts, ["attempts/0001", "attempts/0002"]);
    assert.deepEqual(verdict.timeoutCheck, {
      triggeredBy: "attempts/0001",
      retry: "attempts/0002",
      controlBaseline: "control-baseline/attempts/0001",
    });
    assert.deepEqual(rest.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending"]);
    const record = runRecord(run.project);
    assert.deepEqual(record.controlBaselines, [
      { attempt: "control-baseline/attempts/0001", triggeredBy: { mutant: `mutants/${triggering.dir}`, attempt: "attempts/0001" }, passed: null },
    ]);
    assert.equal(record.interrupt?.during, "control-baseline");
    assert.equal(record.interrupt?.attempt, "control-baseline/attempts/0001");
    assert.equal(record.outcome?.counts?.Timeout, 0);
    assert.equal(record.outcome?.counts?.Pending, 3);
    const control = join(run.runDir, "control-baseline", "attempts", "0001");
    assert.equal(readJson<{ process: { termination: string } }>(join(control, "tests.json")).process.termination, "aborted");
  });
});

describe("run: a signal during cleanup after a phase limit", () => {
  it("baseline: code 130 and all mutants Pending, not an invalid run", async (t) => {
    const run = await interrupt(t, sequence("tests-deadline-held"), { signal: "SIGINT", logs: { file: "tests.stdout.log", count: 1 }, source: THREE_MUTANTS });

    assert.equal(run.result.code, 130, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /invalid run/);
    assert.deepEqual(run.mutants.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending", "Pending"]);
    const record = runRecord(run.project);
    assert.equal(record.baseline, null);
    assert.equal(record.interrupt?.during, "baseline");
    assert.equal(record.interrupt?.attempt, "baseline/attempts/0001");
  });

  it("mutant compilation: Pending with evidence, not Inconclusive, code 130", async (t) => {
    const run = await interrupt(t, { ...sequence("tests-pass"), compile: ["compile-pass", "compile-deadline-held"] }, {
      signal: "SIGTERM",
      logs: { file: "compile.stdout.log", count: 2 },
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    const [mutant] = run.mutants as [Mutant];
    const verdict = verdictOf(run, mutant);
    assert.equal(verdict.state, "Pending");
    assert.equal(verdict.interruptedBy, "SIGTERM");
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    const record = runRecord(run.project);
    assert.equal(record.interrupt?.during, "mutant");
    assert.equal(record.outcome?.exitCode, 130);
    assert.equal(record.outcome?.counts?.Inconclusive, 0);
  });

  it("mutant tests: this attempt is interrupted, not only the next one", async (t) => {
    const run = await interrupt(t, sequence("tests-pass", "tests-deadline-held"), {
      signal: "SIGINT",
      logs: { file: "tests.stdout.log", count: 2 },
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    const [mutant] = run.mutants as [Mutant];
    const verdict = verdictOf(run, mutant);
    assert.equal(verdict.state, "Pending");
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    assert.match(verdict.reason, /during attempt mutants\/.*\/attempts\/0001/);
    assert.deepEqual(mutantAttempts(run, mutant), ["0001"]);
    const record = runRecord(run.project);
    assert.equal(record.interrupt?.during, "mutant");
    assert.equal(record.interrupt?.attempt, `mutants/${mutant.dir}/attempts/0001`);
  });

  it("control baseline: passed null, the mutant Pending, no invalid run", async (t) => {
    const run = await interrupt(t, sequence("tests-pass", "tests-hang", "tests-hang", "tests-deadline-held"), {
      signal: "SIGINT",
      logs: { file: "tests.stdout.log", count: 4 },
      source: THREE_MUTANTS,
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /invalid run/);
    const [triggering, ...rest] = run.mutants as [Mutant, Mutant, Mutant];
    assert.equal(verdictOf(run, triggering).state, "Pending");
    assert.deepEqual(rest.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending"]);
    const record = runRecord(run.project);
    assert.deepEqual(record.controlBaselines.map((control) => control.passed), [null]);
    assert.equal(record.interrupt?.during, "control-baseline");
    assert.equal(record.outcome?.counts?.Timeout, 0);
  });
});

describe("run: a signal after the attempt process leader exited on its own", () => {
  it("mutant tests: the leader exited on its own, then a signal: the attempt result stays (Killed), interruption only before the next one", async (t) => {
    const run = await interrupt(t, sequence("tests-pass", "tests-fail-exit-held"), {
      signal: "SIGINT",
      logs: { file: "tests.stdout.log", count: 2 },
      source: THREE_MUTANTS,
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    const [decided, ...unstarted] = run.mutants as [Mutant, Mutant, Mutant];
    const verdict = verdictOf(run, decided);
    assert.equal(verdict.state, "Killed");
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    const tests = readJson<{ process: { termination: string; exitCode: number | null } }>(
      join(run.runDir, "mutants", decided.dir, "attempts", "0001", "tests.json"),
    );
    assert.equal(tests.process.termination, "process-exit");
    assert.deepEqual(unstarted.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending"]);
    assert.deepEqual(unstarted.map((mutant) => mutantAttempts(run, mutant)), [[], []]);
    const record = runRecord(run.project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.interrupt?.during, null);
    assert.equal(record.outcome?.exitCode, 130);
    assert.equal(record.outcome?.counts?.Killed, 1);
    assert.equal(record.outcome?.counts?.Pending, 2);
  });

  // A failed program push decides RuntimeError whatever stopped the client: the run's signal (here) or the attempt itself
  // after the push (#83, the signal then arrives while the simulator stops). Either way the signal does not undo it.
  it("mutant tests: the program push failed, then a signal: the attempt result stays (RuntimeError)", async (t) => {
    const run = await interrupt(t, sequence("tests-pass", "tests-push-failed-held"), {
      signal: "SIGINT",
      logs: { file: "tests.push.log", count: 1 },
      source: THREE_MUTANTS,
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    const [decided, ...unstarted] = run.mutants as [Mutant, Mutant, Mutant];
    const verdict = verdictOf(run, decided);
    assert.equal(verdict.state, "RuntimeError", verdict.reason);
    assert.deepEqual(verdict.attempts, ["attempts/0001"]);
    assert.deepEqual(unstarted.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending"]);
    const record = runRecord(run.project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.interrupt?.during, null);
    assert.equal(record.outcome?.counts?.RuntimeError, 1);
  });

  it("baseline: the program push failed, then a signal: the run is invalid (code 3), and run.json keeps the signal", async (t) => {
    const run = await interrupt(t, sequence("tests-push-failed-held"), { signal: "SIGINT", logs: { file: "tests.push.log", count: 1 } });

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.match(run.result.stderr, /the SDK shell did not push the program/);
    const record = runRecord(run.project);
    assert.equal(record.outcome?.completeness, "invalid");
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.interrupt?.during, null);
  });

  it("baseline: the leader exited on its own, then a signal: the baseline passes, and mutants are Pending without attempts", async (t) => {
    const run = await interrupt(t, sequence("tests-pass-exit-held"), {
      signal: "SIGTERM",
      logs: { file: "tests.stdout.log", count: 1 },
      source: THREE_MUTANTS,
    });

    assert.equal(run.result.code, 130, run.result.stderr);
    const record = runRecord(run.project);
    assert.notEqual(record.baseline, null);
    assert.equal(record.interrupt?.during, null);
    assert.deepEqual(run.mutants.map((mutant) => verdictOf(run, mutant).state), ["Pending", "Pending", "Pending"]);
    assert.deepEqual(run.mutants.map((mutant) => mutantAttempts(run, mutant)), [[], [], []]);
  });
});

describe("run: a signal during the final write of run.json", () => {
  const STALL = join(dirname(fileURLToPath(import.meta.url)), "helpers", "stall.ts");

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} after the content is prepared, before replacing the file: run.json contains the signal, and the assessment code stays`, async (t) => {
      const project = loopProject(t);
      const gate = join(project, "final-save");
      const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
        cwd: project,
        program: sequence("tests-pass", "tests-fail"),
        env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_FINAL_SAVE: gate },
      });
      t.after(() => running.child.kill("SIGKILL"));
      await waitFor("the final write held", () => existsSync(`${gate}.reached`));

      running.child.kill(signal);
      await waitFor("the signal notice", () => new RegExp(`received ${signal}`).test(running.stderrSoFar()));
      writeFileSync(`${gate}.release`, "");
      const result = await running.finished;

      assert.equal(result.code, 0, result.stderr);
      const record = runRecord(project);
      assert.equal(record.interrupt?.signal, signal);
      assert.equal(record.interrupt?.during, null);
      assert.equal(record.outcome?.exitCode, 0);
      assert.equal(record.outcome?.counts?.Pending, 0);
      assert.notEqual(record.finishedAt, null);
    });
  }
});

describe("run: a signal while writing reports", () => {
  const STALL = join(dirname(fileURLToPath(import.meta.url)), "helpers", "stall.ts");

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} before writing report.json and the final run.json: the report contains the signal, as report would rebuild it`, async (t) => {
      const project = loopProject(t);
      const gate = join(project, "report-write");
      const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
        cwd: project,
        program: sequence("tests-pass", "tests-fail"),
        env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
      });
      t.after(() => running.child.kill("SIGKILL"));
      await waitFor("the report write held", () => existsSync(`${gate}.reached`));
      assert.equal(runRecord(project).interrupt, null);

      running.child.kill(signal);
      await waitFor("the signal notice", () => new RegExp(`received ${signal}`).test(running.stderrSoFar()));
      writeFileSync(`${gate}.release`, "");
      const result = await running.finished;

      assert.equal(result.code, 0, result.stderr);
      const record = runRecord(project);
      assert.equal(record.interrupt?.signal, signal);
      const written = readFileSync(join(runDirOf(project), "report.json"));
      assert.equal(JSON.parse(written.toString("utf8")).interrupt.signal, signal);

      rmSync(join(runDirOf(project), "report.json"));
      assert.equal(runCli(["report", "--run", runDirOf(project)], { cwd: project }).code, 0);
      assert.ok(readFileSync(join(runDirOf(project), "report.json")).equals(written));
    });
  }
});

describe("run: a failed report write does not erase the assessment in run.json", () => {
  const STALL = join(dirname(fileURLToPath(import.meta.url)), "helpers", "stall.ts");

  // #73, point 4: the hint to recreate the reports is copied into a shell, so a run directory with a space or a quote
  // must come out as one argument.
  it("the hint to recreate the reports works in a shell for a path with a space and a quote", async (t) => {
    const project = loopProject(t);
    const parent = mkdtempSync(join(tmpdir(), "mmk hint "));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const out = join(parent, "it's out");
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t), "--out", out], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("report write stalled", () => existsSync(`${gate}.reached`));
    const runDir = join(out, readdirSync(out)[0] as string);
    mkdirSync(join(runDir, "report.json"));
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 5, result.stderr);

    const hint = /To recreate the reports: mmk (.*)\n/.exec(result.stderr)?.[1];
    assert.ok(hint !== undefined, result.stderr);
    const args = execFileSync("sh", ["-c", `set -- ${hint}; printf '%s\\0' "$@"`], { encoding: "utf8" }).split("\0").slice(0, -1);
    assert.deepEqual(args, ["report", "--run", runDir]);
    rmSync(join(runDir, "report.json"), { recursive: true });
    assert.equal(runCli(args, { cwd: project }).code, 0);
    assert.equal(existsSync(join(runDir, "report.json")), true);
  });

  // #73, point 3: an error after the assessment is reported with its stack, so an internal error keeps its file and line.
  it("an error after the assessment is reported with its stack trace", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("report write stalled", () => existsSync(`${gate}.reached`));
    mkdirSync(join(runDirOf(project), "report.json"));
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /could not finish writing the results:\n.*report\.json.*\n {4}at /);
    assert.match(result.stderr, /To recreate the reports: mmk report --run /);
  });

  // #73, point 2: the final write of run.json fails after the assessment. run.json and the reports claim no code, and
  // stderr says the result was not recorded and what it was.
  it("run.json cannot be written after the assessment: code 5, no file claims a code, stderr carries the result", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("report write stalled", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    // Every later write of run.json fails: its temporary path is a non-empty directory.
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /could not record the result in .*run\.json: .*run\.json\.tmp/);
    assert.match(result.stderr, /run\.json records no final result/);
    assert.match(result.stderr, /The result that should have been recorded: exit code 5, score 100%: .*run\.json\.tmp.*; assessment before the error: .*all mutants decided.* \(the assessment before the error ended with exit code 0\)/);
    assert.match(result.stderr, /could not finish writing the results:\n.*run\.json\.tmp.*\n {4}at /);
    assert.doesNotMatch(result.stderr, /unexpected internal error/);
    assert.equal(runRecord(project).outcome, null);
    assert.equal(existsSync(join(runDir, "report.json")), false);
    assert.equal(existsSync(join(runDir, "report.html")), false);
    assert.equal(runCli(["report", "--run", runDir, "--format", "json"], { cwd: project }).code, 0);
    assert.equal(JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")).outcome.exitCode, null);
  });

  // #73, point 2: the assessment says the threshold was not met (code 1); the message keeps that, not only the reason.
  it("run.json cannot be written after the assessment: the lost assessment keeps its code, score and threshold", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t), "--threshold", "50"], {
      cwd: project,
      program: sequence("tests-pass", "tests-pass"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("report write stalled", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /The result that should have been recorded: exit code 5, score 0%, threshold 50% not met: .*\(the assessment before the error ended with exit code 1\)/);
  });

  // #73, point 2: run.json already holds code 0 when the refresh of the reports and then its correction fail. The file
  // cannot be changed, so the message must not claim that it records no result.
  it("run.json holds code 0 when its correction fails: the message says run.json keeps a wrong code", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      // The second publish of report.json follows the save of code 0.
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate, MUTAMONKEY_TEST_STALL_REPORT_WRITE_NTH: "2" },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the second report write held", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    assert.equal(runRecord(project).outcome?.exitCode, 0);
    rmSync(join(runDir, "report.html"));
    mkdirSync(join(runDir, "report.html"));
    writeFileSync(join(runDir, "report.html", "taken"), "");
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.equal(runRecord(project).outcome?.exitCode, 0);
    assert.doesNotMatch(result.stderr, /records no final result/);
    assert.match(result.stderr, /run\.json still records exit code 0 from before the error, which is wrong/);
  });

  // #73, point 2: code 5 is saved, a signal arrives during the cleanup after it, and the save that would record the
  // signal fails. run.json holds the right code, so the message must not call it wrong or the assessment lost.
  it("code 5 is saved, then the save of a later signal fails: the message says only the signal is missing", async (t) => {
    const project = loopProject(t);
    const writeGate = join(project, "run-report-write");
    const removeGate = join(project, "run-report-remove");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: {
        NODE_OPTIONS: `--import=${STALL}`,
        MUTAMONKEY_TEST_STALL_REPORT_WRITE: writeGate,
        MUTAMONKEY_TEST_STALL_REPORT_REMOVE: removeGate,
        // The first removal is before code 5 is saved, the second after it.
        MUTAMONKEY_TEST_STALL_REPORT_REMOVE_NTH: "2",
      },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the run's report write held", () => existsSync(`${writeGate}.reached`));
    const runDir = runDirOf(project);
    mkdirSync(join(runDir, "report.json"));
    writeFileSync(`${writeGate}.release`, "");
    await waitFor("the removal after code 5 held", () => existsSync(`${removeGate}.reached`));
    assert.equal(runRecord(project).outcome?.exitCode, 5);

    running.child.kill("SIGINT");
    await waitFor("the signal notice", () => /received SIGINT/.test(running.stderrSoFar()));
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${removeGate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.equal(runRecord(project).outcome?.exitCode, 5);
    assert.match(result.stderr, /run\.json records the result, but not every signal the run received: .*run\.json\.tmp/);
    assert.match(result.stderr, /could not finish writing the results:\n.*report\.json/);
    assert.doesNotMatch(result.stderr, /could not record the result|which is wrong|should have been recorded/);
  });

  // #73, point 2: run.json cannot be parsed when the diagnostic reads it. The first error must still end the run.
  it("run.json cannot be written or parsed after an error before the assessment: the first error is still reported", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "listing");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_LISTING: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the baseline listing held", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    rmSync(join(runDir, "baseline"), { recursive: true, force: true });
    writeFileSync(join(runDir, "baseline"), "");
    writeFileSync(join(runDir, "run.json"), "{");
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /run\.json could not be read either/);
    assert.match(result.stderr, /unexpected internal error\n.*baseline/);
    assert.doesNotMatch(result.stderr, /SyntaxError/);
  });

  // #73, point 2: a limited run has a score that is not binding; the lost assessment says so.
  it("run.json cannot be written after a limited run: the lost score is marked as not binding", async (t) => {
    const project = loopProject(t);
    writeFileSync(join(project, GOAL), THREE_MUTANTS);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t), "--limit", "1"], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("report write stalled", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /The result that should have been recorded: exit code 5, score \d+% \(not binding\)/);
  });

  // #73, point 2: an error before the assessment, and run.json cannot be written either. The first error still ends the run.
  it("run.json cannot be written after an error before the assessment: the first error is the one reported", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "listing");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_LISTING: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the baseline listing held", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    // The baseline attempt cannot create its directory, and run.json cannot be replaced.
    rmSync(join(runDir, "baseline"), { recursive: true, force: true });
    writeFileSync(join(runDir, "baseline"), "");
    mkdirSync(join(runDir, "run.json.tmp"));
    writeFileSync(join(runDir, "run.json.tmp", "taken"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /could not record the result in .*run\.json: .*run\.json\.tmp/);
    assert.match(result.stderr, /unexpected internal error\n.*baseline/);
    assert.equal(runRecord(project).outcome, null);
  });

  it("complete run: code 5, and run.json keeps completeness, counts and score", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("report write stalled", () => existsSync(`${gate}.reached`));
    mkdirSync(join(runDirOf(project), "report.json"));
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    const outcome = runRecord(project).outcome;
    assert.equal(outcome?.exitCode, 5);
    assert.equal(outcome?.completeness, "complete");
    assert.equal(outcome?.counts?.Killed, 1);
    assert.equal(outcome?.score?.kind, "percent");
    assert.match(outcome?.reason ?? "", /report\.json/);
    assert.match(outcome?.reason ?? "", /all mutants decided/);

    rmSync(join(runDirOf(project), "report.json"), { recursive: true });
    assert.equal(runCli(["report", "--run", runDirOf(project)], { cwd: project }).code, 0);
    assert.equal(JSON.parse(readFileSync(join(runDirOf(project), "report.json"), "utf8")).outcome.completeness, "complete");
  });

  it("an error reading the run directory while building the report: code 5, not 4", async (t) => {
    const project = loopProject(t);
    // Held before the baseline: plan.json is already written, and only the report reads it again.
    const gate = join(project, "listing");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_LISTING: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the baseline listing held", () => existsSync(`${gate}.reached`));
    rmSync(join(runDirOf(project), "plan.json"));
    mkdirSync(join(runDirOf(project), "plan.json"));
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    const outcome = runRecord(project).outcome;
    assert.equal(outcome?.exitCode, 5);
    assert.equal(outcome?.completeness, "complete");
  });

  it("the HTML report fails to write: no report.json with the code from before the error remains", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the report write held", () => existsSync(`${gate}.reached`));
    mkdirSync(join(runDirOf(project), "report.html"));
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.equal(runRecord(project).outcome?.exitCode, 5);
    assert.equal(existsSync(join(runDirOf(project), "report.json")), false);

    rmSync(join(runDirOf(project), "report.html"), { recursive: true });
    assert.equal(runCli(["report", "--run", runDirOf(project), "--format", "json,html"], { cwd: project }).code, 0);
    assert.equal(JSON.parse(readFileSync(join(runDirOf(project), "report.json"), "utf8")).outcome.exitCode, 5);
  });

  // #73, case 1: `report` on the same run directory reads run.json while `run` writes its reports, and writes report.json
  // only after `run` failed and ended with code 5. Both CLIs are held at their first report.json write.
  it("a parallel report that writes after the failed run does not claim the code from before the error", async (t) => {
    const project = loopProject(t);
    const runGate = join(project, "run-report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: runGate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the run's report write held", () => existsSync(`${runGate}.reached`));
    const runDir = runDirOf(project);
    mkdirSync(join(runDir, "report.html"));

    const reportGate = join(project, "parallel-report-write");
    const parallel = startCli(["report", "--run", runDir, "--format", "json"], {
      cwd: project,
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: reportGate },
    });
    t.after(() => parallel.child.kill("SIGKILL"));
    await waitFor("the parallel report's write held", () => existsSync(`${reportGate}.reached`));

    writeFileSync(`${runGate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 5, result.stderr);
    writeFileSync(`${reportGate}.release`, "");
    assert.equal((await parallel.finished).code, 0);

    assert.equal(runRecord(project).outcome?.exitCode, 5);
    const parallelOutcome = JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")).outcome;
    // It read run.json before the run's final write; run.json changed meanwhile, so it rebuilt the report from code 5 (#96).
    assert.equal(parallelOutcome.exitCode, 5, "the report claims a code from before the error, although run.json ends with code 5");

    rmSync(join(runDir, "report.html"), { recursive: true });
    assert.equal(runCli(["report", "--run", runDir, "--format", "json"], { cwd: project }).code, 0);
    assert.equal(JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")).outcome.exitCode, 5);
  });

  // #96, case 1: a signal during the final save of run.json (code 0) forces another round, whose report write fails, so
  // run.json ends with code 5. A parallel `report` read run.json with code 0 in between and publishes after the run ended.
  it("a parallel report that read code 0 before a later report write failed: report.json does not keep code 0", async (t) => {
    const project = loopProject(t);
    const saveGate = join(project, "final-save");
    const runGate = join(project, "run-report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: {
        NODE_OPTIONS: `--import=${STALL}`,
        MUTAMONKEY_TEST_STALL_FINAL_SAVE: saveGate,
        MUTAMONKEY_TEST_STALL_REPORT_WRITE: runGate,
        // The first publish is before the final save; the second follows the save of code 0.
        MUTAMONKEY_TEST_STALL_REPORT_WRITE_NTH: "2",
      },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the final write held", () => existsSync(`${saveGate}.reached`));
    running.child.kill("SIGINT");
    await waitFor("the signal notice", () => /received SIGINT/.test(running.stderrSoFar()));
    writeFileSync(`${saveGate}.release`, "");
    await waitFor("the run's second report write held", () => existsSync(`${runGate}.reached`));
    const runDir = runDirOf(project);
    assert.equal(runRecord(project).outcome?.exitCode, 0);

    const reportGate = join(project, "parallel-report-write");
    const parallel = startCli(["report", "--run", runDir, "--format", "json"], {
      cwd: project,
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: reportGate },
    });
    t.after(() => parallel.child.kill("SIGKILL"));
    await waitFor("the parallel report's write held", () => existsSync(`${reportGate}.reached`));
    rmSync(join(runDir, "report.html"));
    mkdirSync(join(runDir, "report.html"));

    writeFileSync(`${runGate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 5, result.stderr);
    writeFileSync(`${reportGate}.release`, "");
    assert.equal((await parallel.finished).code, 0);

    assert.equal(runRecord(project).outcome?.exitCode, 5);
    // The parallel report publishes last, after run.json changed under it, so it rebuilt the report from code 5.
    const parallelOutcome = JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")).outcome;
    assert.equal(parallelOutcome.exitCode, 5, "report.json keeps code 0, although run.json ends with code 5");
  });

  // #96, case 2: `report` reads run.json while the run is still going (no outcome) and publishes after the run ended.
  it("a report started during the run that publishes after it: report.json has the run's code, as a fresh report builds it", async (t) => {
    const project = loopProject(t);
    const runGate = join(project, "run-report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: runGate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the run's report write held", () => existsSync(`${runGate}.reached`));
    const runDir = runDirOf(project);
    assert.equal(runRecord(project).outcome, null);

    const reportGate = join(project, "parallel-report-write");
    const parallel = startCli(["report", "--run", runDir, "--format", "json"], {
      cwd: project,
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: reportGate },
    });
    t.after(() => parallel.child.kill("SIGKILL"));
    await waitFor("the parallel report's write held", () => existsSync(`${reportGate}.reached`));

    writeFileSync(`${runGate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 0, result.stderr);
    writeFileSync(`${reportGate}.release`, "");
    assert.equal((await parallel.finished).code, 0);

    const published = readFileSync(join(runDir, "report.json"));
    assert.equal(JSON.parse(published.toString("utf8")).outcome.exitCode, 0, "report.json says the run recorded no final result");
    rmSync(join(runDir, "report.json"));
    assert.equal(runCli(["report", "--run", runDir, "--format", "json"], { cwd: project }).code, 0);
    assert.ok(readFileSync(join(runDir, "report.json")).equals(published));
  });

  // #96: after a failed report write, run saves code 5 and removes the report files again. A signal received during
  // that removal must still reach run.json.
  it("a signal while the reports are removed after code 5 is saved: run.json records it", async (t) => {
    const project = loopProject(t);
    const writeGate = join(project, "run-report-write");
    const removeGate = join(project, "run-report-remove");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: {
        NODE_OPTIONS: `--import=${STALL}`,
        MUTAMONKEY_TEST_STALL_REPORT_WRITE: writeGate,
        MUTAMONKEY_TEST_STALL_REPORT_REMOVE: removeGate,
        // The first removal is before code 5 is saved, the second after it.
        MUTAMONKEY_TEST_STALL_REPORT_REMOVE_NTH: "2",
      },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the run's report write held", () => existsSync(`${writeGate}.reached`));
    mkdirSync(join(runDirOf(project), "report.json"));
    writeFileSync(`${writeGate}.release`, "");
    await waitFor("the removal after code 5 held", () => existsSync(`${removeGate}.reached`));
    assert.equal(runRecord(project).outcome?.exitCode, 5);

    running.child.kill("SIGINT");
    await waitFor("the signal notice", () => /received SIGINT/.test(running.stderrSoFar()));
    writeFileSync(`${removeGate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.equal(runRecord(project).interrupt?.signal, "SIGINT", "run acknowledged SIGINT, but run.json does not record it");
  });

  // #96: an error before assessment ends the run with code 5 and no assessment. A report that a parallel `report` built
  // from the unfinished run.json must not stay next to it.
  it("an error before assessment: a report published meanwhile by a parallel report does not stay", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "listing");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_LISTING: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the baseline listing held", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    assert.equal(runCli(["report", "--run", runDir, "--format", "json"], { cwd: project }).code, 0);
    assert.equal(existsSync(join(runDir, "report.json")), true);
    // The baseline attempt cannot create its directory.
    rmSync(join(runDir, "baseline"), { recursive: true, force: true });
    writeFileSync(join(runDir, "baseline"), "");
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 5, result.stderr);
    assert.equal(runRecord(project).outcome?.exitCode, 5);
    assert.equal(existsSync(join(runDir, "report.json")), false, "report.json from the unfinished run.json stays next to code 5");
  });

  // #96: a parallel report published from the unfinished run.json, then fails to rebuild from the final one.
  it("a parallel report whose rebuild fails after it published: its report from the unfinished run.json does not stay", async (t) => {
    const project = loopProject(t);
    const listingGate = join(project, "listing");
    const running = startFakeRun(t, ["--sdk", stubSdk(t), "--report", "terminal"], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_LISTING: listingGate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the baseline listing held", () => existsSync(`${listingGate}.reached`));
    const runDir = runDirOf(project);

    const reportGate = join(project, "parallel-report-write");
    const parallel = startCli(["report", "--run", runDir, "--format", "json"], {
      cwd: project,
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: reportGate },
    });
    t.after(() => parallel.child.kill("SIGKILL"));
    await waitFor("the parallel report's write held", () => existsSync(`${reportGate}.reached`));

    writeFileSync(`${listingGate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 0, result.stderr);
    // The rebuild from the final run.json cannot read the plan.
    writeFileSync(join(runDir, "plan.json"), "{");
    writeFileSync(`${reportGate}.release`, "");
    const reported = await parallel.finished;
    assert.equal(reported.code, 4, reported.stderr);

    assert.equal(existsSync(join(runDir, "report.json")), false, "report.json from the unfinished run.json stays next to code 0");
  });

  // #96: `run --report json` writes no report.html, but one published from the unfinished run.json must not stay stale.
  it("run with json only: a report.html published by a parallel report before the final save is rebuilt", async (t) => {
    const project = loopProject(t);
    const gate = join(project, "final-save");
    const running = startFakeRun(t, ["--sdk", stubSdk(t), "--report", "json"], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_FINAL_SAVE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the final write held", () => existsSync(`${gate}.reached`));
    const runDir = runDirOf(project);
    assert.equal(runRecord(project).outcome, null);
    assert.equal(runCli(["report", "--run", runDir, "--format", "html"], { cwd: project }).code, 0);

    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 0, result.stderr);

    const published = readFileSync(join(runDir, "report.html"));
    rmSync(join(runDir, "report.html"));
    assert.equal(runCli(["report", "--run", runDir, "--format", "html"], { cwd: project }).code, 0);
    assert.ok(readFileSync(join(runDir, "report.html")).equals(published), "report.html is built from the unfinished run.json");
  });

  // #96: a parallel report read the unfinished run.json, published report.json after the run ended, and then failed to
  // write report.html. It ends with the same error, and report.json from the unfinished run.json does not stay.
  it("a parallel report whose html write fails after the run ended: report.json does not keep the unfinished run", async (t) => {
    const project = loopProject(t);
    const runGate = join(project, "run-report-write");
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail"),
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: runGate },
    });
    t.after(() => running.child.kill("SIGKILL"));
    await waitFor("the run's report write held", () => existsSync(`${runGate}.reached`));
    const runDir = runDirOf(project);
    assert.equal(runRecord(project).outcome, null);

    const reportGate = join(project, "parallel-report-write");
    const parallel = startCli(["report", "--run", runDir, "--format", "json,html"], {
      cwd: project,
      env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_REPORT_WRITE: reportGate },
    });
    t.after(() => parallel.child.kill("SIGKILL"));
    await waitFor("the parallel report's write held", () => existsSync(`${reportGate}.reached`));

    writeFileSync(`${runGate}.release`, "");
    const result = await running.finished;
    assert.equal(result.code, 0, result.stderr);
    rmSync(join(runDir, "report.html"));
    mkdirSync(join(runDir, "report.html"));
    writeFileSync(`${reportGate}.release`, "");
    const reported = await parallel.finished;

    assert.equal(reported.code, 5, reported.stderr);
    assert.match(reported.stderr, /unexpected internal error[\s\S]*report\.html/);
    const path = join(runDir, "report.json");
    if (existsSync(path)) assert.equal(JSON.parse(readFileSync(path, "utf8")).outcome?.exitCode, 0, "report.json is built from the unfinished run.json");
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} during baseline: code 5, and run.json keeps the interruption and Pending mutants`, async (t) => {
      const project = loopProject(t);
      const running = startFakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program: sequence("tests-held"), synthetic: HELD });
      t.after(() => running.child.kill("SIGKILL"));
      await waitFor("1 × tests.stdout.log", () => countFiles(project, "tests.stdout.log") >= 1);
      mkdirSync(join(runDirOf(project), "report.json"));
      running.child.kill(signal);
      const result = await running.finished;

      assert.equal(result.code, 5, result.stderr);
      const record = runRecord(project);
      assert.equal(record.outcome?.exitCode, 5);
      assert.equal(record.outcome?.interrupted, true);
      assert.equal(record.outcome?.counts?.Pending, selectedMutants(project).length);
      assert.match(record.outcome?.reason ?? "", new RegExp(`interrupted by signal ${signal}`));
      assert.equal(record.interrupt?.signal, signal);
      assert.equal(record.interrupt?.during, "baseline");
    });
  }
});
