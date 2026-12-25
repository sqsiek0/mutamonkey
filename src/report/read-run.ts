import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "../errors.ts";
import { INPUT_DIR } from "../input-image.ts";
import { readSourceText } from "../mutation/source-text.ts";
import type { MutationPlan } from "../plan.ts";
import type { PlannedMutant } from "../mutation/selection.ts";
import type { RunRecord } from "../run/run-study.ts";
import { assess, countStates, MUTANT_STATES, STATE_ROLES, type MutantState } from "../run/results.ts";
import type { VerdictRecord } from "../run/verdict-record.ts";
import {
  REPORT_SCHEMA_VERSION,
  type AttemptReport,
  type FileReport,
  type LogLinks,
  type MutantReport,
  type ReportOutcome,
  type RunReport,
  type SourceChange,
  type SurvivedEntry,
  type TestFailure,
} from "./model.ts";

const RUN_FILE = "run.json";
const PLAN_FILE = "plan.json";
const CONTEXT_LINES = 2;

// `report` reads run.json as text, so it can tell whether the file changed while it wrote the reports.
export async function readRunText(runDir: string): Promise<string> {
  return readText(join(runDir, RUN_FILE), runDir);
}

export function parseRunRecord(runDir: string, text: string): RunRecord {
  return parseJson<RunRecord>(join(runDir, RUN_FILE), text);
}

// The report from run.json content and the other run directory files: plan.json, the input image, mutants/*, baseline/
// and control-baseline/. `run` builds its reports from the record it is about to write, `report` from the run.json text
// it read. It does not reach the SDK, project or config, so the report can be rebuilt on another machine. report.json
// and report.html lie in the same directory but are not inputs.
export async function buildRunReport(runDir: string, record: RunRecord): Promise<RunReport> {
  if (record.runSchemaVersion !== 1) {
    throw new InputError(`${runDir}: unsupported run.json version (${String(record.runSchemaVersion)})`);
  }
  const plan = existsSync(join(runDir, PLAN_FILE)) ? await readJsonFile<MutationPlan>(join(runDir, PLAN_FILE), runDir) : null;
  const sources = new Map<string, string | null>();
  const mutants: MutantReport[] = [];
  for (const entry of record.mutants) mutants.push(await readMutant(runDir, entry.dir, sources));

  const baselineAttempts = await attemptDirs(runDir, "baseline/attempts");
  const controlAttempts = await attemptDirs(runDir, "control-baseline/attempts");
  const mutantAttempts = mutants.reduce((sum, mutant) => sum + mutant.attempts.length, 0);

  const states = mutants.map((mutant) => mutant.state);
  const outcome = reportOutcome(record, states);
  return {
    reportSchemaVersion: REPORT_SCHEMA_VERSION,
    tool: record.tool,
    node: record.node,
    run: {
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      sdkVersion: record.sdkVersion,
      device: record.device,
      compile: record.compile,
      config: { sha256: record.config.sha256, identity: record.config.identity, identitySchema: record.config.identitySchema },
      limit: record.limit,
      timeoutsMs: record.timeoutsMs,
      input: record.input,
      mutantIdSchema: record.mutantIdSchema,
      catalogue: record.catalogue,
      rules: record.rules,
    },
    outcome,
    interrupt: record.interrupt,
    plan: plan === null ? null : { selectionOrder: plan.selectionOrder, exclusions: plan.exclusions, warnings: plan.warnings },
    totals: totals(record, mutants),
    attempts: {
      total: baselineAttempts.length + controlAttempts.length + mutantAttempts,
      mutants: mutantAttempts,
      baseline: baselineAttempts.length,
      controlBaseline: controlAttempts.length,
    },
    baseline: record.baseline === null ? null : await baselineReport(runDir, record.baseline),
    controlBaselines: await Promise.all(
      record.controlBaselines.map(async (control) => ({ ...control, durationMs: (await readAttempt(runDir, control.attempt)).durationMs })),
    ),
    detectingTests: detectingTests(mutants),
    survived: survivedByPriority(mutants),
    files: fileReports(plan, mutants),
    mutants,
  };
}

async function readJsonFile<T>(path: string, runDir: string): Promise<T> {
  return parseJson<T>(path, await readText(path, runDir));
}

async function readText(path: string, runDir: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new InputError(`${runDir}: not a run directory (missing file ${path.slice(runDir.length + 1)})`);
  }
}

function parseJson<T>(path: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new InputError(`${path}: invalid JSON`);
  }
}

async function readMutant(runDir: string, dir: string, sources: Map<string, string | null>): Promise<MutantReport> {
  const mutant = await readJsonFile<PlannedMutant>(join(runDir, dir, "mutant.json"), runDir);
  const verdictPath = join(runDir, dir, "verdict.json");
  const verdict = existsSync(verdictPath) ? await readJsonFile<VerdictRecord>(verdictPath, runDir) : null;
  const attempts = await Promise.all((await attemptDirs(runDir, `${dir}/attempts`)).map((name) => readAttempt(runDir, `${dir}/attempts/${name}`)));
  const killed = verdict?.state === "Killed" ? verdict : null;
  const selected = mutant.disposition.state === "Pending";
  const state = verdict?.state ?? mutant.disposition.state;
  const reason = verdict?.reason ?? "verdict.json is missing. The report uses the planned state.";
  return {
    id: mutant.id,
    dir,
    operators: [...new Set(mutant.origins.map((origin) => origin.operator))],
    groups: [...new Set(mutant.origins.map((origin) => origin.group))],
    file: mutant.edit.path,
    location: { line: mutant.location.line, column: mutant.location.column, columnUnit: mutant.location.columnUnit },
    original: mutant.edit.original,
    replacement: mutant.edit.replacement,
    change: await sourceChange(runDir, mutant, sources),
    selected,
    state,
    reason,
    detectedBy: killed?.detectedBy ?? [],
    failedTests: killed?.failedTests.map((test): TestFailure => ({ name: test.name, status: test.status, messages: test.messages })) ?? [],
    transcript: killed !== null ? `${dir}/${killed.transcript}` : primaryLog(attempts.at(-1)),
    interruptedBy: verdict !== null && "interruptedBy" in verdict ? (verdict.interruptedBy ?? null) : null,
    timeoutCheck: verdict?.timeoutCheck ?? null,
    attempts,
    files: { mutant: `${dir}/mutant.json`, verdict: verdict === null ? null : `${dir}/verdict.json` },
  };
}

// The log that explains a result without tests: the client transcript, or compiler diagnostics when there were no tests.
function primaryLog(attempt: AttemptReport | undefined): string | null {
  if (attempt === undefined) return null;
  const { logs } = attempt;
  return logs.testsStdout ?? logs.compileStderr ?? logs.compileStdout;
}

async function sourceChange(runDir: string, mutant: PlannedMutant, sources: Map<string, string | null>): Promise<SourceChange | null> {
  const { path, start, end, original, replacement } = mutant.edit;
  if (!sources.has(path)) {
    const bytes = await readFile(join(runDir, INPUT_DIR, path)).catch(() => null);
    sources.set(path, bytes === null ? null : (readSourceText(path, bytes)?.text ?? null));
  }
  const text = sources.get(path) ?? null;
  if (text === null || text.slice(start, end) !== original) return null;
  const lineStart = start - (mutant.location.column - 1);
  const nextBreak = text.indexOf("\n", end);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  const lines = text.split("\n");
  const index = mutant.location.line - 1;
  const afterIndex = index + original.split("\n").length;
  return {
    line: mutant.location.line,
    before: text.slice(lineStart, lineEnd),
    after: text.slice(lineStart, start) + replacement + text.slice(end, lineEnd),
    contextBefore: lines.slice(Math.max(0, index - CONTEXT_LINES), index),
    contextAfter: lines.slice(afterIndex, afterIndex + CONTEXT_LINES),
  };
}

// Attempt numbers in ascending numeric order (after 9999 names have more digits). No directory means no attempts.
async function attemptDirs(runDir: string, relative: string): Promise<readonly string[]> {
  const names = await readdir(join(runDir, relative)).catch(() => [] as string[]);
  return names.filter((name) => /^\d+$/.test(name)).toSorted((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
}

type ProcessJson = { readonly termination: string; readonly exitCode: number | null; readonly durationMs: number };

async function readAttempt(runDir: string, relative: string): Promise<AttemptReport> {
  const dir = join(runDir, relative);
  const attempt = await optionalJson<{ purpose?: { retryOf?: { attempt: string; reason: string } | null } }>(join(dir, "attempt.json"));
  const compile = await optionalJson<{ kind?: string; process?: ProcessJson }>(join(dir, "compile.json"));
  const tests = await optionalJson<{ kind: string; process?: ProcessJson }>(join(dir, "tests.json"));
  const durations = [compile?.process?.durationMs, tests?.process?.durationMs].filter((ms): ms is number => typeof ms === "number");
  return {
    dir: relative,
    retryOf: attempt?.purpose?.retryOf ?? null,
    durationMs: durations.length === 0 ? null : durations.reduce((sum, ms) => sum + ms, 0),
    compile: compile?.process === undefined ? null : { termination: compile.process.termination, exitCode: compile.process.exitCode },
    tests: tests === null ? null : { kind: tests.kind, termination: tests.process?.termination ?? null, exitCode: tests.process?.exitCode ?? null },
    logs: logLinks(runDir, relative),
  };
}

const optionalJson = async <T>(path: string): Promise<T | null> => {
  const text = await readFile(path, "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as T);
};

// Only logs that exist and have content: an empty stderr is not evidence worth linking to.
function logLinks(runDir: string, relative: string): LogLinks {
  const link = (name: string): string | null => {
    const path = join(runDir, relative, name);
    return existsSync(path) && statSync(path).size > 0 ? `${relative}/${name}` : null;
  };
  return {
    compileStdout: link("compile.stdout.log"),
    compileStderr: link("compile.stderr.log"),
    testsStdout: link("tests.stdout.log"),
    testsStderr: link("tests.stderr.log"),
    simulatorStdout: link("simulator.stdout.log"),
    simulatorStderr: link("simulator.stderr.log"),
  };
}

async function baselineReport(runDir: string, baseline: NonNullable<RunRecord["baseline"]>): Promise<NonNullable<RunReport["baseline"]>> {
  const attempt = await readAttempt(runDir, baseline.attempt);
  return {
    attempt: baseline.attempt,
    valid: baseline.valid,
    expectedTests: baseline.valid ? baseline.expectedTests : [],
    reason: baseline.valid ? null : baseline.reason,
    durationMs: attempt.durationMs,
    logs: attempt.logs,
  };
}

// The exit code belongs to the original run. Its assessment applies only while the verdicts still support it.
function reportOutcome(record: RunRecord, states: readonly MutantState[]): ReportOutcome {
  const { outcome } = record;
  if (outcome !== null && outcome.completeness !== null && outcome.counts !== null && outcome.score !== null && outcome.missing !== null) {
    const { exitCode, completeness, reason, counts, missing, score, threshold, interrupted } = outcome;
    const observed = countStates(states);
    if (MUTANT_STATES.every((state) => observed[state] === counts[state])) {
      return { exitCode, completeness, reason, counts, missing, score, threshold, interrupted };
    }
    // As with an unfinished run, inconsistent evidence can only support a provisional score.
    const assessment = assess(completeness === "invalid"
      ? { kind: "invalid", reason }
      : { kind: "interrupted", reason: "the available verdicts differ from the recorded assessment" }, states);
    return { exitCode, ...assessment, threshold: null, interrupted };
  }
  const why = outcome === null ? "the run did not record a final result" : `the run ended with an error (code ${outcome.exitCode}): ${outcome.reason}`;
  const assessment = assess({ kind: "interrupted", reason: why }, states);
  return {
    exitCode: outcome?.exitCode ?? null,
    completeness: assessment.completeness,
    reason: assessment.reason,
    counts: assessment.counts,
    missing: assessment.missing,
    score: assessment.score,
    threshold: null,
    interrupted: false,
  };
}

function totals(record: RunRecord, mutants: readonly MutantReport[]): RunReport["totals"] {
  const selected = mutants.filter((mutant) => mutant.selected);
  const excluded = mutants.filter((mutant) => mutant.state === "Ignored").length;
  return {
    found: record.selection?.found ?? mutants.length,
    excluded: record.selection?.ignored ?? excluded,
    selected: record.selection?.selected ?? selected.length,
    started: selected.filter((mutant) => mutant.attempts.length > 0).length,
    decided: selected.filter((mutant) => STATE_ROLES[mutant.state].assessed).length,
    notExecuted: mutants.filter((mutant) => mutant.state === "NotRun(limit)").length + selected.filter((mutant) => mutant.attempts.length === 0).length,
  };
}

function detectingTests(mutants: readonly MutantReport[]): RunReport["detectingTests"] {
  const counts = new Map<string, number>();
  for (const mutant of mutants) for (const name of mutant.detectedBy) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, killed]) => ({ name, mutants: killed }))
    .toSorted((a, b) => b.mutants - a.mutants || (a.name < b.name ? -1 : 1));
}

// Files with the most undetected mutants come first: missing tests cost the most there. Within a file, by line.
function survivedByPriority(mutants: readonly MutantReport[]): readonly SurvivedEntry[] {
  const survived = mutants.filter((mutant) => mutant.state === "Survived");
  const perFile = new Map<string, number>();
  for (const mutant of survived) perFile.set(mutant.file, (perFile.get(mutant.file) ?? 0) + 1);
  return survived
    .toSorted(
      (a, b) =>
        (perFile.get(b.file) ?? 0) - (perFile.get(a.file) ?? 0) ||
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
        a.location.line - b.location.line ||
        a.location.column - b.location.column,
    )
    .map((mutant) => ({
      id: mutant.id,
      file: mutant.file,
      line: mutant.location.line,
      column: mutant.location.column,
      original: mutant.original,
      replacement: mutant.replacement,
    }));
}

// Mutable files from the plan, also without mutants, and every file that has a mutant.
function fileReports(plan: MutationPlan | null, mutants: readonly MutantReport[]): readonly FileReport[] {
  const paths = new Set([...(plan?.files.filter((file) => file.role === "mutable").map((file) => file.path) ?? []), ...mutants.map((mutant) => mutant.file)]);
  return [...paths]
    .toSorted()
    .map((path) => {
      const own = mutants.filter((mutant) => mutant.file === path);
      const counts = Object.fromEntries(MUTANT_STATES.map((state) => [state, own.filter((mutant) => mutant.state === state).length])) as FileReport["counts"];
      return { path, counts, mutants: own.map((mutant) => mutant.id) };
    });
}
