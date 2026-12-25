import type { ReportOutcome } from "./model.ts";

export const inlineSource = (source: string): string => source.replace(/[\r\n\u2028\u2029]\s*/g, " ");

// Score truncated to two decimal places from integers: 79.999% does not look like 80%, and a floating-point rounding
// error does not show 57.99% for an exact 58%, which meets threshold 58.
export const scorePercent = (detected: number, evaluated: number): string =>
  `${(Math.floor((detected * 10_000) / evaluated) / 100).toFixed(2)}%`;

export const formatPercent = (percent: number): string => `${percent.toFixed(2)}%`;

export function scoreLine({ completeness, score, missing }: ReportOutcome): string {
  if (completeness === "invalid") return "Mutation score: N/A, an invalid run has no binding score (the data stays as diagnostics)";
  if (score.kind === "n/a") return `Mutation score: N/A (${score.reason})`;
  const value = `${scorePercent(score.detected, score.evaluated)} (detected ${score.detected} of ${score.evaluated} assessed)`;
  if (score.binding) return `Mutation score: ${value}`;
  return `Provisional mutation score, for the assessed subset only: ${value}; undecided ${missing}`;
}

// Short score for the heading: the number, the number marked provisional for a partial assessment, or N/A.
export function scoreHeadline({ completeness, score }: ReportOutcome): string {
  if (completeness === "invalid" || score.kind === "n/a") return "N/A";
  const value = scorePercent(score.detected, score.evaluated);
  return score.binding ? value : `${value} (provisional)`;
}

export const COMPLETENESS_LABEL = { complete: "complete", partial: "partial", invalid: "invalid (invalid run)" } as const;

// 3412 -> "3.4 s". SDK process times are in seconds with one decimal place.
export const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
