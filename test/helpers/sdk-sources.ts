import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { Optimization, TypeCheckLevel } from "../../src/invocation.ts";

// Sources chosen by the real SDK compiler, to compare with the tool's list of active files
// (test/sdk/sources.sdk.ts). Two independent observations of the same build:
//   1. The compiler debug log. `monkeyc --debug-log-level 1 --debug-log-output <zip>` writes an archive with a
//      config.txt file, which has a "Project Source Files" section: files the compiler accepted for the device and flags.
//   2. A syntax error probe. A regular build (without a log) of a project copy with a syntax error appended to one file
//      must fail if the compiler reads that file, and must succeed otherwise.
// Verified on SDK 9.2.0; other versions may lack the log flags.

export type SdkBuildRequest = {
  readonly sdk: string;
  readonly key: string;
  readonly device: string;
  readonly typeCheckLevel: TypeCheckLevel;
  readonly optimization: Optimization;
};

export type SdkBuild = {
  readonly exitCode: number | null;
  // Compiler stdout and stderr.
  readonly output: string;
  // null when the log has no source list.
  readonly sources: readonly string[] | null;
};

// .mc files in the project relative to its root: regular files whose name ends in .mc regardless of case, also in
// hidden directories, without symbolic links. The probe checks a file reached through a link under the target path,
// because that is how the compiler lists it.
export function mcFiles(dir: string, prefix = ""): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) return [];
    if (entry.isDirectory()) return mcFiles(join(dir, entry.name), path);
    return entry.isFile() && /\.mc$/i.test(entry.name) ? [path] : [];
  });
}

function compile(project: string, request: SdkBuildRequest, workDir: string, debugLog: boolean): { code: number | null; output: string } {
  // The path and flags are built here, independently of the tool's code: this observes the compiler, not the tool calling it.
  const argv = [
    join(request.sdk, "bin", "monkeyc"),
    "-f",
    join(project, "monkey.jungle"),
    "-d",
    request.device,
    "-o",
    join(workDir, "out.prg"),
    "-y",
    request.key,
    "-t",
    "-l",
    String(request.typeCheckLevel),
    "-O",
    String(request.optimization),
  ];
  if (debugLog) argv.push("--debug-log-level", "1", "--debug-log-output", join(workDir, "log.zip"));
  const run = spawnSync(argv[0] ?? "", argv.slice(1), { cwd: project, encoding: "utf8" });
  return { code: run.status, output: `${run.stdout}${run.stderr}` };
}

// A project build with the debug log and the "Project Source Files" list from config.txt, relative to the project root.
export function sdkSourceFiles(project: string, request: SdkBuildRequest, workDir: string): SdkBuild {
  const build = compile(project, request, workDir, true);
  const evidence = { exitCode: build.code, output: build.output };
  let config: string;
  try {
    config = execFileSync("unzip", ["-p", join(workDir, "log.zip"), "config.txt"], { encoding: "utf8" });
  } catch {
    return { ...evidence, sources: null };
  }
  return { ...evidence, sources: projectSourceFiles(config).map((file) => relative(project, file)) };
}

// The "Project Source Files" section of config.txt: indented lines up to the first empty line.
function projectSourceFiles(config: string): readonly string[] {
  const lines = config.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("Project Source Files"));
  if (start === -1) return [];
  const files: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s+(\S.*)$/.exec(line);
    if (match === null) break;
    files.push(match[1] as string);
  }
  return files;
}

// A regular build of a project copy with a syntax error appended to `file`. `failed`: the build failed; `mentioned`:
// the diagnostics point to the file; `output`: compiler stdout and stderr.
export function brokenBuild(project: string, file: string, request: SdkBuildRequest, workDir: string): { failed: boolean; mentioned: boolean; output: string } {
  const copy = join(workDir, "copy");
  cpSync(project, copy, { recursive: true, verbatimSymlinks: true });
  appendFileSync(join(copy, file), "\nfunction ( {\n");
  const build = compile(copy, request, workDir, false);
  return {
    failed: build.code !== 0,
    mentioned: build.output.split(/\r?\n/).some((line) => line.startsWith("ERROR") && line.includes(`/${file}`)),
    output: build.output,
  };
}
