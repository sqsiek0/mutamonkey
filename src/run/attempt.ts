import { mkdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ToolchainError } from "../errors.ts";
import { createImagePaths, type InputManifest } from "../input-image.ts";
import type { Optimization, TypeCheckLevel } from "../invocation.ts";
import { applyEdit, type PointEdit } from "../mutation/edit.ts";
import { sha256 } from "../mutation/source-text.ts";
import type { LogPaths, ProcessRun, SdkToolchain } from "../toolchain/index.ts";
import type {
  AttemptEvidence,
  CompileEvidence,
  CompileRan,
  ProcessFacts,
  ProgramFacts,
  SimulatorSessionFacts,
  TestEvidence,
} from "./evidence.ts";
import { readPushLog, readSettledPushLog } from "./push.ts";
import { readTranscript } from "./transcript.ts";

const WORKSPACE_DIR = "workspace";
// Private TMPDIR of the simulator session: the simulator keeps state here (B4), so attempts do not share it.
const SIMULATOR_TMP_DIR = "simulator-tmp";
// Outside the source copy: monkeyc writes gen/ and mir/ next to the PRG, and sourcePath = "." would pull them into the build.
const PROGRAM_PATH = "build/mutamonkey.prg";
// How often the push log is read while the test client runs (#83).
const PUSH_POLL_MS = 250;

export type BuildSettings = {
  readonly device: string;
  readonly signingKey: string | null;
  readonly typeCheckLevel: TypeCheckLevel | null;
  readonly optimization: Optimization | null;
  readonly timeoutsMs: { readonly build: number; readonly start: number; readonly test: number };
};

// Why the attempt was made. A retry records the attempt and the reason that triggered it.
export type AttemptPurpose =
  | { readonly role: "baseline" }
  | { readonly role: "control-baseline"; readonly triggeredBy: { readonly mutant: string; readonly attempt: string } }
  | { readonly role: "mutant"; readonly mutantId: string; readonly retryOf: { readonly attempt: string; readonly reason: string } | null };

// Provenance shared by all attempts of a run; attempt.json repeats it so each attempt is self-contained evidence.
export type AttemptProvenance = {
  readonly tool: string;
  readonly node: string;
  readonly sdk: { readonly dir: string; readonly version: string | null };
  readonly inputManifestSha256: string;
};

export type AttemptRequest = {
  // Attempt directory. It must not exist: an attempt never overwrites earlier evidence.
  readonly dir: string;
  readonly purpose: AttemptPurpose;
  readonly provenance: AttemptProvenance;
  readonly inputDir: string;
  readonly manifest: InputManifest;
  readonly jungleFile: string;
  // null for the baseline.
  readonly edit: PointEdit | null;
  readonly build: BuildSettings;
  // Run interruption: the boundary kills the current process tree and returns it as `aborted`.
  readonly signal: AbortSignal;
  // false: after the attempt the source working copies and the PRG are removed, and hashes remain (compile.json, program.json).
  readonly keepWorkspace: boolean;
};

// Executor of one attempt: workspace from the input image, a fresh PRG, a fresh simulator session, tests.
// Returns and records evidence; it does not interpret the verdict.
export async function runAttempt(toolchain: SdkToolchain, request: AttemptRequest): Promise<AttemptEvidence> {
  try {
    return await executeAttempt(toolchain, request);
  } finally {
    // Also after an error and after interruption: evidence is hashes and logs, and source copies follow from the image and edit.
    if (!request.keepWorkspace) await discardWorkspace(request.dir);
  }
}

async function executeAttempt(toolchain: SdkToolchain, request: AttemptRequest): Promise<AttemptEvidence> {
  // Synchronous and before the first await: the caller checked for interruption right before this call,
  // so a signal cannot arrive between the gate and creating the attempt directory.
  mkdirSync(dirname(request.dir), { recursive: true });
  mkdirSync(request.dir);
  const { purpose, provenance, edit, build } = request;
  await writeJson(join(request.dir, "attempt.json"), { purpose, provenance, edit, build, startedAt: new Date().toISOString() });
  const { workspace, compile, fresh } = await compileImage(toolchain, request, request.dir);
  if (fresh === null) return { outcome: "no-program", compile };

  await writeJson(join(request.dir, "program.json"), fresh.program);
  const { tests, simulator } = await testProgram(toolchain, request, workspace, fresh.program);
  const { transcript, ...processEvidence } = tests.kind === "ran" ? tests : { ...tests, transcript: null, simulator };
  await writeJson(join(request.dir, "tests.json"), processEvidence);
  if (transcript !== null) await writeJson(join(request.dir, "parse.json"), transcript);
  return { outcome: "tested", compile: fresh.compile, program: fresh.program, tests };
}

async function discardWorkspace(attemptDir: string): Promise<void> {
  await Promise.all([WORKSPACE_DIR, dirname(PROGRAM_PATH)].map((name) => rm(join(attemptDir, name), { recursive: true, force: true })));
}

// Attempt number, zero-padded to four digits; after 9999 the name has more digits (10000, 10001...).
const ATTEMPT_NAME = /^\d+$/;

// The next free directory in `attemptsDir`: the highest number on disk plus one. We compare numbers, not names, so the
// numbering is monotonic with any number of digits. BigInt, because Number loses precision above 2^53.
export async function nextAttemptDir(attemptsDir: string): Promise<string> {
  const existing = await readdir(attemptsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const last = existing
    .filter((name) => ATTEMPT_NAME.test(name))
    .map((name) => BigInt(name))
    .reduce((max, n) => (n > max ? n : max), 0n);
  return String(last + 1n).padStart(4, "0");
}

type ImageBuild = Pick<AttemptRequest, "dir" | "inputDir" | "manifest" | "jungleFile" | "edit" | "signal"> & {
  readonly build: Omit<BuildSettings, "timeoutsMs"> & { readonly timeoutsMs: { readonly build: number } };
};

// Preview reuses the same clean build paths, with a different evidence directory for each compilation.
export async function compileImage(toolchain: SdkToolchain, request: ImageBuild, evidenceDir: string) {
  const workspace = join(request.dir, WORKSPACE_DIR);
  const mutatedSource = await prepareWorkspace(request, workspace);
  const compile = await compileProgram(toolchain, request, workspace, evidenceDir);
  await writeJson(join(evidenceDir, "compile.json"), { ...compile, mutatedSource });
  return { workspace, compile, fresh: freshProgram(compile) };
}

async function prepareWorkspace(request: ImageBuild, workspace: string): Promise<{ path: string; sha256: string } | null> {
  for (const entry of [...request.manifest.files, ...request.manifest.buildSupport]) {
    const target = join(workspace, entry.path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(request.inputDir, entry.path), target);
  }
  // Files lie under their real paths; the project's links lead to them as in the project.
  await createImagePaths(workspace, request.manifest);
  const { edit } = request;
  if (edit === null) return null;

  const mutated = applyEdit(await readFile(join(request.inputDir, edit.path)), edit);
  if (!mutated.ok) throw new Error(`${edit.path}: the input image changed after the mutant was planned: ${mutated.reason}`);
  await writeFile(join(workspace, edit.path), mutated.bytes);
  return { path: edit.path, sha256: sha256(mutated.bytes) };
}

async function compileProgram(toolchain: SdkToolchain, request: ImageBuild, workspace: string, evidenceDir: string): Promise<CompileEvidence> {
  const program = join(request.dir, PROGRAM_PATH);
  await rm(program, { force: true });
  await mkdir(dirname(program), { recursive: true });
  const programBefore = await exists(program);
  const logs = logPaths(evidenceDir, "compile");
  let run: ProcessRun;
  try {
    run = await toolchain.compile({
      cwd: workspace,
      jungle: join(workspace, request.jungleFile),
      device: request.build.device,
      outputPrg: program,
      signingKey: request.build.signingKey,
      typeCheckLevel: request.build.typeCheckLevel,
      optimization: request.build.optimization,
      timeoutMs: request.build.timeoutsMs.build,
      logs,
      signal: request.signal,
    });
  } catch (error) {
    if (error instanceof ToolchainError) return { kind: "toolchain-error", message: error.message };
    throw error;
  }
  const output = [run.stdout, run.stderr].flatMap((bytes) => bytes.toString("utf8").split(/\r?\n/));
  return {
    kind: "ran",
    process: facts(run, "compile"),
    programBefore,
    programAfter: await programFacts(request.dir),
    buildSuccessful: output.includes("BUILD SUCCESSFUL"),
    errorLines: output.filter((line) => line.startsWith("ERROR:")),
  };
}

// A fresh PRG requires code 0, a success diagnostic, an existing artifact and its hash, all at once.
function freshProgram(compile: CompileEvidence): { compile: CompileRan; program: ProgramFacts } | null {
  if (compile.kind !== "ran" || compile.programAfter === null || !compile.buildSuccessful) return null;
  const { termination, exitCode } = compile.process;
  if (termination !== "process-exit" || exitCode !== 0) return null;
  return { compile, program: compile.programAfter };
}

async function testProgram(
  toolchain: SdkToolchain,
  request: AttemptRequest,
  workspace: string,
  program: ProgramFacts,
): Promise<{ tests: TestEvidence; simulator: SimulatorSessionFacts | null }> {
  const tmpDir = join(request.dir, SIMULATOR_TMP_DIR);
  await mkdir(tmpDir);
  let start;
  let port: number;
  try {
    port = await toolchain.allocateSimulatorPort();
    start = await toolchain.startSimulator({
      port,
      startTimeoutMs: request.build.timeoutsMs.start,
      // Trailing slash as in the default macOS TMPDIR and in B4.
      tmpDir: `${tmpDir}/`,
      logs: logPaths(request.dir, "simulator"),
      signal: request.signal,
    });
  } catch (error) {
    if (error instanceof ToolchainError) return { tests: toolchainError("simulator", error), simulator: null };
    throw error;
  }
  if (start.kind === "port-busy") return { tests: { kind: "port-busy", port: start.check.port }, simulator: null };
  if (start.kind === "start-failed") return { tests: { kind: "simulator-failed", process: facts(start.run, "simulator") }, simulator: null };

  try {
    const client = await runTests(toolchain, request, workspace, program, port);
    const stop = facts(await start.session.stop(), "simulator");
    const simulator = { tmpDir: SIMULATOR_TMP_DIR, port, readyAfterMs: start.readyAfterMs, stop };
    // How the simulator ended is part of the attempt evidence: the classifier uses it to tell a tool failure from a test timeout.
    return { tests: client.kind === "ran" ? { ...client, simulator } : client, simulator };
  } catch (error) {
    await start.session.stop();
    throw error;
  }
}

// The test client result before the simulator session end is attached.
type ClientEvidence = Omit<Extract<TestEvidence, { kind: "ran" }>, "simulator"> | Extract<TestEvidence, { kind: "toolchain-error" }>;

async function runTests(
  toolchain: SdkToolchain,
  request: AttemptRequest,
  workspace: string,
  program: ProgramFacts,
  port: number,
): Promise<ClientEvidence> {
  const staged = await stageProgram(join(request.dir, program.path));
  const pushLog = join(request.dir, "tests.push.log");
  // A failed program push stops the client at once instead of at its deadline (#83). Only the client gets this signal:
  // the simulator keeps the run's signal, so it is still stopped by its owner, and an interruption of the run still
  // stops everything.
  const pushFailed = new AbortController();
  const watch = setInterval(() => {
    readFile(pushLog, "utf8").then(
      (log) => {
        if (readSettledPushLog(log).kind === "failed") pushFailed.abort();
      },
      () => undefined,
    );
  }, PUSH_POLL_MS);
  try {
    const run = await toolchain.runTests({
      cwd: workspace,
      port,
      // The client launcher goes next to the program copy, in the same short directory.
      clientDir: staged.dir,
      prg: staged.prg,
      device: request.build.device,
      testName: null,
      timeoutMs: request.build.timeoutsMs.test,
      logs: logPaths(request.dir, "tests"),
      pushLog,
      signal: AbortSignal.any([request.signal, pushFailed.signal]),
    });
    const push = readPushLog(await readFile(pushLog, "utf8").catch(() => null));
    return { kind: "ran", process: facts(run, "tests"), transcript: readTranscript(run.stdout), push };
  } catch (error) {
    if (error instanceof ToolchainError) return toolchainError("tests", error);
    throw error;
  } finally {
    clearInterval(watch);
    await rm(staged.dir, { recursive: true, force: true });
  }
}

// SDK 9.2.0 `shell push` cannot open a PRG whose absolute path is long, prints `Could not open file` with the path cut
// to 257 characters, and still exits 0, so monkeydo waits for an app that never starts (#76, #81: mutamonkey.prg
// passed at 257 characters and failed at 261; the exact rule is unknown, a.prg passed at 300). Tests run
// a copy from a short temporary directory, with the same file name (the simulator names the installed app after it)
// and the compiler's companion files (`<name>.debug.xml`). The PRG under the attempt stays the evidence (program.json).
async function stageProgram(programPath: string): Promise<{ readonly dir: string; readonly prg: string }> {
  const dir = await mkdtemp(join(tmpdir(), "mutamonkey-prg-"));
  const name = basename(programPath);
  try {
    const siblings = await readdir(dirname(programPath), { withFileTypes: true });
    const files = siblings.filter((entry) => entry.isFile() && (entry.name === name || entry.name.startsWith(`${name}.`)));
    await Promise.all(files.map((entry) => copyFile(join(dirname(programPath), entry.name), join(dir, entry.name))));
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { dir, prg: join(dir, name) };
}

const toolchainError = (phase: "simulator" | "tests", error: ToolchainError): Extract<TestEvidence, { kind: "toolchain-error" }> => ({
  kind: "toolchain-error",
  phase,
  message: error.message,
});

async function programFacts(attemptDir: string): Promise<ProgramFacts | null> {
  const bytes = await readFile(join(attemptDir, PROGRAM_PATH)).catch(() => null);
  return bytes === null ? null : { path: PROGRAM_PATH, sha256: sha256(bytes), size: bytes.byteLength };
}

function facts(run: ProcessRun, phase: string): ProcessFacts {
  const { stdout: _stdout, stderr: _stderr, ...rest } = run;
  return { ...rest, stdoutLog: `${phase}.stdout.log`, stderrLog: `${phase}.stderr.log` };
}

const logPaths = (dir: string, phase: string): LogPaths => ({
  stdout: join(dir, `${phase}.stdout.log`),
  stderr: join(dir, `${phase}.stderr.log`),
});

const exists = async (path: string): Promise<boolean> => (await stat(path).catch(() => null)) !== null;

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}
