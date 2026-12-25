import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { arch, cpus, loadavg, release, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { EXAMPLES, REPO_ROOT, binPath } from "../test/helpers/cli.ts";
import { installedSdk } from "../test/helpers/real-sdk.ts";
import { PHASE_LABELS, TIMING_PHASES, timingOf, type AttemptTiming, type RunTiming } from "../test/helpers/run-timing.ts";
import { developerKey, isSimulatorOrClient, leftovers, portListening, processes } from "../test/helpers/sdk-processes.ts";

// Measurement of a full run of the validation project on the real SDK: `npm run measure:validation`.
// Each repetition is a separate `mutamonkey run` process on a fresh copy of the project. Run time is the CLI process time
// from start to end, i.e. to a finished report, broken into attempt phases from the evidence in the run directory
// (test/helpers/run-timing.ts). The result is a check of the C1 goal of at most 10 minutes and the observed phase maxima,
// the basis of the default timeouts (docs/validation.md).

const DEVICE = "venu441mm";
// The C1 goal: a full run on the pinned small set takes at most 10 minutes locally.
const BUDGET_MS = 600_000;

type Options = { readonly repeats: number; readonly project: string; readonly sdk: string | null; readonly out: string | null };

class UsageError extends Error {}

const USAGE = "Usage: npm run measure:validation -- [--repeats N] [--project <dir>] [--sdk <dir>] [--out <dir>]";

function parseOptions(argv: readonly string[]): Options {
  let repeats = 3;
  let project = join(EXAMPLES, "validation");
  let sdk: string | null = null;
  let out: string | null = null;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || !["--repeats", "--project", "--sdk", "--out"].includes(flag)) {
      throw new UsageError(`unknown flag: ${flag ?? "(empty)"}.\n${USAGE}`);
    }
    if (value === undefined || value.startsWith("--")) throw new UsageError(`flag ${flag} requires a value.\n${USAGE}`);
    switch (flag) {
      case "--repeats":
        repeats = Number(value);
        break;
      case "--project":
        project = resolve(value);
        break;
      case "--sdk":
        sdk = resolve(value);
        break;
      case "--out":
        out = resolve(value);
        break;
      default:
        throw new UsageError(`unknown flag: ${flag}.\n${USAGE}`);
    }
  }
  if (!Number.isInteger(repeats) || repeats < 1) throw new UsageError(`--repeats requires an integer of at least 1.\n${USAGE}`);
  return { repeats, project, sdk, out };
}

type Repetition = {
  readonly index: number;
  readonly timing: RunTiming;
  // Average number of processes (queued and running) over the last minute.
  readonly loadBefore: number;
  readonly loadAfter: number;
};

type Measurement = {
  readonly repetitions: readonly Repetition[];
  readonly conditions: { readonly sdkVersion: string; readonly toolVersion: string };
};

type CliResult = { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly wallMs: number };

// `mutamonkey run` as a process, the way a user runs it: time from start to end.
function runCliMeasured(args: readonly string[], cwd: string): Promise<CliResult> {
  const child = spawn(process.execPath, [binPath("mutamonkey"), ...args], { cwd });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr, wallMs: Math.round(performance.now() - startedAt) }));
  });
}

type RunRecordJson = {
  readonly tool: { readonly version: string };
  readonly sdkVersion: string;
  readonly outcome: { readonly completeness: string; readonly reason: string } | null;
};

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const precise = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;

function singleRunDir(out: string): string {
  const runs = readdirSync(out);
  if (runs.length !== 1) throw new Error(`expected one run directory in ${out}, found ${runs.length}`);
  return join(out, runs[0] as string);
}

async function measure(options: Options, sdk: string, before: ReturnType<typeof processes>): Promise<Measurement> {
  // Without --out the project copies with run directories are temporary and disappear after the measurement.
  const root = options.out ?? mkdtempSync(join(tmpdir(), "mutamonkey-measure-"));
  const repetitions: Repetition[] = [];
  let conditions: Measurement["conditions"] | null = null;
  try {
    mkdirSync(join(root, "key"), { recursive: true });
    const key = developerKey(join(root, "key"));
    for (let index = 1; index <= options.repeats; index++) {
      const project = join(root, `repetition-${index}`);
      const out = join(root, `runs-${index}`);
      cpSync(options.project, project, { recursive: true });
      const loadBefore = loadavg()[0] ?? 0;
      const result = await runCliMeasured(["run", "--sdk", sdk, "--key", key, "--out", out], project);
      const loadAfter = loadavg()[0] ?? 0;
      const runDir = singleRunDir(out);
      const record = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunRecordJson;
      // The time is meaningful only for a regular run: exit code 0, a complete assessment and no leftover processes.
      if (result.code !== 0) {
        throw new Error(`repetition ${index}: \`mutamonkey run\` exited with code ${result.code}.\n${result.stderr}${result.stdout.slice(-2000)}`);
      }
      if (record.outcome?.completeness !== "complete") {
        throw new Error(`repetition ${index}: the assessment is not complete (${record.outcome?.reason ?? "no assessment"})`);
      }
      const left = leftovers(sdk, before);
      if (left.length > 0) throw new Error(`SDK processes remained after repetition ${index}:\n${left.join("\n")}`);
      conditions ??= { sdkVersion: record.sdkVersion, toolVersion: record.tool.version };
      repetitions.push({ index, timing: timingOf(runDir, result.wallMs), loadBefore, loadAfter });
    }
  } finally {
    if (options.out === null) rmSync(root, { recursive: true, force: true });
  }
  if (conditions === null) throw new Error("no repetitions");
  return { repetitions, conditions };
}

type Phase = (typeof TIMING_PHASES)[number];

// Total phase time in a repetition and the longest single attempt.
const phaseCell = ({ timing }: Repetition, phase: Phase): string =>
  `${seconds(timing.phases[phase].totalMs)} (max ${precise(timing.phases[phase].maxMs)})`;

const meanShare = (repetitions: readonly Repetition[], part: (timing: RunTiming) => number): string => {
  const shares = repetitions.map(({ timing }) => (part(timing) / timing.wallMs) * 100);
  return `${(shares.reduce((sum, share) => sum + share, 0) / shares.length).toFixed(1)}%`;
};

const median = (values: readonly number[]): number => {
  const sorted = [...values].toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

// A phase across all attempts: typical value (median), mean, maximum and number of attempts longer than three medians.
// The latter are attempts stretched by machine load; they raise the mean and maximum, but not the median.
function phaseSummary(attempts: readonly AttemptTiming[], phase: Phase): string {
  const values = attempts.map((attempt) => attempt[phase]).filter((value): value is number => value !== null);
  if (values.length === 0) return `  ${PHASE_LABELS[phase].padEnd(26)} no attempts`;
  const typical = median(values);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const slow = values.filter((value) => value > 3 * typical).length;
  return (
    `  ${PHASE_LABELS[phase].padEnd(26)} median ${precise(typical).padStart(8)}, mean ${precise(mean).padStart(8)}, ` +
    `max ${precise(Math.max(...values)).padStart(8)}, longer than 3× median: ${slow} of ${values.length}`
  );
}

function renderReport(project: string, { repetitions, conditions }: Measurement, withinBudget: boolean): string {
  const walls = repetitions.map(({ timing }) => timing.wallMs);
  const attempts = repetitions.flatMap(({ timing }) => timing.attempts);
  const meanAttemptMs = walls.reduce((sum, wall) => sum + wall, 0) / attempts.length;
  const maxOf = (phase: Phase): number => Math.max(...attempts.map((attempt) => attempt[phase] ?? 0));
  const firstAttempt = ({ index, timing }: Repetition): string => {
    const first = timing.attempts[0];
    if (first === undefined) return `Repetition ${index} has no attempts.`;
    return `Repetition ${index}, first attempt (${first.dir}, cold start): build ${precise(first.compileMs ?? 0)}, simulator start ${precise(first.startMs ?? 0)}, tests ${precise(first.testsMs ?? 0)}.`;
  };
  return [
    `Run time measurement: ${relative(REPO_ROOT, project) || "."}`,
    `Conditions: ${process.platform} ${release()} ${arch()}, ${cpus().length} CPUs (${cpus()[0]?.model.trim() ?? "unknown"}), Node ${process.version}, ` +
      `SDK ${conditions.sdkVersion}, mutamonkey ${conditions.toolVersion}, ${new Date().toISOString()}.`,
    "",
    "Run time is the time of the `mutamonkey run` process from start to a finished report. Phases come from the evidence in",
    "run directories: build is the `monkeyc` process time, simulator start is the time from starting the simulator to",
    "listening on the port, tests is the `monkeydo` process time, simulator stop is the time from the test client end to the",
    "simulator session close. “Outside attempts” is the rest of the process time (CLI start, project read, input image,",
    "plan, writing evidence and reports). A phase cell shows the total phase time and the longest single attempt. Load is the",
    "average number of processes over the last minute, before and after the repetition.",
    "",
    `| Repetition | Run time | Attempts | ${TIMING_PHASES.map((phase) => PHASE_LABELS[phase]).join(" | ")} | Outside attempts | Load |`,
    `| ---: | ---: | ---: | ${TIMING_PHASES.map(() => "---:").join(" | ")} | ---: | ---: |`,
    ...repetitions.map(
      (repetition) =>
        `| ${repetition.index} | ${seconds(repetition.timing.wallMs)} | ${repetition.timing.attempts.length} | ` +
        `${TIMING_PHASES.map((phase) => phaseCell(repetition, phase)).join(" | ")} | ${seconds(repetition.timing.otherMs)} | ` +
        `${repetition.loadBefore.toFixed(1)} → ${repetition.loadAfter.toFixed(1)} |`,
    ),
    "",
    ...repetitions.map(firstAttempt),
    "",
    `A phase across all repetitions (${attempts.length} attempts). “Longer than 3× median” counts attempts in which the phase took`,
    "more than three medians of that phase: attempts stretched by machine load, which raise the mean and maximum.",
    ...TIMING_PHASES.map((phase) => phaseSummary(attempts, phase)),
    "",
    `Average share of run time: ${TIMING_PHASES.map((phase) => `${PHASE_LABELS[phase]} ${meanShare(repetitions, (timing) => timing.phases[phase].totalMs)}`).join(", ")}, ` +
      `outside attempts ${meanShare(repetitions, (timing) => timing.otherMs)}.`,
    `One attempt takes ${precise(meanAttemptMs)} on average (total run time divided by ${attempts.length} attempts).`,
    `At that attempt time about ${Math.floor(BUDGET_MS / meanAttemptMs)} attempts fit in 10 minutes.`,
    `Run time: shortest ${seconds(Math.min(...walls))}, median ${seconds(median(walls))}, longest ${seconds(Math.max(...walls))}.`,
    `C1 goal, a full run of at most 10 minutes: ${withinBudget ? "met" : "EXCEEDED"}.`,
    `Observed phase maxima over ${attempts.length} attempts: build ${precise(maxOf("compileMs"))}, simulator start ${precise(maxOf("startMs"))}, tests ${precise(maxOf("testsMs"))}.`,
    "",
  ].join("\n");
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  const sdk = options.sdk ?? installedSdk(DEVICE);
  if (sdk === null) throw new Error(`no local SDK with device ${DEVICE}; pass --sdk <dir>`);
  // The measurement should describe the tool, not the queue for the simulator.
  if (portListening(1234)) throw new Error("simulator port 1234 is used by another process");
  const before = processes();
  const foreign = before.filter(isSimulatorOrClient);
  if (foreign.length > 0) throw new Error(`a simulator or monkeydo is already running (pid ${foreign[0]?.pid}); close it before measuring`);

  const measurement = await measure(options, sdk, before);
  const withinBudget = measurement.repetitions.every(({ timing }) => timing.wallMs <= BUDGET_MS);
  process.stdout.write(renderReport(options.project, measurement, withinBudget));
  return withinBudget ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`measure-validation: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
