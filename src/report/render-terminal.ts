import { MUTANT_STATES } from "../run/results.ts";
import { COMPLETENESS_LABEL, formatPercent, inlineSource, scoreLine } from "./format.ts";
import type { RunReport } from "./model.ts";
import { PLAIN, type Style } from "./style.ts";

export type SummaryPaths = {
  readonly runDir: string;
  // Report files written by this call, relative to the run directory.
  readonly files: readonly string[];
};

// Summary from the report model: the same text after `run` and after `report`. Location is file:line:column, both
// values from 1, column in UTF-16 units.
export function renderSummary(report: RunReport, paths: SummaryPaths, style: Style = PLAIN): string {
  const { outcome, totals, attempts } = report;
  const lines = [
    "",
    `${style.heading(`Assessment ${COMPLETENESS_LABEL[outcome.completeness]}`)}: ${outcome.reason}`,
    `States: ${MUTANT_STATES.map((state) => `${style.state(state, state)} ${outcome.counts[state]}`).join(", ")}`,
    `Mutants: found ${totals.found}, excluded ${totals.excluded}, selected ${totals.selected}, over limit ${outcome.counts["NotRun(limit)"]}`,
    `Run: started ${totals.started}, decided ${totals.decided}, not executed ${totals.notExecuted}; ` +
      `attempts ${attempts.total} (mutants ${attempts.mutants}, baseline ${attempts.baseline}, control baselines ${attempts.controlBaseline})`,
    scoreLine(outcome),
    ...(outcome.threshold === null ? [] : [`Threshold ${formatPercent(outcome.threshold.percent)}: ${outcome.threshold.met ? "met" : "not met"}`]),
    ...detectingLines(report),
    ...survivedLines(report, style),
    "Location: file:line:column, counted from 1, column in UTF-16 units.",
    ...interruptionLines(report, paths),
    ...pathLines(paths),
  ];
  return `${lines.join("\n")}\n`;
}

function detectingLines(report: RunReport): readonly string[] {
  if (report.detectingTests.length === 0) return [];
  return [`Detecting tests: ${report.detectingTests.map((test) => `${test.name} (${test.mutants})`).join(", ")}`];
}

function survivedLines(report: RunReport, style: Style): readonly string[] {
  if (report.survived.length === 0) return [];
  const items = report.survived.map(
    (entry, index) => `  ${index + 1}. ${entry.file}:${entry.line}:${entry.column}  ${inlineSource(entry.original)} → ${entry.replacement}  [${entry.id.slice(0, 12)}]`,
  );
  return [
    `${style.state("Survived", `Tests to add (Survived ${report.survived.length})`)}, files with the most undetected changes first:`,
    ...items,
  ];
}

function interruptionLines(report: RunReport, paths: SummaryPaths): readonly string[] {
  if (report.interrupt === null || !report.outcome.interrupted) return [];
  return [
    "",
    `Interrupted by signal ${report.interrupt.signal}. Evidence of started attempts stays in ${paths.runDir}.`,
    `Mutants without a result (Pending): ${report.outcome.counts.Pending}.`,
  ];
}

function pathLines(paths: SummaryPaths): readonly string[] {
  const files = paths.files.map((file) => `${file.replace(/^report\./, "")} ${paths.runDir}/${file}`);
  return [...(files.length === 0 ? [] : [`Reports: ${files.join("; ")}`]), `Evidence: ${paths.runDir}`];
}
