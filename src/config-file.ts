import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  checkExclusionTarget,
  checkMutantId,
  checkNonEmptyString,
  checkOptimization,
  checkPositiveInteger,
  checkPositiveNumber,
  checkReportFormatList,
  checkTypeCheckLevel,
  type Check,
} from "./checks.ts";
import { InputError } from "./errors.ts";
import type { Equivalence, Exclusion, Optimization, ReportFormat, TypeCheckLevel } from "./invocation.ts";

export const SUPPORTED_CONFIG_VERSION = 1;

// Any field may be absent from the file. Merging with flags decides what is required.
export type FileConfig = {
  readonly device: string | undefined;
  readonly sdk: string | undefined;
  readonly key: string | undefined;
  readonly scope: readonly string[] | undefined;
  readonly limit: number | undefined;
  readonly timeouts: {
    readonly build: number | undefined;
    readonly start: number | undefined;
    readonly test: number | undefined;
  };
  readonly compile: {
    readonly typeCheckLevel: TypeCheckLevel | undefined;
    readonly optimization: Optimization | undefined;
  };
  readonly tests: {
    readonly sources: readonly string[] | undefined;
    readonly helpers: readonly string[] | undefined;
  };
  readonly exclude: readonly Exclusion[];
  readonly equivalent: readonly Equivalence[];
  readonly reportFormats: readonly ReportFormat[] | undefined;
};

export type LoadedConfig = {
  readonly path: string;
  readonly dir: string;
  readonly settings: FileConfig;
};

type JsonObject = Readonly<Record<string, unknown>>;

class Problems {
  readonly lines: string[] = [];

  add(path: string, reason: string): void {
    this.lines.push(`${path}: ${reason}`);
  }
}

// A missing file at the default path means configuration from flags only. An explicitly given file must exist.
export function loadConfigFile(path: string, explicit: boolean): LoadedConfig | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (!explicit && isErrnoCode(error, "ENOENT")) return null;
    throw new InputError(`cannot read config file ${path}: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new InputError(`config file ${path} is not valid JSON: ${errorMessage(error)}`);
  }

  const problems = new Problems();
  const settings = parseFileConfig(parsed, problems);
  if (problems.lines.length > 0) {
    const details = problems.lines.map((line) => `  - ${line}`).join("\n");
    throw new InputError(`invalid configuration ${path}:\n${details}`);
  }
  return { path, dir: dirname(path), settings };
}

const ROOT = "(root)";

const TOP_LEVEL_KEYS = [
  "configVersion",
  "device",
  "sdk",
  "key",
  "scope",
  "limit",
  "timeouts",
  "compile",
  "tests",
  "exclude",
  "equivalent",
  "report",
];

function parseFileConfig(raw: unknown, problems: Problems): FileConfig {
  const root = asRecord(raw, ROOT, TOP_LEVEL_KEYS, problems);
  const empty: JsonObject = {};
  const config = root ?? empty;

  if (root !== undefined) checkConfigVersion(root, problems);

  const timeouts = section(config, "timeouts", ["build", "start", "test"], problems);
  const compile = section(config, "compile", ["typeCheckLevel", "optimization"], problems);
  const tests = section(config, "tests", ["sources", "helpers"], problems);
  const report = section(config, "report", ["formats"], problems);

  return {
    device: optional(config, "device", "device", checkNonEmptyString, problems),
    sdk: optional(config, "sdk", "sdk", checkNonEmptyString, problems),
    key: optional(config, "key", "key", checkNonEmptyString, problems),
    scope: optionalStringList(config, "scope", "scope", problems),
    limit: optional(config, "limit", "limit", checkPositiveInteger, problems),
    timeouts: {
      build: optional(timeouts, "build", "timeouts.build", checkPositiveNumber, problems),
      start: optional(timeouts, "start", "timeouts.start", checkPositiveNumber, problems),
      test: optional(timeouts, "test", "timeouts.test", checkPositiveNumber, problems),
    },
    compile: {
      typeCheckLevel: optional(compile, "typeCheckLevel", "compile.typeCheckLevel", checkTypeCheckLevel, problems),
      optimization: optional(compile, "optimization", "compile.optimization", checkOptimization, problems),
    },
    tests: {
      sources: optionalStringList(tests, "sources", "tests.sources", problems),
      helpers: optionalStringList(tests, "helpers", "tests.helpers", problems),
    },
    exclude: entries(config, "exclude", parseExclusion, problems),
    equivalent: entries(config, "equivalent", parseEquivalence, problems),
    reportFormats: optional(report, "formats", "report.formats", checkReportFormatList, problems),
  };
}

function checkConfigVersion(root: JsonObject, problems: Problems): void {
  if (!Object.hasOwn(root, "configVersion")) {
    problems.add("configVersion", `missing required field; expected ${SUPPORTED_CONFIG_VERSION}`);
  } else if (root["configVersion"] !== SUPPORTED_CONFIG_VERSION) {
    problems.add("configVersion", `unsupported config version; supported: ${SUPPORTED_CONFIG_VERSION}`);
  }
}

function parseExclusion(item: unknown, path: string, problems: Problems): Exclusion | undefined {
  const entry = asRecord(item, path, ["target", "value", "reason"], problems);
  if (entry === undefined) return undefined;
  const target = required(entry, "target", path, checkExclusionTarget, problems);
  const value = required(entry, "value", path, target === "id" ? checkMutantId : checkNonEmptyString, problems);
  const reason = required(entry, "reason", path, checkNonEmptyString, problems, "a non-empty exclusion reason is required");
  if (target === undefined || value === undefined || reason === undefined) return undefined;
  return { target, value, reason };
}

function parseEquivalence(item: unknown, path: string, problems: Problems): Equivalence | undefined {
  const entry = asRecord(item, path, ["id", "reason", "inputIdentity", "configIdentity"], problems);
  if (entry === undefined) return undefined;
  const mutantId = required(entry, "id", path, checkMutantId, problems);
  const reason = required(entry, "reason", path, checkNonEmptyString, problems, "a non-empty equivalence reason is required");
  const inputIdentity = required(entry, "inputIdentity", path, checkNonEmptyString, problems);
  const configIdentity = required(entry, "configIdentity", path, checkNonEmptyString, problems);
  if (mutantId === undefined || reason === undefined || inputIdentity === undefined || configIdentity === undefined) {
    return undefined;
  }
  return { mutantId, reason, inputIdentity, configIdentity };
}

function asRecord(
  value: unknown,
  path: string,
  allowedKeys: readonly string[],
  problems: Problems,
): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problems.add(path, "expected an object");
    return undefined;
  }
  const record = value as JsonObject;
  for (const key of Object.keys(record)) {
    if (!allowedKeys.includes(key)) problems.add(joinPath(path, key), "unknown field");
  }
  return record;
}

function section(config: JsonObject, key: string, allowedKeys: readonly string[], problems: Problems): JsonObject {
  if (!Object.hasOwn(config, key)) return {};
  return asRecord(config[key], key, allowedKeys, problems) ?? {};
}

function optional<T>(
  record: JsonObject,
  key: string,
  path: string,
  check: (value: unknown) => Check<T>,
  problems: Problems,
): T | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const result = check(record[key]);
  if (result.ok) return result.value;
  problems.add(path, result.reason);
  return undefined;
}

function required<T>(
  record: JsonObject,
  key: string,
  parentPath: string,
  check: (value: unknown) => Check<T>,
  problems: Problems,
  message?: string,
): T | undefined {
  const path = joinPath(parentPath, key);
  if (!Object.hasOwn(record, key)) {
    problems.add(path, message ?? "missing required field");
    return undefined;
  }
  const result = check(record[key]);
  if (result.ok) return result.value;
  problems.add(path, message ?? result.reason);
  return undefined;
}

function optionalStringList(
  record: JsonObject,
  key: string,
  path: string,
  problems: Problems,
): readonly string[] | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const raw = record[key];
  if (!Array.isArray(raw)) {
    problems.add(path, "expected a list of strings");
    return undefined;
  }
  const items: string[] = [];
  raw.forEach((item: unknown, index) => {
    const checked = checkNonEmptyString(item);
    if (checked.ok) items.push(checked.value);
    else problems.add(`${path}[${index}]`, checked.reason);
  });
  return items;
}

function entries<T>(
  config: JsonObject,
  key: string,
  parse: (item: unknown, path: string, problems: Problems) => T | undefined,
  problems: Problems,
): readonly T[] {
  if (!Object.hasOwn(config, key)) return [];
  const raw = config[key];
  if (!Array.isArray(raw)) {
    problems.add(key, "expected a list of entries");
    return [];
  }
  const parsed: T[] = [];
  raw.forEach((item: unknown, index) => {
    const entry = parse(item, `${key}[${index}]`, problems);
    if (entry !== undefined) parsed.push(entry);
  });
  return parsed;
}

function joinPath(parent: string, key: string): string {
  return parent === ROOT ? key : `${parent}.${key}`;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
