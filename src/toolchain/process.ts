import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { ToolchainError } from "../errors.ts";
import { escapeesOf, groupTree, killTargets, scanProcesses } from "./tree.ts";
import type { LogPaths, ProcessRun, Termination } from "./types.ts";

const KILL_GRACE_MS = 750;
// After stop and escalation we wait this long for the pipes to close. Only someone the
// boundary cannot see holds them longer (e.g. a daemon double-forked before the snapshot).
const PIPE_CLOSE_MS = 1000;
// The sweep repeats SIGKILL because the child of a fork in progress does not get the group signal.
const SWEEP_ROUNDS = 10;

export type ProcessSpec = {
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string | null;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly logs: LogPaths;
  // null: no limit, the process lives until `stop` or its own end (simulator).
  readonly timeoutMs: number | null;
  readonly signal: AbortSignal | undefined;
};

export type StartedProcess = {
  // The leader's PID; undefined when the process did not start (`done` then rejects).
  readonly pid: number | undefined;
  readonly done: Promise<ProcessRun>;
  stop(reason: Termination): void;
};

export async function runProcess(spec: ProcessSpec): Promise<ProcessRun> {
  return startProcess(spec).done;
}

export function startProcess(spec: ProcessSpec): StartedProcess {
  const [command, ...args] = spec.argv;
  const startedAtUnixMs = Date.now();
  const logFds = openLogs(spec.logs);

  // detached gives the process its own group (pgid == pid); a signal to -pgid reaches
  // descendants that have not left it. Those that called setsid are caught by
  // the PID tree snapshot taken in `stop` (tree.ts).
  const child = spawn(command, args, {
    cwd: spec.cwd ?? undefined,
    env: spec.env ?? process.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pgid = child.pid;

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let logError: Error | null = null;
  const capture = (chunks: Buffer[], fd: number) => (chunk: Buffer) => {
    chunks.push(chunk);
    try {
      writeSync(fd, chunk);
    } catch (error) {
      logError ??= asError(error);
    }
  };
  child.stdout.on("data", capture(stdoutChunks, logFds.stdout));
  child.stderr.on("data", capture(stderrChunks, logFds.stderr));

  let termination: Termination = "process-exit";
  // The leader's `exit`, not `close`, decides the end cause: a descendant in the group may hold
  // the pipes long after the leader ended on its own. `stop` in this window still sweeps
  // the group, but the end stays with the process (process-exit with its code or signal).
  let leaderExited = false;
  child.once("exit", () => {
    leaderExited = true;
  });
  let finished = false;
  let stopRequested = false;
  let escalation: NodeJS.Timeout | undefined;
  // Severing the pipes starts only once the leader is dead and escalation has fired: before
  // that, the pipes may be held by someone the escalation is still going to kill.
  let escalated = false;
  let severance: NodeJS.Timeout | undefined;
  let pipesSevered = false;
  const armSeverance = (): void => {
    if (!leaderExited || !escalated || severance !== undefined) return;
    severance = setTimeout(() => {
      for (const pipe of [child.stdout, child.stderr]) {
        if (pipe.readableEnded || pipe.destroyed) continue;
        pipesSevered = true;
        pipe.destroy();
      }
    }, PIPE_CLOSE_MS);
  };
  child.once("exit", armSeverance);
  // The whole tree of the leader's group before killing. The snapshot must come before the
  // first signal: after the parent dies, an escapee leaves no trace in the tree, and a member
  // that leaves the group only after SIGTERM does not get SIGKILL on -pgid. SIGTERM by PID
  // goes only to processes outside the group: members get it once, on -pgid, because a
  // second one would cut off their cleanup.
  const known = new Set<number>();
  const stop = (reason: Termination): void => {
    if (finished || stopRequested) return;
    stopRequested = true;
    if (!leaderExited) termination = reason;
    const rows = scanProcesses();
    const escapees = rows === null || pgid === undefined ? [] : [...escapeesOf(rows, pgid)];
    if (rows !== null && pgid !== undefined) for (const pid of groupTree(rows, pgid)) known.add(pid);
    signalGroup(pgid, "SIGTERM");
    signalPids(escapees, "SIGTERM");
    escalation = setTimeout(() => {
      killTree(pgid, known);
      escalated = true;
      armSeverance();
    }, KILL_GRACE_MS);
  };

  const deadline =
    spec.timeoutMs === null ? undefined : setTimeout(() => stop("external-deadline"), spec.timeoutMs);
  const onAbort = (): void => stop("aborted");
  spec.signal?.addEventListener("abort", onAbort, { once: true });
  if (spec.signal?.aborted === true) onAbort();

  // On a start error Node emits `error` and then `close`; we clean up once, because
  // a second closeSync would hit a descriptor number already reused by someone else.
  const cleanup = (): void => {
    finished = true;
    clearTimeout(deadline);
    clearTimeout(escalation);
    clearTimeout(severance);
    spec.signal?.removeEventListener("abort", onAbort);
    closeSync(logFds.stdout);
    closeSync(logFds.stderr);
  };

  const done = new Promise<ProcessRun>((resolve, reject) => {
    child.once("error", (error) => {
      cleanup();
      reject(new ToolchainError(`process ${command} did not start: ${error.message}`));
    });
    // `close`, not `exit`: only after the pipes close do we have all the bytes. After the
    // pipes are severed (armSeverance), `close` arrives with the leader's code and signal.
    child.once("close", (exitCode, signal) => {
      if (finished) return;
      // The leader is gone, but a descendant may have ignored SIGTERM or detached from
      // the pipes. Sweep the original group number and escapees from the snapshots.
      // The OS may reuse these numbers after their processes exit.
      const leftoverKilled = sweep(pgid, known);
      cleanup();
      if (logError !== null) {
        reject(new ToolchainError(`could not write the log of process ${command}: ${logError.message}`));
        return;
      }
      resolve({
        argv: spec.argv,
        cwd: spec.cwd ?? process.cwd(),
        pid: pgid ?? -1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        exitCode,
        signal,
        termination,
        leftoverKilled,
        pipesSevered,
        startedAtUnixMs,
        durationMs: Date.now() - startedAtUnixMs,
      });
    });
  });

  return { pid: pgid, done, stop };
}

function openLogs(logs: LogPaths): { stdout: number; stderr: number } {
  try {
    mkdirSync(dirname(logs.stdout), { recursive: true });
    mkdirSync(dirname(logs.stderr), { recursive: true });
    const stdout = openSync(logs.stdout, "w");
    try {
      return { stdout, stderr: openSync(logs.stderr, "w") };
    } catch (error) {
      closeSync(stdout);
      throw error;
    }
  } catch (error) {
    throw new ToolchainError(`could not open process logs: ${asError(error).message}`);
  }
}

// True when the kernel accepted the signal for this group number.
function signalGroup(pgid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (pgid === undefined) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

// Escalation: SIGKILL to the group and to the targets from a fresh snapshot (killTargets in tree.ts).
// The targets are added to `known` so the sweep after the pipes close also kills their descendants.
// Without `ps`, the group and the old snapshot remain.
function killTree(pgid: number | undefined, known: Set<number>): void {
  const rows = scanProcesses();
  const targets = rows === null || pgid === undefined ? [...known] : [...killTargets(rows, pgid, known)];
  for (const pid of targets) known.add(pid);
  signalGroup(pgid, "SIGKILL");
  signalPids(targets, "SIGKILL");
}

function signalPids(pids: Iterable<number>, signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // The process is already dead.
    }
  }
}

// SIGKILL to the group and to the targets from a snapshot taken at sweep time (killTargets):
// the group tree, the known processes still alive, and their descendants, including those
// after setsid. The sweep skips `ps` only if the group probe fails and there are no known PIDs.
// The child of a fork in progress at the moment of SIGKILL does not get the group signal,
// so rounds repeat until a fresh snapshot shows no one (at most SWEEP_ROUNDS).
// Each `ps` call separates signal attempts. Returns true if the group probe succeeded or
// the first snapshot found targets.
function sweep(pgid: number | undefined, known: ReadonlySet<number>): boolean {
  const groupAlive = signalGroup(pgid, 0);
  if (!groupAlive && known.size === 0) return false;
  let leftover = groupAlive;
  for (let round = 0; round < SWEEP_ROUNDS; round += 1) {
    const rows = scanProcesses();
    if (rows === null || pgid === undefined) {
      if (!signalGroup(pgid, "SIGKILL")) break;
      continue;
    }
    const targets = killTargets(rows, pgid, known);
    if (round === 0) leftover ||= targets.size > 0;
    if (targets.size === 0) break;
    signalGroup(pgid, "SIGKILL");
    signalPids(targets, "SIGKILL");
  }
  return leftover;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
