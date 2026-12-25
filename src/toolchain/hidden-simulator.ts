import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ToolchainError } from "../errors.ts";
import { startProcess } from "./process.ts";
import type { LogPaths, ProcessRun, Termination } from "./types.ts";

// A started simulator, however it was launched. `pid` is the simulator application's own PID once it is known.
export type SimulatorProcess = {
  pid(): number | undefined;
  // Resolves with the application's PID, or undefined when it did not appear within `ms` (or the launch ended).
  awaitPid(ms: number): Promise<number | undefined>;
  readonly done: Promise<ProcessRun>;
  stop(reason: Termination): void;
};

export type HiddenSimulatorSpec = {
  // Builds `open` with the hidden launch options (hiddenSimulatorArgv in commands.ts) from the session variables.
  readonly argv: (env: Readonly<Record<string, string>>) => readonly [string, ...string[]];
  readonly env: Readonly<Record<string, string>>;
  // The session's private directory; `open`'s own output goes there.
  readonly tmpDir: string;
  // Where the application writes its output (`--stdout`, `--stderr`).
  readonly logs: LogPaths;
  readonly signal: AbortSignal | undefined;
};

// The application gets this variable with a random value. It is found among the processes on the machine by it,
// so no other simulator (another session, another tool, another user) can be mistaken for it.
export const SESSION_MARKER_ENV = "MUTAMONKEY_SIMULATOR_SESSION";

const FIND_INTERVAL_MS = 100;
const KILL_GRACE_MS = 750;
// After the application is gone, `open -W` ends by itself; this long after a stop we stop `open` as well.
const LAUNCHER_GRACE_MS = 2000;
// After `open` ends, an application it launched may still be registering: we keep looking for it this long.
const LATE_APP_MS = 2000;
// How long we wait for a killed application to disappear before reporting it.
const DEATH_WAIT_MS = 3000;
const SIMULATOR_EXECUTABLE = "/ConnectIQ.app/Contents/MacOS/simulator";

type Identity = { readonly pid: number; readonly started: string };
// `gone` only on a positive answer from `ps`; `unknown` when `ps` failed, so a stop still signals the known PID.
type Liveness = "alive" | "gone" | "unknown";

// Launch Services starts the application, so it is not our child: its parent is launchd and it is in no process group
// of ours. We find it by the session marker, signal it by PID (checked against its start time, so a reused PID is not
// signalled), and follow `open -W`, which ends when the application ends. `open -W` exits 0 however the application
// ended, and a non-child's exit status cannot be read, so for a launched application `exitCode` and `signal` are null
// (unknown). Classification uses only `termination`. `done` resolves only once the application is gone.
export async function startHiddenSimulator(spec: HiddenSimulatorSpec): Promise<SimulatorProcess> {
  await createLogs(spec.logs);
  const marker = `${SESSION_MARKER_ENV}=${randomUUID()}`;
  const launcherLogs = { stdout: join(spec.tmpDir, "launcher.stdout.log"), stderr: join(spec.tmpDir, "launcher.stderr.log") };
  const launcher = startProcess({
    argv: spec.argv({ ...spec.env, [SESSION_MARKER_ENV]: marker.slice(SESSION_MARKER_ENV.length + 1) }),
    cwd: null,
    env: process.env,
    logs: launcherLogs,
    timeoutMs: null,
    signal: undefined,
  });

  let app: Identity | undefined;
  const find = (): number | undefined => {
    app ??= findSessionApp(marker);
    return app?.pid;
  };
  let launcherEnded = false;
  const finder = setInterval(() => {
    if (find() !== undefined) clearInterval(finder);
  }, FIND_INTERVAL_MS);

  let termination: Termination | null = null;
  let stopRequested = false;
  const timers: NodeJS.Timeout[] = [];
  const signalApp = (signal: NodeJS.Signals): void => {
    find();
    if (app !== undefined && liveness(app) !== "gone") signalPid(app.pid, signal);
  };
  const stop = (reason: Termination): void => {
    if (stopRequested) return;
    stopRequested = true;
    if (launcherEnded) return;
    // `open -W` normally returns once the application is gone; if it does not, it is stopped too.
    timers.push(setTimeout(() => launcher.stop(reason), KILL_GRACE_MS + LAUNCHER_GRACE_MS));
    find();
    // An application that already ended on its own keeps its end (process-exit).
    if (app !== undefined && liveness(app) === "gone") return;
    termination = reason;
    signalApp("SIGTERM");
    // The PID may become known only now (the stop came during the launch), so escalation looks for it again.
    timers.push(setTimeout(() => signalApp("SIGKILL"), KILL_GRACE_MS));
  };
  const onAbort = (): void => stop("aborted");
  spec.signal?.addEventListener("abort", onAbort, { once: true });
  if (spec.signal?.aborted === true) onAbort();

  const done = launcher.done
    .then(async (run): Promise<ProcessRun> => {
      launcherEnded = true;
      // `open` was stopped during the launch, or ended while the application lives: the application is ours, it must
      // not outlive the session. One still registering with Launch Services appears within LATE_APP_MS.
      const lateDeadline = Date.now() + (stopRequested ? LATE_APP_MS : 0);
      while (find() === undefined && Date.now() < lateDeadline) await sleep(FIND_INTERVAL_MS);
      const orphaned = app !== undefined && liveness(app) !== "gone";
      if (app !== undefined && orphaned) await kill(app);
      if (app === undefined) return launchFailure(run, spec.logs, termination);
      const [stdout, stderr] = await Promise.all([readLog(spec.logs.stdout), readLog(spec.logs.stderr)]);
      return {
        ...run,
        pid: app.pid,
        stdout,
        stderr,
        exitCode: null,
        signal: null,
        termination: termination ?? "process-exit",
        leftoverKilled: run.leftoverKilled || orphaned,
      };
    })
    .finally(() => {
      clearInterval(finder);
      for (const timer of timers) clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
    });

  const awaitPid = async (ms: number): Promise<number | undefined> => {
    const deadline = Date.now() + ms;
    while (find() === undefined && !launcherEnded && Date.now() < deadline) await sleep(FIND_INTERVAL_MS);
    return app?.pid;
  };
  return { pid: find, awaitPid, done, stop };
}

// No application was seen: its diagnostics (e.g. "Unable to find application") are `open`'s and go to the simulator's
// stderr log, which the evidence points to. `open` that failed has its own exit status; `open -W` that exited 0
// launched an application that ended before it was seen, whose status is unknown.
async function launchFailure(run: ProcessRun, logs: LogPaths, termination: Termination | null): Promise<ProcessRun> {
  if (run.stderr.length > 0) await appendFile(logs.stderr, run.stderr).catch(() => undefined);
  const [stdout, stderr] = await Promise.all([readLog(logs.stdout), readLog(logs.stderr)]);
  const launched = run.termination === "process-exit" && run.exitCode === 0;
  return {
    ...run,
    stdout,
    stderr,
    ...(launched ? { exitCode: null, signal: null } : {}),
    termination: termination ?? run.termination,
  };
}

// SIGKILL and wait until `ps` confirms the application is gone (or the wait runs out).
async function kill(app: Identity): Promise<void> {
  const deadline = Date.now() + DEATH_WAIT_MS;
  do {
    signalPid(app.pid, "SIGKILL");
    await sleep(FIND_INTERVAL_MS);
  } while (liveness(app) !== "gone" && Date.now() < deadline);
}

// The log files exist from the start, as for a directly started process: the evidence refers to them even when
// the application writes nothing or never starts.
async function createLogs(logs: LogPaths): Promise<void> {
  try {
    for (const path of [logs.stdout, logs.stderr]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "");
    }
  } catch (error) {
    throw new ToolchainError(`could not open process logs: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const readLog = (path: string): Promise<Buffer> => readFile(path).catch(() => Buffer.alloc(0));

const ps = (args: readonly string[]): string | null => {
  try {
    return execFileSync("ps", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

// The simulator whose environment holds the session marker, or undefined.
function findSessionApp(marker: string): Identity | undefined {
  const rows = ps(["-A", "-o", "pid=,comm="]);
  if (rows === null) return undefined;
  for (const line of rows.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match === null || !(match[2] ?? "").endsWith(SIMULATOR_EXECUTABLE)) continue;
    const pid = Number(match[1]);
    const command = ps(["-E", "-ww", "-o", "command=", "-p", String(pid)]);
    const started = ps(["-o", "lstart=", "-p", String(pid)])?.trim();
    // The marker value is a random UUID, so a match is this session's application.
    if (command !== null && started !== undefined && started !== "" && command.includes(marker)) return { pid, started };
  }
  return undefined;
}

// Whether the application is still the process with this PID: same PID and the same start time.
function liveness(app: Identity): Liveness {
  let output: string;
  try {
    output = execFileSync("ps", ["-o", "lstart=", "-p", String(app.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // `ps -p` exits 1 when no such process exists; anything else is a failure to look.
    return (error as { status?: number }).status === 1 ? "gone" : "unknown";
  }
  return output.trim() === app.started ? "alive" : "gone";
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}
