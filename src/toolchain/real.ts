import { readFile } from "node:fs/promises";
import { ToolchainError } from "../errors.ts";
import { compileArgv, hiddenSimulatorArgv, listSourcesArgv, simulatorPath, testArgv, type SimulatorLaunch } from "./commands.ts";
import { startHiddenSimulator, type SimulatorProcess } from "./hidden-simulator.ts";
import { freeLoopbackPort, listenerPids, portBusy, waitForListener } from "./port.ts";
import { runProcess, startProcess } from "./process.ts";
import { prepareSimulatorHome, prepareTestClient, releaseSimulatorHome } from "./session-files.ts";
import { zipEntry } from "./zip.ts";
import type {
  CompileRequest,
  DebugLog,
  PortCheck,
  ProcessRun,
  SdkToolchain,
  SimulatorRequest,
  SimulatorStartResult,
  SourceListing,
  SourceListRequest,
  TestRequest,
} from "./types.ts";

// Runs processes from the SDK installation. `sdkDir` is `<ConnectIQ>/Sdks/<sdk>`; `launch` says how the simulator
// starts (SimulatorLaunch in commands.ts).
export class RealSdkToolchain implements SdkToolchain {
  readonly #sdkDir: string;
  readonly #launch: SimulatorLaunch;

  constructor(sdkDir: string, launch: SimulatorLaunch) {
    this.#sdkDir = sdkDir;
    this.#launch = launch;
  }

  async allocateSimulatorPort(): Promise<number> {
    try {
      return await freeLoopbackPort();
    } catch (error) {
      throw new ToolchainError(`no free loopback port for the simulator: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async checkSimulatorPort(port: number): Promise<PortCheck> {
    return { port, busy: await portBusy(port) };
  }

  compile(request: CompileRequest): Promise<ProcessRun> {
    return runProcess({
      argv: compileArgv(this.#sdkDir, request),
      cwd: request.cwd,
      env: undefined,
      logs: request.logs,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
    });
  }

  async listSources(request: SourceListRequest): Promise<SourceListing> {
    const run = await runProcess({
      argv: listSourcesArgv(this.#sdkDir, request),
      cwd: request.cwd,
      env: undefined,
      logs: request.logs,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
    });
    return { run, log: await readDebugConfig(request.debugLog) };
  }

  async runTests(request: TestRequest): Promise<ProcessRun> {
    await prepareTestClient(this.#sdkDir, request.port, request.clientDir, request.pushLog);
    return runProcess({
      argv: testArgv(request),
      cwd: request.cwd,
      env: undefined,
      logs: request.logs,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
    });
  }

  async startSimulator(request: SimulatorRequest): Promise<SimulatorStartResult> {
    const check = await this.checkSimulatorPort(request.port);
    if (check.busy) return { kind: "port-busy", check };
    if (request.tmpDir !== null) await prepareSimulatorHome(this.#sdkDir, request.tmpDir);

    const simulator = await this.#launchSimulator(request);
    // The links into the shared Connect IQ directory leave the attempt directory once the session ends, however it ends.
    const done = simulator.done.finally(() => (request.tmpDir === null ? undefined : releaseSimulatorHome(request.tmpDir)));
    const startedAt = Date.now();
    const stopProbing = new AbortController();
    try {
      const outcome = await Promise.race([
        done.then(() => "exited" as const),
        waitForListener(request.port, request.startTimeoutMs, stopProbing.signal).then((ready) =>
          ready ? ("ready" as const) : ("timeout" as const),
        ),
      ]);
      const pid = outcome === "ready" ? await simulator.awaitPid(PID_WAIT_MS) : undefined;
      if (outcome === "ready" && pid === undefined && this.#launch === "hidden") {
        // Without the application's PID the session can neither show the port is its own nor stop the simulator later.
        simulator.stop("owner-stop");
        await done;
        throw new ToolchainError("the simulator started, but its process was not found among the processes (ps -E)");
      }
      if (outcome === "ready" && !listensItself(request.port, pid)) {
        // Someone else took the port after the check, and the probe reached them: the session would talk to a foreign process.
        simulator.stop("owner-stop");
        await done;
        return { kind: "port-busy", check: { port: request.port, busy: true } };
      }
      if (outcome === "ready") {
        return {
          kind: "started",
          readyAfterMs: Date.now() - startedAt,
          session: {
            stop: () => {
              simulator.stop("owner-stop");
              return done;
            },
          },
        };
      }
      if (outcome === "timeout") simulator.stop("external-deadline");
      return { kind: "start-failed", run: await done };
    } finally {
      stopProbing.abort();
    }
  }

  async #launchSimulator(request: SimulatorRequest): Promise<SimulatorProcess> {
    const env = sessionEnv(request.port, request.tmpDir);
    if (this.#launch === "hidden") {
      if (request.tmpDir === null) throw new ToolchainError("a hidden simulator needs a session directory (tmpDir)");
      return startHiddenSimulator({
        argv: (sessionEnv) => hiddenSimulatorArgv(this.#sdkDir, sessionEnv, request.logs),
        env,
        tmpDir: request.tmpDir,
        logs: request.logs,
        signal: request.signal,
      });
    }
    const started = startProcess({
      argv: [simulatorPath(this.#sdkDir)],
      cwd: null,
      env: { ...process.env, ...env },
      logs: request.logs,
      timeoutMs: null,
      signal: request.signal,
    });
    return { pid: () => started.pid, awaitPid: async () => started.pid, done: started.done, stop: started.stop };
  }
}

async function readDebugConfig(archivePath: string): Promise<DebugLog> {
  let archive: Buffer;
  try {
    archive = await readFile(archivePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "no-archive" };
    return { kind: "no-config", detail: `cannot read ${archivePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const config = zipEntry(archive, DEBUG_CONFIG);
    return config === null ? { kind: "no-config", detail: `${archivePath} has no ${DEBUG_CONFIG}` } : { kind: "config", text: config.toString("utf8") };
  } catch (error) {
    return { kind: "no-config", detail: `${archivePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// The file of the debug log archive that lists the project files.
const DEBUG_CONFIG = "config.txt";

// The private directory is the session's TMPDIR and home: HOME holds the single-instance lock (`Sim-<user>`), and
// CFFIXED_USER_HOME moves `~/Library/Application Support/Garmin/ConnectIQ` (prepareSimulatorHome).
function sessionEnv(port: number, tmpDir: string | null): Record<string, string> {
  const home = tmpDir === null ? {} : { TMPDIR: tmpDir, HOME: tmpDir, CFFIXED_USER_HOME: tmpDir };
  return { SHELL_SERVER_PORT: String(port), ...home };
}

// A hidden simulator's PID is found among the processes after its launch; by the time it listens it is normally known.
const PID_WAIT_MS = 2000;

// Whether the simulator itself listens on the port. Without `lsof` ownership cannot be checked, and we trust the probe.
// A simulator whose PID is unknown cannot be shown to be the listener, so the port does not count as its own.
function listensItself(port: number, pid: number | undefined): boolean {
  const owners = listenerPids(port);
  return owners === null || (pid !== undefined && owners.includes(pid));
}
