import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolchainError } from "../errors.ts";
import { INPUT_DIR, RUN_DIR_MARKER } from "../input-image.ts";
import type { DebugLog, ProcessRun, SdkToolchain } from "../toolchain/index.ts";
import type { BuildSettings } from "./attempt.ts";
import type { ProcessFacts } from "./evidence.ts";

// Before the baseline, compare the plan's files with "Project Source Files" from a compiler debug build of the project.

// The result. `differs` lists project-relative paths (absolute for a file outside the project), sorted.
//   equal        the compiler builds exactly the plan's files
//   differs      missingFromPlan: the compiler builds them, the plan lacks them; extraInPlan: the reverse
//   unavailable  no list to compare (`reason`); the run continues with a warning
export type SourceCheck =
  | { readonly kind: "equal" }
  | { readonly kind: "differs"; readonly missingFromPlan: readonly string[]; readonly extraInPlan: readonly string[] }
  | { readonly kind: "unavailable"; readonly reason: string };

// source-check.json in the run directory. Log paths in `process` are relative to the run directory. `argv` names the
// PRG and the debug log archive in a temporary directory removed after the check; config.txt is kept next to the logs.
export type SourceCheckRecord = {
  readonly process: ProcessFacts | null;
  readonly toolchainError: string | null;
  readonly debugLog: DebugLog["kind"] | null;
  readonly configFile: string | null;
  readonly plan: readonly string[];
  // null when the compiler gave no list. Without the files in run directories under --out.
  readonly compiler: readonly string[] | null;
  // Files the compiler listed in run directories under the output directory (--out): input images and attempt
  // workspaces of this and earlier runs, which the compiler reads when --out lies inside a sourcePath directory. Other
  // files under --out are the user's and are compared.
  readonly inOutputDirectory: readonly string[];
  readonly result: SourceCheck;
};

const SOURCE_CHECK_FILE = "source-check.json";
const EVIDENCE_DIR = "source-check";
const CONFIG_FILE = `${EVIDENCE_DIR}/config.txt`;
const SOURCE_LIST_HEADER = "Project Source Files";
const ATTEMPT_DIR = /^\d+$/;

export type SourceCheckRequest = {
  readonly runDir: string;
  // The project directory as the user gave it: the compile runs there, as the user's own build does.
  readonly project: string;
  // Real project root: plan paths are relative to it.
  readonly root: string;
  readonly jungleFile: string;
  // The output directory (--out); it exists, since the run directory lies in it.
  readonly out: string;
  readonly build: BuildSettings;
  // Every active file of the plan, whatever its role (mutable, test, helper, out of scope, excluded).
  readonly planFiles: readonly string[];
  readonly signal: AbortSignal;
};

export async function checkSources(toolchain: SdkToolchain, request: SourceCheckRequest): Promise<SourceCheckRecord> {
  const plan = sortedUnique(request.planFiles);
  // The compiler writes gen/, mir/ and internal-mir/ next to the PRG. A temporary directory keeps them out of the run
  // directory, which may lie inside the project's source path.
  const scratch = await mkdtemp(join(tmpdir(), "mutamonkey-source-check-"));
  await mkdir(join(request.runDir, EVIDENCE_DIR));
  try {
    let run: ProcessRun;
    let log: DebugLog;
    try {
      ({ run, log } = await toolchain.listSources({
        cwd: request.project,
        jungle: join(request.project, request.jungleFile),
        device: request.build.device,
        outputPrg: join(scratch, "out.prg"),
        signingKey: request.build.signingKey,
        typeCheckLevel: request.build.typeCheckLevel,
        optimization: request.build.optimization,
        timeoutMs: request.build.timeoutsMs.build,
        logs: { stdout: join(request.runDir, EVIDENCE_DIR, "stdout.log"), stderr: join(request.runDir, EVIDENCE_DIR, "stderr.log") },
        debugLog: join(scratch, "log.zip"),
        signal: request.signal,
      }));
    } catch (error) {
      if (!(error instanceof ToolchainError)) throw error;
      return await save(request.runDir, {
        process: null,
        toolchainError: error.message,
        debugLog: null,
        configFile: null,
        plan,
        compiler: null,
        inOutputDirectory: [],
        result: { kind: "unavailable", reason: `monkeyc did not run: ${error.message}` },
      });
    }
    if (log.kind === "config") await writeFile(join(request.runDir, CONFIG_FILE), log.text);
    // Only a compile that ended by itself with an exit code gives a list: one stopped at the build limit or by a signal
    // may have written the log before it stopped, and that log decides nothing.
    const finished = run.termination === "process-exit" && run.signal === null && run.exitCode !== null;
    const listed = log.kind === "config" && finished ? parseSourceList(log.text) : null;
    const out = await realpath(request.out);
    const files = await Promise.all((listed ?? []).map((file) => realFile(request.root, file)));
    const planSet = new Set(plan);
    const isInRunDir = runDirectoryChecker(out, request.root);
    const tagged = await Promise.all(
      files.map(async (file) => ({ ...file, inRunDir: !planSet.has(file.path) && (await isInRunDir(file.real)) })),
    );
    const compiler = listed === null ? null : sortedUnique(tagged.filter(({ inRunDir }) => !inRunDir).map(({ path }) => path));
    return await save(request.runDir, {
      process: facts(run),
      toolchainError: null,
      debugLog: log.kind,
      configFile: log.kind === "config" ? CONFIG_FILE : null,
      plan,
      compiler,
      inOutputDirectory: sortedUnique(tagged.filter(({ inRunDir }) => inRunDir).map(({ path }) => path)),
      result: compiler === null ? { kind: "unavailable", reason: unavailableReason(run, log, request.build.timeoutsMs.build) } : compareSources(plan, compiler),
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// The "Project Source Files" section of config.txt: indented lines after the header, up to the first line that is not
// indented. null without the header; a header without entries is an empty list.
function parseSourceList(config: string): readonly string[] | null {
  const lines = config.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(SOURCE_LIST_HEADER));
  if (start === -1) return null;
  const files: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s+(\S.*?)\s*$/.exec(line);
    if (match === null) break;
    files.push(match[1] as string);
  }
  return files;
}

function compareSources(plan: readonly string[], compiler: readonly string[]): Exclude<SourceCheck, { kind: "unavailable" }> {
  const inPlan = new Set(plan);
  const inCompiler = new Set(compiler);
  const missingFromPlan = sortedUnique(compiler.filter((file) => !inPlan.has(file)));
  const extraInPlan = sortedUnique(plan.filter((file) => !inCompiler.has(file)));
  return missingFromPlan.length === 0 && extraInPlan.length === 0 ? { kind: "equal" } : { kind: "differs", missingFromPlan, extraInPlan };
}

// The message of a run that stops on a difference (exit code 4).
export function renderSourceMismatch(
  check: Extract<SourceCheck, { kind: "differs" }>,
  context: { jungleFile: string; device: string; runDir: string; root: string; out: string },
): string {
  const section = (title: string, files: readonly string[]): string[] => (files.length === 0 ? [] : [`  ${title}:`, ...files.map((file) => `    ${file}`)]);
  const missingUnderOut = check.missingFromPlan.some((file) => relativeToDir(context.out, resolve(context.root, file)) !== null);
  return [
    `${context.jungleFile}: the compiler builds other source files for device "${context.device}" than the plan has, so the assessment would not cover the project as it is built.`,
    ...section("built by the compiler, missing from the plan", check.missingFromPlan),
    ...section("in the plan, not built by the compiler", check.extraInPlan),
    ...(missingUnderOut
      ? ["Copies from an earlier run under --out without a run-directory marker also count as sources; move --out out of sourcePath or delete the old run."]
      : []),
    `No mutants were run. Evidence: ${join(context.runDir, SOURCE_CHECK_FILE)}`,
  ].join("\n");
}

export function renderSourceCheckWarning(reason: string): string {
  return `mutamonkey: warning: the plan's source files were not compared with the files the compiler builds: ${reason}.\n`;
}

// Path relative to `dir` when `real` lies strictly inside `dir`, null otherwise.
function relativeToDir(dir: string, real: string): string | null {
  const rel = relative(dir, real);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

// A listed file under its real path (`real`), and relative to the real project root as plan paths are (`path`). A file
// the compiler listed under a link name resolves to the file it reads; a file outside the project stays absolute.
async function realFile(root: string, listed: string): Promise<{ readonly real: string; readonly path: string }> {
  const absolute = resolve(root, listed);
  const real = await realpath(absolute).catch(() => absolute);
  return { real, path: relativeToDir(root, real) ?? real };
}

// Paths inside a run directory where mutamonkey itself places source copies: the input image and attempt workspaces.
function isRunCopyPath(inside: string): boolean {
  const parts = inside.split(sep);
  if (parts[0] === INPUT_DIR && parts.length > 1) return true;
  if (
    (parts[0] === "baseline" || parts[0] === "control-baseline") &&
    parts[1] === "attempts" &&
    ATTEMPT_DIR.test(parts[2] ?? "") &&
    parts[3] === "workspace" &&
    parts.length > 4
  ) {
    return true;
  }
  return (
    parts[0] === "mutants" &&
    (parts[1] ?? "") !== "" &&
    parts[2] === "attempts" &&
    ATTEMPT_DIR.test(parts[3] ?? "") &&
    parts[4] === "workspace" &&
    parts.length > 5
  );
}

// A source copy inside a run directory directly under realpath(--out) that holds RUN_DIR_MARKER as a regular file
// (lstat -> isFile(), not a symlink or directory) and does not contain the project root itself. Marker lookups are
// cached per top-level child directory name.
function runDirectoryChecker(out: string, root: string): (real: string) => Promise<boolean> {
  const cache = new Map<string, Promise<boolean>>();
  const hasMarker = (child: string): Promise<boolean> => {
    const cached = cache.get(child);
    if (cached !== undefined) return cached;
    const dir = join(out, child);
    const check =
      dir === root || relativeToDir(dir, root) !== null
        ? Promise.resolve(false)
        : lstat(dir)
            .then((entry) => (entry.isDirectory() ? lstat(join(dir, RUN_DIR_MARKER)).then((marker) => marker.isFile()) : false))
            .catch(() => false);
    cache.set(child, check);
    return check;
  };
  return async (real: string): Promise<boolean> => {
    const rel = relativeToDir(out, real);
    if (rel === null) return false;
    const sepIndex = rel.indexOf(sep);
    if (sepIndex === -1) return false;
    const inside = rel.slice(sepIndex + 1);
    return isRunCopyPath(inside) && (await hasMarker(rel.slice(0, sepIndex)));
  };
}

function unavailableReason(run: ProcessRun, log: DebugLog, timeoutMs: number): string {
  if (run.termination === "aborted") return "the compile was stopped by a signal";
  if (run.termination === "external-deadline") return `the compile did not end within the build time limit (${timeoutMs / 1000} s)`;
  if (run.signal !== null) return `the compile was ended by signal ${run.signal}`;
  if (run.exitCode === null) return "the compile ended without an exit code";
  if (log.kind === "no-config") return `the compiler debug log has no readable config.txt (${log.detail})`;
  if (log.kind === "config") return `config.txt of the compiler debug log has no "${SOURCE_LIST_HEADER}" list`;
  const output = `${run.stdout.toString("utf8")}${run.stderr.toString("utf8")}`;
  if (/Unrecognized option/.test(output)) {
    return "this monkeyc does not accept the debug log flags (--debug-log-level, --debug-log-output), which SDK 9.2.0 has";
  }
  return `monkeyc wrote no debug log (exit code ${run.exitCode})`;
}

function facts(run: ProcessRun): ProcessFacts {
  const { stdout: _stdout, stderr: _stderr, ...rest } = run;
  return { ...rest, stdoutLog: `${EVIDENCE_DIR}/stdout.log`, stderrLog: `${EVIDENCE_DIR}/stderr.log` };
}

async function save(runDir: string, record: SourceCheckRecord): Promise<SourceCheckRecord> {
  await writeFile(join(runDir, SOURCE_CHECK_FILE), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  return record;
}

const sortedUnique = (files: readonly string[]): readonly string[] => [...new Set(files)].toSorted();
