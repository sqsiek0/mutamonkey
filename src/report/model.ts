import type { InterruptRecord } from "../run/interruption.ts";
import type { Completeness, MutantState, Score, StateCounts, ThresholdCheck } from "../run/results.ts";

// One report model. The terminal, report.json and report.html are built from it, and it from the run directory alone.
// No path is absolute and no field depends on the invocation or the generation time. Path bases are in docs/report.md:
// attempt references of a mutant are relative to its directory, source files to the project, the rest to the run directory.

export const REPORT_SCHEMA_VERSION = 1;

export type LogLinks = {
  readonly compileStdout: string | null;
  readonly compileStderr: string | null;
  readonly testsStdout: string | null;
  readonly testsStderr: string | null;
  readonly simulatorStdout: string | null;
  readonly simulatorStderr: string | null;
};

// An attempt (baseline, control baseline or mutant attempt). Durations are process times from compile.json and tests.json.
export type AttemptReport = {
  readonly dir: string;
  readonly retryOf: { readonly attempt: string; readonly reason: string } | null;
  readonly durationMs: number | null;
  readonly compile: { readonly termination: string; readonly exitCode: number | null } | null;
  readonly tests: { readonly kind: string; readonly termination: string | null; readonly exitCode: number | null } | null;
  readonly logs: LogLinks;
};

export type TestFailure = { readonly name: string; readonly status: string; readonly messages: readonly string[] };

// Full changed lines joined by LF, without a trailing line ending. The first line is numbered from 1.
export type SourceChange = {
  readonly line: number;
  readonly before: string;
  readonly after: string;
  readonly contextBefore: readonly string[];
  readonly contextAfter: readonly string[];
};

export type MutantReport = {
  readonly id: string;
  readonly dir: string;
  readonly operators: readonly string[];
  readonly groups: readonly string[];
  readonly file: string;
  readonly location: { readonly line: number; readonly column: number; readonly columnUnit: "utf-16" };
  readonly original: string;
  readonly replacement: string;
  readonly change: SourceChange | null;
  // Selected for attempts by the planner (disposition Pending), regardless of the result.
  readonly selected: boolean;
  readonly state: MutantState;
  readonly reason: string;
  readonly detectedBy: readonly string[];
  readonly failedTests: readonly TestFailure[];
  // Main evidence of the result: test client stdout (Killed and other test results) or the compiler log (CompileError).
  readonly transcript: string | null;
  readonly interruptedBy: string | null;
  readonly timeoutCheck: { readonly triggeredBy: string; readonly retry: string; readonly controlBaseline: string } | null;
  readonly attempts: readonly AttemptReport[];
  readonly files: { readonly mutant: string; readonly verdict: string | null };
};

export type FileReport = {
  readonly path: string;
  readonly counts: StateCounts;
  readonly mutants: readonly string[];
};

export type SurvivedEntry = {
  readonly id: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly original: string;
  readonly replacement: string;
};

// started: a selected mutant with at least one attempt. decided: a selected mutant with a deciding state (not Pending,
// RuntimeError or Inconclusive). notExecuted: NotRun(limit) and selected ones without any attempt.
export type MutantTotals = {
  readonly found: number;
  readonly excluded: number;
  readonly selected: number;
  readonly started: number;
  readonly decided: number;
  readonly notExecuted: number;
};

export type AttemptTotals = {
  readonly total: number;
  readonly mutants: number;
  readonly baseline: number;
  readonly controlBaseline: number;
};

export type ReportOutcome = {
  // null when the run did not record a final result.
  readonly exitCode: number | null;
  readonly completeness: Completeness;
  readonly reason: string;
  readonly counts: StateCounts;
  readonly missing: number;
  readonly score: Score;
  readonly threshold: ThresholdCheck | null;
  readonly interrupted: boolean;
};

export type RunReport = {
  readonly reportSchemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly tool: { readonly name: string; readonly version: string };
  readonly node: string;
  readonly run: {
    readonly startedAt: string;
    readonly finishedAt: string | null;
    readonly sdkVersion: string;
    readonly device: string;
    readonly compile: unknown;
    readonly config: { readonly sha256: string | null; readonly identity: string; readonly identitySchema: string };
    readonly limit: number | null;
    readonly timeoutsMs: unknown;
    readonly input: { readonly manifestSha256: string };
    readonly mutantIdSchema: string;
    readonly catalogue: { readonly version: string; readonly sha256: string };
    readonly rules: unknown;
  };
  readonly outcome: ReportOutcome;
  readonly interrupt: InterruptRecord | null;
  readonly plan: {
    readonly selectionOrder: string;
    readonly exclusions: readonly unknown[];
    readonly warnings: readonly unknown[];
  } | null;
  readonly totals: MutantTotals;
  readonly attempts: AttemptTotals;
  readonly baseline: {
    readonly attempt: string;
    readonly valid: boolean;
    readonly expectedTests: readonly string[];
    readonly reason: string | null;
    readonly durationMs: number | null;
    readonly logs: LogLinks;
  } | null;
  readonly controlBaselines: readonly {
    readonly attempt: string;
    readonly triggeredBy: { readonly mutant: string; readonly attempt: string };
    readonly passed: boolean | null;
    readonly durationMs: number | null;
  }[];
  readonly detectingTests: readonly { readonly name: string; readonly mutants: number }[];
  readonly survived: readonly SurvivedEntry[];
  readonly files: readonly FileReport[];
  readonly mutants: readonly MutantReport[];
};
