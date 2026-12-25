import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ToolchainError } from "../errors.ts";
import { compileArgv, listSourcesArgv, simulatorPath, testArgv } from "./commands.ts";
import { loadRecording, type Recording, type RecordingOperation } from "./recordings.ts";
import type {
  CompileRequest,
  FakeProgram,
  LogPaths,
  PortCheck,
  ProcessRun,
  SdkToolchain,
  SimulatorRequest,
  SimulatorStartResult,
  SourceListing,
  SourceListRequest,
  TestRequest,
} from "./types.ts";

const RECORDED_SIMULATOR_PORT = 1234;

type Queues = Record<"checkPort" | "compile" | "listSources" | "startSimulator" | "runTests", string[]>;

// Replays recorded SDK behaviour without running processes: bytes and end facts come from the recording, times do not
// (no delays, a deadline lasts as long as the request limit). It touches neither the network nor the disk beyond logs and PRG.
// A replay ends immediately unless the recording has `holdMs`: then it waits that long or until the AbortSignal.
export class FakeSdkToolchain implements SdkToolchain {
  readonly #sdkDir: string;
  readonly #recordingsDir: string;
  readonly #queues: Queues;

  constructor(sdkDir: string, recordingsDir: string, program: Omit<FakeProgram, "recordings">) {
    this.#sdkDir = sdkDir;
    this.#recordingsDir = recordingsDir;
    this.#queues = {
      checkPort: [...program.checkPort],
      compile: [...program.compile],
      listSources: [...program.listSources],
      startSimulator: [...program.startSimulator],
      runTests: [...program.runTests],
    };
  }

  // The port of the B4 recordings. The fake touches no network, so it does not look for a free one.
  async allocateSimulatorPort(): Promise<number> {
    return RECORDED_SIMULATOR_PORT;
  }

  async checkSimulatorPort(port: number): Promise<PortCheck> {
    if (this.#queues.checkPort.length === 0) return { port, busy: false };
    return { port, busy: this.#next("checkPort").busy === true };
  }

  async compile(request: CompileRequest): Promise<ProcessRun> {
    const recording = this.#next("compile");
    const run = await replay(recording, compileArgv(this.#sdkDir, request), request.cwd, request.logs, request.timeoutMs, request.signal);
    if (recording.producesPrg) {
      mkdirSync(dirname(request.outputPrg), { recursive: true });
      writeFileSync(request.outputPrg, `mutamonkey-fake-prg\n${recording.scenario}\n`);
    }
    return run;
  }

  // Writes no archive: the listing comes from the recording, the debug log path only appears in argv.
  async listSources(request: SourceListRequest): Promise<SourceListing> {
    const argv = listSourcesArgv(this.#sdkDir, request);
    if (this.#queues.listSources.length === 0) {
      return { run: await replay(UNSUPPORTED_FLAGS, argv, request.cwd, request.logs, request.timeoutMs, request.signal), log: { kind: "no-archive" } };
    }
    const recording = this.#next("listSources");
    const run = await replay(recording, argv, request.cwd, request.logs, request.timeoutMs, request.signal);
    if (recording.sources === null) return { run, log: { kind: "no-archive" } };
    return { run, log: { kind: "config", text: debugConfig(request.cwd, recording.sources) } };
  }

  async runTests(request: TestRequest): Promise<ProcessRun> {
    const recording = this.#next("runTests");
    if (recording.push !== null) {
      mkdirSync(dirname(request.pushLog), { recursive: true });
      writeFileSync(request.pushLog, recording.push);
    }
    return replay(recording, testArgv(request), request.cwd, request.logs, request.timeoutMs, request.signal);
  }

  async startSimulator(request: SimulatorRequest): Promise<SimulatorStartResult> {
    const check = await this.checkSimulatorPort(request.port);
    if (check.busy) return { kind: "port-busy", check };
    const recording = this.#next("startSimulator");
    const run = await replay(recording, [simulatorPath(this.#sdkDir)], process.cwd(), request.logs, request.startTimeoutMs, request.signal);
    // A real simulator that started ends on `stop` (owner-stop) or on its own during the session;
    // `stop` then returns the recorded end. A simulator that did not listen is a failed start.
    if (!recording.listening) return { kind: "start-failed", run };
    return { kind: "started", readyAfterMs: 0, session: { stop: async () => run } };
  }

  #next(operation: keyof Queues): Recording {
    const scenario = this.#queues[operation].shift();
    if (scenario === undefined) {
      throw new ToolchainError(`fake toolchain: the program has no next recording for operation ${operation}.`);
    }
    const recording = loadRecording(this.#recordingsDir, scenario);
    const expected: RecordingOperation = operation;
    if (recording.operation !== expected) {
      throw new ToolchainError(
        `fake toolchain: recording "${scenario}" records operation ${recording.operation}, but the program queued it for ${operation}.`,
      );
    }
    return recording;
  }
}

// The empty listSources queue: a compiler that rejects the debug log flags, as SDK 9.2.0 rejects an unknown option
// (exit code 101, "Unrecognized option", no archive). The SDK prints the message and its usage on stdout; the fake keeps
// only the message.
const UNSUPPORTED_FLAGS: Recording = {
  scenario: "(empty listSources queue)",
  operation: "listSources",
  description: "A compiler without the debug log flags.",
  stdout: Buffer.from("ERROR: Unable to parse command line arguments: Unrecognized option: --debug-log-level\n"),
  stderr: Buffer.alloc(0),
  push: null,
  exitCode: 101,
  signal: null,
  termination: "process-exit",
  producesPrg: false,
  busy: null,
  holdMs: 0,
  listening: false,
  sources: null,
};

// config.txt as SDK 9.2.0 writes it, reduced to the source list: a header, one absolute path per indented line, and an
// empty line after the list.
function debugConfig(project: string, sources: readonly string[]): string {
  return ["Compiler Version = fake", "", "Project Source Files: ", ...sources.map((file) => `    ${resolve(project, file)}`), "", ""].join("\n");
}

async function replay(
  recording: Recording,
  argv: readonly [string, ...string[]],
  cwd: string,
  logs: LogPaths,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ProcessRun> {
  for (const [path, bytes] of [
    [logs.stdout, recording.stdout],
    [logs.stderr, recording.stderr],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  const startedAtUnixMs = Date.now();
  await hold(recording.holdMs, signal);
  const heldMs = Date.now() - startedAtUnixMs;
  return {
    argv,
    cwd,
    pid: -1,
    stdout: recording.stdout,
    stderr: recording.stderr,
    exitCode: recording.exitCode,
    signal: recording.signal,
    termination: recording.termination,
    leftoverKilled: false,
    pipesSevered: false,
    startedAtUnixMs,
    durationMs: recording.termination === "external-deadline" ? timeoutMs : recording.holdMs > 0 ? heldMs : 0,
  };
}

function hold(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted === true) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
