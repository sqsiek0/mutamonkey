import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  checkAnnotateFormat,
  checkNonEmptyString,
  checkPercent,
  checkPositiveInteger,
  checkPositiveNumber,
  checkReportFormatList,
  numberFromFlagText,
  type Check,
} from "./checks.ts";
import type { CommandName, FlagValues } from "./commands.ts";
import { loadConfigFile, type FileConfig } from "./config-file.ts";
import { InputError } from "./errors.ts";
import {
  REPORT_FORMATS,
  type AnnotateInvocation,
  type DiffSource,
  type Invocation,
  type PlanInvocation,
  type ReportInvocation,
  type StudySettings,
} from "./invocation.ts";
import { normalizeProjectEntry } from "./project-path.ts";

export const DEFAULT_CONFIG_FILE = "mutamonkey.config.json";

// Default output directory outside the project tree, so saved input copies (*.mc) do not break regular SDK builds (#61).
// Respects an absolute XDG_CACHE_HOME per the XDG Base Directory Specification; otherwise uses the OS user cache directory.
export function defaultOutDir(project: string): string {
  const canonical = realpathSync(project);
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  const slug = basename(canonical).replaceAll(/[^A-Za-z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "") || "project";
  const xdg = process.env["XDG_CACHE_HOME"];
  const cacheRoot =
    xdg !== undefined && isAbsolute(xdg)
      ? xdg
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Caches")
        : join(homedir(), ".cache");
  return join(cacheRoot, "mutamonkey", `${slug}-${hash}`);
}

const NO_FILE_CONFIG: FileConfig = {
  device: undefined,
  sdk: undefined,
  key: undefined,
  scope: undefined,
  limit: undefined,
  timeouts: { build: undefined, start: undefined, test: undefined },
  compile: { typeCheckLevel: undefined, optimization: undefined },
  tests: { sources: undefined, helpers: undefined },
  exclude: [],
  equivalent: [],
  reportFormats: undefined,
};

// Paths from flags are resolved against cwd; `sdk` and `key` from the config file against that file's directory.
export function resolveInvocation(command: CommandName, values: FlagValues, cwd: string): Invocation {
  if (command === "report") return resolveReport(values, cwd);
  if (command === "annotate") return resolveAnnotate(values, cwd);

  const { study, file } = resolveStudy(values, cwd);
  if (command === "plan") return planInvocation(study, values);
  return compilerInvocation(command, study, file, values, cwd);
}

function resolveReport(values: FlagValues, cwd: string): ReportInvocation {
  const run = stringFlag(values, "run");
  if (run === undefined) throw new InputError("command report requires the --run <dir> flag");
  const formats = checkedFlag(values, "format", parseList, checkReportFormatList);
  return { command: "report", runDir: resolve(cwd, run), formats: formats ?? REPORT_FORMATS };
}

function resolveAnnotate(values: FlagValues, cwd: string): AnnotateInvocation {
  const report = stringFlag(values, "report");
  if (report === undefined || report.trim() === "") {
    throw new InputError("command annotate requires the --report <file> flag");
  }
  const diffFlag = stringFlag(values, "diff");
  if (diffFlag === undefined || diffFlag.trim() === "") {
    throw new InputError("command annotate requires the --diff <file> flag");
  }
  const diff: DiffSource = diffFlag === "-" ? { kind: "stdin" } : { kind: "file", path: resolve(cwd, diffFlag) };
  const format = checkedFlag(values, "format", (text) => text.trim(), checkAnnotateFormat) ?? "terminal";
  const prefixFlag = stringFlag(values, "project-prefix");
  const projectPrefix = prefixFlag === undefined ? null : normalizeProjectPrefix(prefixFlag);
  return { command: "annotate", reportPath: resolve(cwd, report), diff, format, projectPrefix };
}

function normalizeProjectPrefix(raw: string): string {
  const normalized = normalizeProjectEntry(raw, "--project-prefix");
  if (normalized === "" || raw.split(/[\\/]/).includes("..")) {
    throw new InputError(`invalid value for --project-prefix: expected a relative directory path, got "${raw}"`);
  }
  return normalized;
}

function planInvocation(study: StudySettings, values: FlagValues): PlanInvocation {
  return { command: "plan", study, json: values["json"] === true };
}

function compilerInvocation(
  command: "preview" | "run",
  study: StudySettings,
  loaded: ResolvedFile,
  values: FlagValues,
  cwd: string,
): Invocation {
  const file = loaded.settings;
  const keyFlag = stringFlag(values, "key");
  const key =
    keyFlag !== undefined
      ? resolve(cwd, keyFlag)
      : file.key !== undefined
        ? resolve(loaded.dir, file.key)
        : null;

  const buildSeconds = () => checkedFlag(values, "timeout-build", numberFromFlagText, checkPositiveNumber) ?? file.timeouts.build ?? null;
  if (command === "preview") return { command, study, key, buildSeconds: buildSeconds(), json: values["json"] === true };

  return {
    command: "run",
    study,
    key,
    thresholdPercent: checkedFlag(values, "threshold", numberFromFlagText, checkPercent) ?? null,
    reportFormats:
      checkedFlag(values, "report", parseList, checkReportFormatList) ?? file.reportFormats ?? REPORT_FORMATS,
    timeouts: {
      buildSeconds: buildSeconds(),
      startSeconds: checkedFlag(values, "timeout-start", numberFromFlagText, checkPositiveNumber) ?? file.timeouts.start ?? null,
      testSeconds: checkedFlag(values, "timeout-test", numberFromFlagText, checkPositiveNumber) ?? file.timeouts.test ?? null,
    },
    keepWorkspaces: values["keep-workspaces"] === true,
    noColor: values["no-color"] === true,
    quiet: values["quiet"] === true,
  };
}

type ResolvedFile = { readonly settings: FileConfig; readonly dir: string };

function resolveStudy(values: FlagValues, cwd: string): { study: StudySettings; file: ResolvedFile } {
  const project = resolve(cwd, stringFlag(values, "project") ?? ".");
  if (!isDirectory(project)) throw new InputError(`project directory does not exist: ${project}`);

  const configFlag = stringFlag(values, "config");
  const configPath = configFlag !== undefined ? resolve(cwd, configFlag) : join(project, DEFAULT_CONFIG_FILE);
  const loaded = loadConfigFile(configPath, configFlag !== undefined);
  const file: ResolvedFile = loaded ?? { settings: NO_FILE_CONFIG, dir: project };
  const settings = file.settings;

  const device = stringFlag(values, "device") ?? settings.device;
  const sdkFlag = stringFlag(values, "sdk");
  const sdk = sdkFlag !== undefined ? resolve(cwd, sdkFlag) : settings.sdk !== undefined ? resolve(file.dir, settings.sdk) : undefined;

  const missing: string[] = [];
  if (device === undefined) missing.push('device profile: --device flag or "device" field in the config');
  if (sdk === undefined) missing.push('SDK directory: --sdk flag or "sdk" field in the config');
  if (device === undefined || sdk === undefined) {
    throw new InputError(`missing required settings:\n${missing.map((line) => `  - ${line}`).join("\n")}`);
  }

  const outFlag = stringFlag(values, "out");
  const study: StudySettings = {
    project,
    configPath: loaded?.path ?? null,
    device,
    sdk,
    scope: checkedFlag(values, "scope", parseList, checkStringList) ?? settings.scope ?? null,
    hasToFalse: values["has-to-false"] === true,
    removeNullGuards: values["remove-null-guards"] === true,
    limit: checkedFlag(values, "limit", numberFromFlagText, checkPositiveInteger) ?? settings.limit ?? null,
    out: outFlag !== undefined ? resolve(cwd, outFlag) : defaultOutDir(project),
    compile: {
      typeCheckLevel: settings.compile.typeCheckLevel ?? null,
      optimization: settings.compile.optimization ?? null,
    },
    tests: { sources: settings.tests.sources ?? [], helpers: settings.tests.helpers ?? [] },
    exclude: settings.exclude,
    equivalent: settings.equivalent,
  };
  return { study, file };
}

function stringFlag(values: FlagValues, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

function checkedFlag<T>(
  values: FlagValues,
  name: string,
  convert: (text: string) => unknown,
  check: (value: unknown) => Check<T>,
): T | undefined {
  const text = stringFlag(values, name);
  if (text === undefined) return undefined;
  const result = check(convert(text));
  if (!result.ok) throw new InputError(`flag --${name}: ${result.reason} (got "${text}")`);
  return result.value;
}

function parseList(text: string): string[] {
  return text.split(",").map((item) => item.trim());
}

function checkStringList(value: unknown): Check<readonly string[]> {
  if (!Array.isArray(value)) return { ok: false, reason: "expected a list" };
  const items: string[] = [];
  for (const item of value) {
    const checked = checkNonEmptyString(item);
    if (!checked.ok) return { ok: false, reason: "list contains an empty item" };
    items.push(checked.value);
  }
  return { ok: true, value: items };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
