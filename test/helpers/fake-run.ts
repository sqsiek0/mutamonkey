import { spawn, spawnSync } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type { RunRecord } from "../../src/run/run-study.ts";
import type { RecordingOperation } from "../../src/toolchain/recordings.ts";
import type { FakeProgram, Termination } from "../../src/toolchain/types.ts";
import { TEST_CACHE_HOME, binPath, defaultOutOf, projectDir, runCli, startCli, type CliResult, type RunningCli } from "./cli.ts";

const RECORDINGS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "toolchain", "recordings");

// Recording queues of the fake toolchain. The baseline takes the first entries, mutants the following ones.
export type Program = Partial<Omit<FakeProgram, "recordings">>;

// A recording with no source in the research (e.g. a compile or simulator start deadline). It is created only in the test
// directory, next to a copy of the fixture recordings, so it does not mix with recordings whose origin toolchain-recordings checks.
export type SyntheticRecording = {
  readonly scenario: string;
  readonly operation: RecordingOperation;
  readonly termination: Termination;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout?: string;
  // runTests only: what the test client launcher writes to the push log (testClientFiles); without it no log appears.
  readonly push?: string;
  // Replay waits this many ms or until the run is interrupted: a window for a signal in a test.
  readonly holdMs?: number;
  // startSimulator only: the simulator listened (by default only with owner-stop).
  readonly listening?: boolean;
  // listSources only: the compiler's "Project Source Files", relative to the project; without it no debug log archive.
  readonly sources?: readonly string[];
};

type FakeRunOptions = { cwd: string; program: Program; synthetic?: readonly SyntheticRecording[]; env?: Record<string, string> };

function fakeEnv(t: TestContext, options: FakeRunOptions): Record<string, string> {
  const dir = projectDir(t);
  const programFile = join(dir, "program.json");
  writeFileSync(programFile, JSON.stringify({ recordings: recordingsWith(dir, options.synthetic ?? []), ...options.program }));
  return { ...options.env, MUTAMONKEY_FAKE_TOOLCHAIN: programFile };
}

// `mutamonkey run` with the fake toolchain, which replays SDK recordings instead of running processes.
export function fakeRun(t: TestContext, args: readonly string[], options: FakeRunOptions): CliResult {
  return runCli(["run", ...args], { cwd: options.cwd, env: fakeEnv(t, options) });
}

// The same, but the process runs in the background: the test signals it while a `holdMs` recording holds an attempt.
export function startFakeRun(t: TestContext, args: readonly string[], options: FakeRunOptions): RunningCli {
  return startCli(["run", ...args], { cwd: options.cwd, env: fakeEnv(t, options) });
}

// Like fakeRun, but the `gate.scenario` recording is a FIFO: the CLI stops when reading it, the test runs
// `gate.whileHeld` (e.g. seeds directories in the ongoing run), then supplies the recording and the CLI moves on.
// Deterministic: the CLI cannot go further until the test writes the recording.
export async function fakeRunGated(
  t: TestContext,
  args: readonly string[],
  options: {
    cwd: string;
    program: Program;
    synthetic: readonly SyntheticRecording[];
    gate: { readonly scenario: string; readonly whileHeld: () => void };
  },
): Promise<CliResult> {
  const dir = projectDir(t);
  const programFile = join(dir, "program.json");
  const recordings = recordingsWith(dir, options.synthetic);
  writeFileSync(programFile, JSON.stringify({ recordings, ...options.program }));
  const gatePath = join(recordings, options.gate.scenario, "recording.json");
  const recording = readFileSync(gatePath);
  rmSync(gatePath);
  const mkfifo = spawnSync("mkfifo", [gatePath]);
  if (mkfifo.status !== 0) throw new Error(`mkfifo ${gatePath}: ${mkfifo.stderr.toString()}`);

  const child = spawn(process.execPath, [binPath("mutamonkey"), "run", ...args], {
    cwd: options.cwd,
    env: { ...process.env, XDG_CACHE_HOME: TEST_CACHE_HOME, MUTAMONKEY_FAKE_TOOLCHAIN: programFile },
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));

  // Opening the FIFO for writing waits until the CLI opens it for reading. If the CLI exits earlier, we release the
  // pending open with our own reader and report an error instead of hanging.
  const opening = open(gatePath, "w");
  const first = await Promise.race([opening.then(() => "opened" as const), exited.then(() => "exited" as const)]);
  if (first === "exited") {
    const releaser = await open(gatePath, constants.O_RDONLY | constants.O_NONBLOCK);
    await (await opening).close();
    await releaser.close();
    throw new Error(`the CLI exited before the gate ${options.gate.scenario}: ${Buffer.concat(stderr).toString("utf8")}`);
  }
  const writer = await opening;
  try {
    options.gate.whileHeld();
    await writer.write(recording);
  } finally {
    await writer.close();
  }
  const code = await exited;
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}

function recordingsWith(dir: string, synthetic: readonly SyntheticRecording[]): string {
  if (synthetic.length === 0) return RECORDINGS;
  const recordings = join(dir, "recordings");
  cpSync(RECORDINGS, recordings, { recursive: true });
  for (const recording of synthetic) {
    mkdirSync(join(recordings, recording.scenario));
    writeFileSync(join(recordings, recording.scenario, "stdout.log"), recording.stdout ?? "");
    if (recording.push !== undefined) writeFileSync(join(recordings, recording.scenario, "push.log"), recording.push);
    writeFileSync(
      join(recordings, recording.scenario, "recording.json"),
      JSON.stringify({
        ...recording,
        description: `Synthetic test recording: ${recording.operation} ends with ${recording.termination}.`,
        stdout: "stdout.log",
        push: recording.push === undefined ? undefined : "push.log",
        stderr: null,
        producesPrg: false,
        busy: null,
        holdMs: recording.holdMs ?? 0,
      }),
    );
  }
  return recordings;
}

// The only run directory under `out`, by default the project's default --out.
export function runDirOf(project: string, out = defaultOutOf(project)): string {
  const runs = existsSync(out) ? readdirSync(out) : [];
  if (runs.length !== 1) throw new Error(`expected one run directory in ${out}, found ${runs.length}`);
  return join(out, runs[0] as string);
}

export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

export const runRecord = (project: string, out = defaultOutOf(project)): RunRecord => readJson<RunRecord>(join(runDirOf(project, out), "run.json"));

// Number of files with the given name in the project's ongoing run. A recursive read races with cleanup of working
// copies after an attempt (a directory vanishes while listing), so a listing error means "not there yet", not a test failure.
export function countFiles(project: string, name: string): number {
  const out = defaultOutOf(project);
  if (!existsSync(out)) return 0;
  try {
    return readdirSync(out, { recursive: true }).filter((path) => String(path).endsWith(`/${name}`)).length;
  } catch {
    return 0;
  }
}
