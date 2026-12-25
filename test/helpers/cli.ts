import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURES = join(REPO_ROOT, "test", "fixtures");
export const EXAMPLES = join(REPO_ROOT, "examples");

// Per-process cache root for CLI tests, so tests omitting --out never write into the developer's real cache directory.
export const TEST_CACHE_HOME = realpathSync(mkdtempSync(join(tmpdir(), "mutamonkey-test-cache-")));
process.on("exit", () => rmSync(TEST_CACHE_HOME, { recursive: true, force: true }));

export function defaultOutOf(project: string, cacheHome: string = TEST_CACHE_HOME): string {
  const canonical = realpathSync(project);
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  const slug = basename(canonical).replaceAll(/[^A-Za-z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "") || "project";
  return join(cacheHome, "mutamonkey", `${slug}-${hash}`);
}

export type CliResult = {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type BinName = "mutamonkey" | "mmk";

export function binPath(name: BinName): string {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    bin: Record<BinName, string>;
  };
  return resolve(REPO_ROOT, manifest.bin[name]);
}

// Runs the built CLI as a separate process, the way a user does.
export function runCli(
  args: readonly string[],
  // timeoutMs: a process that runs longer gets SIGKILL, and the result has code null. The node:test timeout cannot stop
  // a synchronous spawnSync, so a hung CLI would hang the whole suite instead of failing.
  options: { cwd: string; bin?: BinName; env?: Record<string, string>; timeoutMs?: number; input?: string },
): CliResult {
  const env = { ...process.env, XDG_CACHE_HOME: TEST_CACHE_HOME, ...options.env };
  // Plans and recorded runs use no simulator. Bound both so a link loop cannot hang the suite.
  const timeout = options.timeoutMs ?? (args[0] === "plan" || options.env?.MUTAMONKEY_FAKE_TOOLCHAIN ? 30_000 : 0);
  const result = spawnSync(process.execPath, [binPath(options.bin ?? "mutamonkey"), ...args], {
    cwd: options.cwd,
    encoding: "utf8",
    env,
    ...(options.input === undefined ? {} : { input: options.input }),
    timeout,
    killSignal: "SIGKILL",
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

export type RunningCli = {
  readonly child: ChildProcess;
  // Resolves after the process closes; `signal` is the signal that killed it (null if it exited on its own).
  readonly finished: Promise<CliResult & { readonly signal: NodeJS.Signals | null }>;
  // stderr and stdout collected so far, to synchronize with messages while it runs.
  readonly stderrSoFar: () => string;
  readonly stdoutSoFar: () => string;
};

// Like runCli, but the process lives until the test signals it.
export function startCli(args: readonly string[], options: { cwd: string; env?: Record<string, string> }): RunningCli {
  const child = spawn(process.execPath, [binPath("mutamonkey"), ...args], {
    cwd: options.cwd,
    env: { ...process.env, XDG_CACHE_HOME: TEST_CACHE_HOME, ...options.env },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const finished = new Promise<CliResult & { signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, finished, stderrSoFar: () => stderr, stdoutSoFar: () => stdout };
}

// A copy of a fixture in a temporary directory, so commands write nothing into the repository.
// Without a name returns an empty directory. The path is resolved with realpath, like a process cwd on macOS.
export function projectDir(t: TestContext, fixture?: string): string {
  return temporaryCopy(t, fixture === undefined ? null : join(FIXTURES, fixture));
}

// Like projectDir, for an example project from examples/.
export function exampleDir(t: TestContext, name: string): string {
  return temporaryCopy(t, join(EXAMPLES, name));
}

function temporaryCopy(t: TestContext, source: string | null): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mutamonkey-test-")));
  if (source !== null) cpSync(source, dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A copy of the stub SDK installation in a temporary directory. Returns the SDK path in the <ConnectIQ>/Sdks/<sdk> layout.
// Contains device definitions for venu441mm and fenix7, the SDK version, and bin/projectInfo.xml.
export function stubSdk(t: TestContext, into: string = projectDir(t)): string {
  cpSync(join(FIXTURES, "sdk-stub", "ConnectIQ"), join(into, "ConnectIQ"), { recursive: true });
  return join(into, "ConnectIQ", "Sdks", "stub-sdk");
}

// Tree content as a path -> bytes map (directories as null), to check that nothing changed.
export function treeSnapshot(root: string, skip: readonly string[] = []): Map<string, string | null> {
  const snapshot = new Map<string, string | null>();
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (skip.includes(path)) continue;
      if (entry.isDirectory()) {
        snapshot.set(path, null);
        visit(join(dir, entry.name), path);
      } else {
        snapshot.set(path, readFileSync(join(dir, entry.name)).toString("base64"));
      }
    }
  };
  visit(root, "");
  return snapshot;
}
