import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ExitCode } from "../exit-codes.ts";
import { InputError } from "../errors.ts";
import { INPUT_DIR, MANIFEST_FILE } from "../input-image.ts";
import { REPORT_SCHEMA_VERSION } from "../report/model.ts";
import { assess, MUTANT_STATES, type MutantState } from "../run/results.ts";

export type AnnotatedMutant = {
  readonly id: string;
  readonly file: string;
  readonly location: { readonly line: number; readonly column: number };
  readonly original: string;
  readonly replacement: string;
  readonly state: MutantState;
  readonly change: { readonly line: number; readonly before: string } | null;
};

export type AnnotatedReport = {
  readonly manifestSha256: string;
  readonly mutants: readonly AnnotatedMutant[];
};

export type LoadedInputFile = {
  readonly lines: readonly string[];
  readonly gitBlobSha1: string;
};

export type LoadedReportContext = {
  readonly report: AnnotatedReport;
  readonly inputFiles: ReadonlyMap<string, LoadedInputFile>;
};

export async function readAnnotatedReport(reportPath: string): Promise<LoadedReportContext> {
  const realReportPath = await resolveRealPath(reportPath, "report file");
  const reportText = await readUtf8(realReportPath, "report file");
  const reportJson = parseJson(reportText, reportPath);
  const report = parseReport(reportJson, reportPath);

  const inputDir = join(dirname(realReportPath), INPUT_DIR);
  const manifestPath = join(inputDir, MANIFEST_FILE);
  const manifestBytes = await readBytes(manifestPath, "input manifest");
  const actualManifestSha = sha256Hex(manifestBytes);
  if (actualManifestSha !== report.manifestSha256) {
    throw new InputError(
      `input manifest SHA-256 mismatch for ${manifestPath}: expected ${report.manifestSha256}, got ${actualManifestSha}`,
    );
  }

  const manifestJson = parseJson(manifestBytes.toString("utf8"), manifestPath);
  const manifest = parseManifest(manifestJson, manifestPath);

  const inputFiles = new Map<string, LoadedInputFile>();
  for (const entry of [...manifest.files, ...manifest.buildSupport]) {
    const filePath = join(inputDir, entry.path);
    const bytes = await readBytes(filePath, `input file ${entry.path}`);
    if (bytes.byteLength !== entry.size) {
      throw new InputError(`input file size mismatch for ${entry.path}: expected ${entry.size}, got ${bytes.byteLength}`);
    }
    const actualSha = sha256Hex(bytes);
    if (actualSha !== entry.sha256) {
      throw new InputError(`input file SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`);
    }
    inputFiles.set(entry.path, {
      get lines() {
        return splitSourceLines(bytes.toString("utf8"));
      },
      gitBlobSha1: gitBlobSha1Hex(bytes),
    });
  }

  return { report, inputFiles };
}

function parseReport(value: unknown, reportPath: string): AnnotatedReport {
  if (!isRecord(value)) throw new InputError(`${reportPath}: expected a JSON object`);
  if (value["reportSchemaVersion"] !== REPORT_SCHEMA_VERSION) {
    throw new InputError(
      `${reportPath}: unsupported reportSchemaVersion (${String(value["reportSchemaVersion"])}); expected ${REPORT_SCHEMA_VERSION}`,
    );
  }

  const run = value["run"];
  if (!isRecord(run)) throw new InputError(`${reportPath}: missing or invalid "run" object`);
  const input = run["input"];
  if (!isRecord(input)) throw new InputError(`${reportPath}: missing or invalid "run.input" object`);
  const manifestSha256 = readSha256(input["manifestSha256"], `${reportPath}: run.input.manifestSha256`);

  const outcome = value["outcome"];
  if (!isRecord(outcome)) throw new InputError(`${reportPath}: missing or invalid "outcome" object`);
  const completeness = outcome["completeness"];
  const code = outcome["exitCode"];
  if (completeness === "invalid" || code === ExitCode.Invalid) {
    throw new InputError(`${reportPath}: cannot annotate an invalid run`);
  }
  const completedRun = code === ExitCode.Complete || code === ExitCode.BelowThreshold;
  const complete = completeness === "complete" && completedRun;
  const partial = completeness === "partial" && (code === ExitCode.Partial || code === ExitCode.Interrupted);

  const rawMutants = value["mutants"];
  if (!Array.isArray(rawMutants)) throw new InputError(`${reportPath}: missing or invalid "mutants" array`);
  const mutants: AnnotatedMutant[] = [];
  for (let i = 0; i < rawMutants.length; i++) {
    mutants.push(parseMutant(rawMutants[i], `${reportPath}: mutants[${i}]`));
  }

  const rebuilt = completeness === "partial" && completedRun
    && rawMutants.every(hasConsistentVerdict) && matchesReassessment(outcome, mutants);
  if (!complete && !partial && !rebuilt) throw new InputError(`${reportPath}: missing or inconsistent final outcome`);

  return { manifestSha256, mutants };
}

// A lost verdict returns a selected mutant to Pending. Ignored mutants keep their planned state.
function hasConsistentVerdict(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value["files"])) return false;
  const verdict = value["files"]["verdict"];
  if (value["state"] === "Ignored") return value["selected"] === false;
  if (value["selected"] !== true) return false;
  return value["state"] === "Pending" ? verdict === null : typeof verdict === "string" && verdict.length > 0;
}

function matchesReassessment(outcome: Record<string, unknown>, mutants: readonly AnnotatedMutant[]): boolean {
  if (outcome["interrupted"] !== false || outcome["threshold"] !== null) return false;
  const { counts, missing, score } = assess({ kind: "finished" }, mutants.map((m) => m.state));
  if (missing === 0 || missing !== counts.Pending) return false;
  if (outcome["missing"] !== missing || !isDeepStrictEqual(outcome["counts"], counts)) return false;
  const reported = outcome["score"];
  return score.kind === "n/a" ? isRecord(reported) && reported["kind"] === "n/a" : isDeepStrictEqual(reported, score);
}

function parseMutant(value: unknown, label: string): AnnotatedMutant {
  if (!isRecord(value)) throw new InputError(`${label}: expected an object`);
  const id = readNonEmptyString(value["id"], `${label}.id`);
  const file = readNonEmptyString(value["file"], `${label}.file`);

  const location = value["location"];
  if (!isRecord(location)) throw new InputError(`${label}.location: expected an object`);
  const line = readPositiveInteger(location["line"], `${label}.location.line`);
  const column = readPositiveInteger(location["column"], `${label}.location.column`);

  const original = readString(value["original"], `${label}.original`);
  const replacement = readString(value["replacement"], `${label}.replacement`);
  const state = readMutantState(value["state"], `${label}.state`);
  const change = parseSourceChange(value["change"], `${label}.change`);

  return { id, file, location: { line, column }, original, replacement, state, change };
}

function parseSourceChange(value: unknown, label: string): { readonly line: number; readonly before: string } | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new InputError(`${label}: expected an object or null`);
  const line = readPositiveInteger(value["line"], `${label}.line`);
  const before = readString(value["before"], `${label}.before`);
  return { line, before };
}

type VerifiedManifestEntry = { readonly path: string; readonly sha256: string; readonly size: number };

type VerifiedManifest = {
  readonly files: readonly VerifiedManifestEntry[];
  readonly buildSupport: readonly VerifiedManifestEntry[];
};

function parseManifest(value: unknown, manifestPath: string): VerifiedManifest {
  if (!isRecord(value)) throw new InputError(`${manifestPath}: expected a JSON object`);
  if (value["manifestVersion"] !== 1) {
    throw new InputError(`${manifestPath}: unsupported manifestVersion (${String(value["manifestVersion"])}); expected 1`);
  }
  return {
    files: parseManifestEntryList(value["files"], manifestPath, "files"),
    buildSupport:
      value["buildSupport"] === undefined ? [] : parseManifestEntryList(value["buildSupport"], manifestPath, "buildSupport"),
  };
}

function parseManifestEntryList(
  rawList: unknown,
  manifestPath: string,
  field: string,
): readonly VerifiedManifestEntry[] {
  if (!Array.isArray(rawList)) throw new InputError(`${manifestPath}: missing or invalid "${field}" array`);

  const entries: VerifiedManifestEntry[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    const label = `${manifestPath}: ${field}[${i}]`;
    if (!isRecord(item)) throw new InputError(`${label}: expected an object`);
    const path = readNonEmptyString(item["path"], `${label}.path`);
    if (posix.isAbsolute(path) || path.split("/").includes("..")) {
      throw new InputError(`${label}.path: invalid relative path "${path}"`);
    }
    const sha256 = readSha256(item["sha256"], `${label}.sha256`);
    const size = readNonNegativeInteger(item["size"], `${label}.size`);
    entries.push({ path, sha256, size });
  }
  return entries;
}

function splitSourceLines(text: string): readonly string[] {
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized === "") return [];
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

async function resolveRealPath(path: string, kind: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InputError(`cannot read ${kind} ${path}: ${detail}`);
  }
}

async function readUtf8(path: string, kind: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InputError(`cannot read ${kind} ${path}: ${detail}`);
  }
}

async function readBytes(path: string, kind: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InputError(`cannot read ${kind} ${path}: ${detail}`);
  }
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError(`${path}: invalid JSON`);
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function gitBlobSha1Hex(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new InputError(`${label}: expected a string`);
  return value;
}

function readNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new InputError(`${label}: expected a non-empty string`);
  return value;
}

function readSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new InputError(`${label}: expected a 64-character lowercase hex SHA-256`);
  }
  return value;
}

function readPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new InputError(`${label}: expected a positive integer`);
  }
  return value;
}

function readNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new InputError(`${label}: expected a non-negative integer`);
  }
  return value;
}

function readMutantState(value: unknown, label: string): MutantState {
  const state = MUTANT_STATES.find((candidate) => candidate === value);
  if (state === undefined) throw new InputError(`${label}: unknown mutant state "${String(value)}"`);
  return state;
}
