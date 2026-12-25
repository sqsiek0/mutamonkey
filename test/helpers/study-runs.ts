import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { projectDir, stubSdk } from "./cli.ts";
import { countFiles, fakeRun, runDirOf, startFakeRun, type SyntheticRecording } from "./fake-run.ts";
import { comparisons, GOAL, loopProject, sequence, type AttemptSpec } from "./sequence.ts";
import { waitFor } from "./wait.ts";

// Finished runs through the CLI with the fake toolchain, whose run directory the report tests use.
export type StudyRun = {
  readonly project: string;
  // Directory with the stub SDK, separate from the project: a test can delete it to show the report needs no SDK.
  readonly sdkRoot: string;
  readonly runDir: string;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

// Five comparisons: Killed (FAIL), Survived, Timeout (two timeouts and a passing control baseline), CompileError
// and Killed (ERROR with a test frame). The >= → < replacements are silenced (Ignored).
export const COMPLETE_ATTEMPTS: readonly AttemptSpec[] = [
  "tests-pass", "tests-fail", "tests-pass", "tests-hang", "tests-hang", "tests-pass", { compile: "compile-error-105" }, "assertion-error",
];

type Options = { readonly source?: string; readonly args?: readonly string[]; readonly attempts?: readonly AttemptSpec[]; readonly config?: object; readonly env?: Record<string, string> };

export function completeRun(t: TestContext, options: Options = {}): StudyRun {
  const project = loopProject(t, options.config);
  writeFileSync(join(project, GOAL), options.source ?? comparisons(5));
  const sdkRoot = projectDir(t);
  const sdk = stubSdk(t, sdkRoot);
  const result = fakeRun(t, ["--sdk", sdk, ...(options.args ?? [])], { cwd: project, program: sequence(...(options.attempts ?? COMPLETE_ATTEMPTS)), ...(options.env === undefined ? {} : { env: options.env }) });
  return { project, sdkRoot, runDir: runDirOf(project), code: result.code, stdout: result.stdout, stderr: result.stderr };
}

// Baseline rejected by the compiler: code 3, all selected mutants Pending.
export function invalidRun(t: TestContext): StudyRun {
  const project = loopProject(t);
  const sdkRoot = projectDir(t);
  const result = fakeRun(t, ["--sdk", stubSdk(t, sdkRoot)], { cwd: project, program: { compile: ["compile-error-100"] } });
  return { project, sdkRoot, runDir: runDirOf(project), code: result.code, stdout: result.stdout, stderr: result.stderr };
}

const HELD: readonly SyntheticRecording[] = [
  { scenario: "tests-held", operation: "runTests", termination: "aborted", exitCode: null, signal: "SIGTERM", stdout: "Executing test: partial\n", holdMs: 120_000 },
];

// The third attempt holds the tests until a signal: Killed, Pending during an attempt and Pending without attempts, code 130.
export async function interruptedRun(t: TestContext, signal: NodeJS.Signals = "SIGINT"): Promise<StudyRun> {
  const project = loopProject(t);
  writeFileSync(join(project, GOAL), comparisons(3));
  const sdkRoot = projectDir(t);
  const running = startFakeRun(t, ["--sdk", stubSdk(t, sdkRoot)], {
    cwd: project,
    program: sequence("tests-pass", "tests-fail", "tests-held"),
    synthetic: HELD,
  });
  t.after(() => running.child.kill("SIGKILL"));
  await waitFor("three test logs", () => countFiles(project, "tests.stdout.log") >= 3);
  running.child.kill(signal);
  const result = await running.finished;
  return { project, sdkRoot, runDir: runDirOf(project), code: result.code, stdout: result.stdout, stderr: result.stderr };
}


export const readText = (path: string): string => readFileSync(path, "utf8");
