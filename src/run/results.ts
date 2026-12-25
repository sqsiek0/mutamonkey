import { ExitCode } from "../exit-codes.ts";

// The C2 results model as one table: state → part in the score → effect on completeness. The exit code follows from the
// assessment (exitCodeOf), so no other module decides completeness or the exit code from individual states.

export const MUTANT_STATES = [
  "Killed",
  "Survived",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Inconclusive",
  "Pending",
  "NotRun(limit)",
  "Ignored",
] as const;

export type MutantState = (typeof MUTANT_STATES)[number];

type StateRole = {
  // detected and undetected form the score denominator; outside counts in neither numerator nor denominator.
  readonly score: "detected" | "undetected" | "outside";
  // false: an undecided mutant, which makes the assessment partial.
  readonly assessed: boolean;
};

export const STATE_ROLES = {
  Killed: { score: "detected", assessed: true },
  Survived: { score: "undetected", assessed: true },
  Timeout: { score: "detected", assessed: true },
  CompileError: { score: "outside", assessed: true },
  RuntimeError: { score: "outside", assessed: false },
  Inconclusive: { score: "outside", assessed: false },
  Pending: { score: "outside", assessed: false },
  "NotRun(limit)": { score: "outside", assessed: false },
  Ignored: { score: "outside", assessed: true },
} as const satisfies Record<MutantState, StateRole>;

export type StateCounts = Readonly<Record<MutantState, number>>;

export type Completeness = "complete" | "partial" | "invalid";

// binding: false for a partial assessment, because the score describes only the assessed subset (provisional).
export type Score =
  | { readonly kind: "percent"; readonly percent: number; readonly detected: number; readonly evaluated: number; readonly binding: boolean }
  | { readonly kind: "n/a"; readonly reason: string };

// How the study ended, independently of mutant states. An invalid run has no binding score.
// Interruption by a signal (code 130) leaves mutants Pending and gives a partial assessment, but does not invalidate the run.
export type Termination =
  | { readonly kind: "finished" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "interrupted"; readonly reason: string };

export type Assessment = {
  readonly completeness: Completeness;
  readonly counts: StateCounts;
  // Undecided mutants: RuntimeError, Inconclusive, Pending and NotRun(limit).
  readonly missing: number;
  readonly score: Score;
  readonly reason: string;
  // true: the run was interrupted by a signal. The exit code is then 130 regardless of the threshold.
  readonly interrupted: boolean;
};

export type ThresholdCheck = { readonly percent: number; readonly met: boolean };

// One state per mutant, so attempt retries do not change the counts.
export function countStates(states: readonly MutantState[]): StateCounts {
  const counts = Object.fromEntries(MUTANT_STATES.map((state) => [state, 0])) as Record<MutantState, number>;
  for (const state of states) counts[state]++;
  return counts;
}

export function assess(termination: Termination, states: readonly MutantState[]): Assessment {
  const counts = countStates(states);
  const missingStates = MUTANT_STATES.filter((state) => !STATE_ROLES[state].assessed && counts[state] > 0);
  const missing = missingStates.reduce((sum, state) => sum + counts[state], 0);
  if (termination.kind === "invalid") {
    const score: Score = { kind: "n/a", reason: termination.reason };
    return { completeness: "invalid", counts, missing, score, reason: termination.reason, interrupted: false };
  }
  const interrupted = termination.kind === "interrupted";
  // An interruption is partial even without Pending (e.g. an interrupted baseline with an empty selection): the result is not full.
  const completeness = missing === 0 && !interrupted ? "complete" : "partial";
  const reason = interrupted
    ? termination.reason
    : completeness === "complete"
      ? "all mutants decided"
      : `undecided mutants: ${missingStates.map((state) => `${state} ${counts[state]}`).join(", ")}`;
  return { completeness, counts, missing, score: scoreOf(counts, states.length, completeness === "complete"), reason, interrupted };
}

function scoreOf(counts: StateCounts, total: number, binding: boolean): Score {
  const detected = sumWhere(counts, "detected");
  const evaluated = detected + sumWhere(counts, "undetected");
  if (evaluated === 0) {
    const reason =
      total === 0
        ? "no mutants in scope"
        : "no mutant is Killed, Survived or Timeout, so there is nothing to assess (assessed = 0)";
    return { kind: "n/a", reason };
  }
  // Multiply before dividing: 29 / 50 × 100 gives 57.99999999999999, while 29 × 100 / 50 gives exactly 58.
  return { kind: "percent", percent: (detected * 100) / evaluated, detected, evaluated, binding };
}

const sumWhere = (counts: StateCounts, role: StateRole["score"]): number =>
  MUTANT_STATES.filter((state) => STATE_ROLES[state].score === role).reduce((sum, state) => sum + counts[state], 0);

// The threshold is compared only with a binding score. A complete assessment without a score (N/A) does not meet a set
// threshold: code 0 would mean "threshold met" in CI, and there is no number that met it.
export function thresholdCheck(assessment: Assessment, thresholdPercent: number | null): ThresholdCheck | null {
  if (thresholdPercent === null || assessment.completeness !== "complete") return null;
  const { score } = assessment;
  // No division: a score equal to the threshold meets it even when detected / evaluated × 100 has a rounding error.
  const met = score.kind === "percent" && score.detected * 100 >= thresholdPercent * score.evaluated;
  return { percent: thresholdPercent, met };
}

export function exitCodeOf(assessment: Assessment, threshold: ThresholdCheck | null): ExitCode {
  if (assessment.interrupted) return ExitCode.Interrupted;
  switch (assessment.completeness) {
    case "invalid":
      return ExitCode.Invalid;
    case "partial":
      return ExitCode.Partial;
    case "complete":
      return threshold === null || threshold.met ? ExitCode.Complete : ExitCode.BelowThreshold;
  }
}
