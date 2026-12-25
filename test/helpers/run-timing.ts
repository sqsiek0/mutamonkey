import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Breakdown of run time into phases, computed only from the evidence in the run directory. Used by the slow test of
// the validation project (one diagnostic series) and by the measurement in scripts/measure-validation.ts.

type ProcessJson = { readonly startedAtUnixMs: number; readonly durationMs: number };
type AttemptJson = { readonly purpose: { readonly role: AttemptTiming["role"] }; readonly startedAt: string };
type CompileJson = { readonly kind: string; readonly process?: ProcessJson };
type SimulatorJson = { readonly readyAfterMs: number; readonly stop: ProcessJson };
type TestsJson = { readonly kind: string; readonly process?: ProcessJson; readonly simulator?: SimulatorJson | null };

export type AttemptTiming = {
  // Attempt path relative to the run directory, e.g. baseline/attempts/0001.
  readonly dir: string;
  readonly role: "baseline" | "control-baseline" | "mutant";
  readonly startedAtUnixMs: number;
  // Phases in milliseconds; null when the attempt did not reach the phase (CompileError and a busy port have no simulator
  // session). Each phase lasts as long as the process one of the three time limits applies to:
  //   compileMs  monkeyc from start to end (--timeout-build)
  //   startMs    simulator from start to listening on the port (--timeout-start)
  //   testsMs    monkeydo from start to end (--timeout-test)
  //   stopMs     from the test client end to the simulator session close
  readonly compileMs: number | null;
  readonly startMs: number | null;
  readonly testsMs: number | null;
  readonly stopMs: number | null;
};

export const TIMING_PHASES = ["compileMs", "startMs", "testsMs", "stopMs"] as const;
export type TimingPhase = (typeof TIMING_PHASES)[number];

export const PHASE_LABELS: Readonly<Record<TimingPhase, string>> = {
  compileMs: "build (monkeyc)",
  startMs: "simulator start",
  testsMs: "tests (monkeydo)",
  stopMs: "simulator stop",
};

export type PhaseTiming = {
  // Number of attempts that reached the phase.
  readonly attempts: number;
  readonly totalMs: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly maxMs: number;
};

export type RunTiming = {
  // CLI process time from start to end, i.e. to a finished report.
  readonly wallMs: number;
  // In execution order.
  readonly attempts: readonly AttemptTiming[];
  readonly phases: Readonly<Record<TimingPhase, PhaseTiming>>;
  // Run time outside attempt phases: CLI start, project read, input image, plan, writing evidence and reports.
  readonly otherMs: number;
};

// All attempts of a run: baseline, control baselines and mutant attempts, in execution order.
// Throws for an attempt of unknown shape: measuring its time would be guesswork.
export function attemptTimings(runDir: string): readonly AttemptTiming[] {
  const dirs = [
    ...attemptDirs(join(runDir, "baseline", "attempts")),
    ...attemptDirs(join(runDir, "control-baseline", "attempts")),
    ...readdirSafe(join(runDir, "mutants")).flatMap((mutant) => attemptDirs(join(runDir, "mutants", mutant, "attempts"))),
  ];
  return dirs
    .map((dir) => {
      const attempt = readJson<AttemptJson>(join(dir, "attempt.json"));
      const compile = readJson<CompileJson>(join(dir, "compile.json"));
      const tests = existsSync(join(dir, "tests.json")) ? readJson<TestsJson>(join(dir, "tests.json")) : null;
      return {
        dir: dir.slice(runDir.length + 1),
        role: attempt.purpose.role,
        startedAtUnixMs: Date.parse(attempt.startedAt),
        compileMs: compile.kind === "ran" ? processOf(compile.process, dir, "compile").durationMs : null,
        ...sessionTimings(tests, dir),
      };
    })
    .toSorted((a, b) => a.startedAtUnixMs - b.startedAtUnixMs);
}

function attemptDirs(parent: string): readonly string[] {
  return readdirSafe(parent).map((name) => join(parent, name));
}

// Simulator session phases: only an attempt whose tests ran has their evidence.
function sessionTimings(tests: TestsJson | null, dir: string): Pick<AttemptTiming, "startMs" | "testsMs" | "stopMs"> {
  if (tests === null || tests.kind !== "ran") return { startMs: null, testsMs: null, stopMs: null };
  const client = processOf(tests.process, dir, "test client");
  if (tests.simulator === undefined || tests.simulator === null) throw new Error(`${dir}: tests.json has no simulator session`);
  const { readyAfterMs, stop } = tests.simulator;
  return {
    startMs: readyAfterMs,
    testsMs: client.durationMs,
    stopMs: stop.startedAtUnixMs + stop.durationMs - (client.startedAtUnixMs + client.durationMs),
  };
}

function processOf(process: ProcessJson | undefined, dir: string, phase: string): ProcessJson {
  if (process === undefined) throw new Error(`${dir}: missing ${phase} process time`);
  return process;
}

function readdirSafe(dir: string): readonly string[] {
  return existsSync(dir) ? readdirSync(dir).toSorted() : [];
}

// CLI process time broken into attempt phases. The time outside phases is the remainder: it is not guessed from files.
export function timingOf(runDir: string, wallMs: number): RunTiming {
  const attempts = attemptTimings(runDir);
  const phases = Object.fromEntries(TIMING_PHASES.map((phase) => [phase, phaseTiming(attempts, phase)])) as Record<
    TimingPhase,
    PhaseTiming
  >;
  return { wallMs, attempts, phases, otherMs: wallMs - TIMING_PHASES.reduce((sum, phase) => sum + phases[phase].totalMs, 0) };
}

function phaseTiming(attempts: readonly AttemptTiming[], phase: TimingPhase): PhaseTiming {
  const values = attempts.map((attempt) => attempt[phase]).filter((value): value is number => value !== null);
  if (values.length === 0) return { attempts: 0, totalMs: 0, minMs: 0, meanMs: 0, maxMs: 0 };
  const totalMs = values.reduce((sum, value) => sum + value, 0);
  return { attempts: values.length, totalMs, minMs: Math.min(...values), meanMs: totalMs / values.length, maxMs: Math.max(...values) };
}

// Time table of one run: diagnostics of the validation project's slow test and a row of the measurement.
export function renderTiming(label: string, timing: RunTiming): string {
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
  const share = (ms: number): string => `${((ms / timing.wallMs) * 100).toFixed(1)}%`;
  const row = (name: string, totalMs: number, meanMs: string | null, maxMs: string | null): string =>
    `  ${name.padEnd(26)}${seconds(totalMs).padStart(10)}  ${share(totalMs).padStart(6)}  ${(meanMs ?? "—").padStart(10)}  ${maxMs ?? "—"}`;
  const first = timing.attempts[0];
  return [
    `${label}: ${seconds(timing.wallMs)}, attempts ${timing.attempts.length}, ${seconds(timing.wallMs / Math.max(timing.attempts.length, 1))} per attempt on average`,
    `  ${"Phase".padEnd(26)}${"Total".padStart(10)}  ${"Share".padStart(6)}  ${"Mean".padStart(10)}  Max`,
    ...TIMING_PHASES.map((phase) => {
      const { totalMs, meanMs, maxMs } = timing.phases[phase];
      return row(PHASE_LABELS[phase], totalMs, maxMs > 0 ? seconds(meanMs) : null, maxMs > 0 ? seconds(maxMs) : null);
    }),
    row("outside attempts", timing.otherMs, null, null),
    ...(first === undefined
      ? []
      : [`First attempt (${first.dir}): build ${seconds(first.compileMs ?? 0)}, simulator start ${seconds(first.startMs ?? 0)}, tests ${seconds(first.testsMs ?? 0)}`]),
  ].join("\n");
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
