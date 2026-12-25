import type { Optimization, TypeCheckLevel } from "../invocation.ts";

// Contract of the SDK toolchain boundary. The only module the executor (#40) and the classification tests (#37)
// depend on. Implementations: RealSdkToolchain and FakeSdkToolchain.

// Every simulator session listens on its own port, which the toolchain allocates (`allocateSimulatorPort`). The SDK
// default is 1234, and the SDK test client searches 1234-1238 for a simulator, so a session on the default port would
// collide with any simulator someone else runs on this machine (SDK 9.2.0).

// Environment variable selecting the fake toolchain: path to a FakeProgram file.
// It is not a flag or config field and does not appear in help.
export const FAKE_TOOLCHAIN_ENV = "MUTAMONKEY_FAKE_TOOLCHAIN";

// Why a process ended. The vocabulary comes from B4 (`external-deadline`).
//   process-exit       the process ended on its own (with a code or a signal we did not send)
//   external-deadline  the time limit passed, the boundary killed the process tree
//   aborted            the caller aborted the operation via AbortSignal, the boundary killed the tree
//   owner-stop         the caller ended the simulator session with `stop()`
export type Termination = "process-exit" | "external-deadline" | "aborted" | "owner-stop";

// Files the boundary writes the raw process bytes to. The parent directory is
// created. Writing happens live, so a partial log survives killing the process.
export type LogPaths = {
  readonly stdout: string;
  readonly stderr: string;
};

// Result of one process call. `stdout` and `stderr` are the process bytes without
// decoding or normalization, identical to the files in `LogPaths`.
export type ProcessRun = {
  readonly argv: readonly string[];
  readonly cwd: string;
  // -1 for runs replayed by the fake toolchain.
  readonly pid: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  // null when the process died from a signal.
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly termination: Termination;
  // After the leader ended, processes remained in its group and the boundary killed them.
  // This is evidence of orphaned descendants, not an error.
  readonly leftoverKilled: boolean;
  // After stop and escalation, someone the boundary cannot see (e.g. a daemon double-forked
  // before the snapshot) held the pipes longer than the limit for closing them. The boundary
  // severed the pipes and ended the run: that process may have survived, and `stdout` and
  // `stderr` end at the moment of severing. The code and signal still come from the leader.
  readonly pipesSevered: boolean;
  readonly startedAtUnixMs: number;
  readonly durationMs: number;
};

export type PortCheck = {
  readonly port: number;
  // true when someone accepts connections on the port or the state cannot be determined.
  readonly busy: boolean;
};

export type CompileRequest = {
  readonly cwd: string;
  readonly jungle: string;
  readonly device: string;
  readonly outputPrg: string;
  readonly signingKey: string | null;
  readonly typeCheckLevel: TypeCheckLevel | null;
  readonly optimization: Optimization | null;
  readonly timeoutMs: number;
  readonly logs: LogPaths;
  readonly signal?: AbortSignal;
};

// A compile of the user's project that also writes the compiler debug log (`--debug-log-level 1 --debug-log-output`),
// whose config.txt names the source files the compiler accepted for the device and flags. The run compares that list
// with the plan before the baseline (src/run/source-check.ts).
export type SourceListRequest = CompileRequest & {
  // Path of the debug log archive the compiler writes. The caller removes it.
  readonly debugLog: string;
};

// What the debug log archive gave. SDK 9.2.0 writes it on success and on a compile error alike; a compiler without
// the flags rejects them (exit code 101, "Unrecognized option") and writes no archive.
//   config      config.txt from the archive, as text
//   no-archive  the compiler left no archive
//   no-config   the archive exists, but has no config.txt or cannot be read (`detail` says why)
export type DebugLog =
  | { readonly kind: "config"; readonly text: string }
  | { readonly kind: "no-archive" }
  | { readonly kind: "no-config"; readonly detail: string };

export type SourceListing = {
  readonly run: ProcessRun;
  readonly log: DebugLog;
};

export type SimulatorRequest = {
  // From `allocateSimulatorPort`. The simulator listens on it (`SHELL_SERVER_PORT`).
  readonly port: number;
  readonly startTimeoutMs: number;
  // A private directory isolates simulator state between attempts and from other simulators on the machine:
  // it is the session's TMPDIR (device file system, B4) and home (single-instance lock, simulator.ini).
  // null only in tests of the boundary: the simulator then shares the user's home.
  readonly tmpDir: string | null;
  readonly logs: LogPaths;
  readonly signal?: AbortSignal;
};

export type TestRequest = {
  readonly cwd: string;
  // The simulator session port the test client talks to.
  readonly port: number;
  // An existing directory with a short path (#76) where the toolchain puts the test client launcher; the caller removes it.
  readonly clientDir: string;
  readonly prg: string;
  readonly device: string;
  readonly testName: string | null;
  readonly timeoutMs: number;
  readonly logs: LogPaths;
  // Where the test client launcher appends each `shell ... push` call and its output (testClientFiles).
  readonly pushLog: string;
  readonly signal?: AbortSignal;
};

export type SimulatorSession = {
  // Stops the simulator with its whole tree; the result has termination `owner-stop`. A simulator that ended
  // on its own before `stop()` returns its own end (`process-exit`, code and signal).
  stop(): Promise<ProcessRun>;
};

// `port-busy`: the simulator was not started.
// `start-failed`: the simulator did not start listening; `run.termination` says whether
//   it ended on its own (`process-exit`), the limit passed (`external-deadline`),
//   or the operation was aborted (`aborted`).
export type SimulatorStartResult =
  | { readonly kind: "port-busy"; readonly check: PortCheck }
  | { readonly kind: "started"; readonly readyAfterMs: number; readonly session: SimulatorSession }
  | { readonly kind: "start-failed"; readonly run: ProcessRun };

// The single boundary for running SDK processes (monkeyc, simulator, monkeydo).
// Methods reject with ToolchainError when a process cannot start (missing file,
// no permissions) or the log cannot be written. A process exit code, signal
// and time limit are never errors: they come back in ProcessRun.
export interface SdkToolchain {
  // A port for the next simulator session, free at the moment of the call.
  allocateSimulatorPort(): Promise<number>;
  checkSimulatorPort(port: number): Promise<PortCheck>;
  compile(request: CompileRequest): Promise<ProcessRun>;
  // A compile with the debug log, and the log's config.txt.
  listSources(request: SourceListRequest): Promise<SourceListing>;
  // Checks the port before starting the simulator.
  startSimulator(request: SimulatorRequest): Promise<SimulatorStartResult>;
  runTests(request: TestRequest): Promise<ProcessRun>;
}

// Fake toolchain program: recording queues per operation. Each method call
// consumes the next entry of its operation's queue.
//   checkPort      `port-busy` and `port-free` recordings; an empty queue means a free port
//   startSimulator `simulator-start` recordings; the port check comes from `checkPort`
//   listSources    `listSources` recordings; an empty queue replays a compiler without the debug log flags
//                  (exit code 101, no archive), so a program written before the source check keeps its queues
export type FakeProgram = {
  // Recordings directory relative to the program file.
  readonly recordings: string;
  readonly checkPort: readonly string[];
  readonly compile: readonly string[];
  readonly listSources: readonly string[];
  readonly startSimulator: readonly string[];
  readonly runTests: readonly string[];
};
