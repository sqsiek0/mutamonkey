import type { Mutant } from "../mutation/planner.ts";
import type { MutationPlan } from "../plan.ts";
import { inlineSource, seconds } from "../report/format.ts";
import { PLAIN, type Style } from "../report/style.ts";
import type { Verdict } from "./classify.ts";
import type { BuildSettings } from "./attempt.ts";
import type { UntriedResult } from "./verdict-record.ts";

// `run` progress in the terminal: stages, each mutant's result, retries and a waiting notice.
// Location is file:line:column, both values from 1, column in UTF-16 units.

export function renderStage(name: string, detail: string | null = null, style: Style = PLAIN): string {
  return `${style.heading(`Stage: ${name}`)}${detail === null ? "" : `: ${detail}`}\n`;
}

export function renderHeader(runDir: string, plan: MutationPlan): string {
  const { counts, limit } = plan;
  const limited = limit === null ? "" : `, over limit ${counts.notRun} (limit ${limit})`;
  return (
    [
      `Run directory: ${runDir}`,
      `Mutants: ${counts.found}`,
      `  found ${counts.found}, excluded ${counts.ignored}, selected ${counts.selected}${limited}`,
    ].join("\n") + "\n"
  );
}

export function renderBaseline(expectedTests: readonly string[], elapsedMs: number): string {
  return `Baseline: passes, tests (${expectedTests.length}): ${expectedTests.join(", ")} (${seconds(elapsedMs)})\n`;
}

export function renderBaselineTimeoutWarning(testMs: number, limitMs: number): string {
  return (
    `mutamonkey: warning: baseline tests took ${seconds(testMs)}, which is over half of the ${seconds(limitMs)} test timeout; ` +
    "machine load may cause false Timeout verdicts. Raise --timeout-test or timeouts.test in config.\n"
  );
}

export type MutantTiming = { readonly elapsedMs: number; readonly attempts: number };

export function renderMutant(
  index: number,
  total: number,
  mutant: Mutant,
  verdict: Verdict | UntriedResult,
  timing: MutantTiming,
  style: Style = PLAIN,
): string {
  const { edit, location } = mutant;
  const operators = [...new Set(mutant.origins.map((origin) => origin.operator))].join("+");
  return (
    `[${index}/${total}] ${mutant.dir}  ${operators}  ${edit.path}:${location.line}:${location.column}  ` +
    `${inlineSource(edit.original)} → ${edit.replacement}  ${style.state(verdict.state, verdict.state)}: ${verdict.reason}  ` +
    `(${seconds(timing.elapsedMs)}, attempts ${timing.attempts})\n`
  );
}

// Retry after a suspected timeout: the stage, the attempt that triggered it, its duration and the reason.
export function renderRetry(mutant: Mutant, suspect: string, reason: string, elapsedMs: number | null, style: Style = PLAIN): string {
  const took = elapsedMs === null ? "" : ` after ${seconds(elapsedMs)}`;
  return `      ${style.heading("Stage: retry")} ${mutant.dir}: ${suspect}${took}, ${reason}. Retrying in a fresh session, then the control baseline\n`;
}

export function renderControl(attempt: string, passed: boolean, elapsedMs: number | null, style: Style = PLAIN): string {
  const took = elapsedMs === null ? "" : ` (${seconds(elapsedMs)})`;
  return `      ${style.heading("Stage: control baseline")} ${attempt}: ${passed ? "passes" : "fails"}${took}\n`;
}

// A notice when an attempt takes long: without it, waiting for the time limit looks like a hang.
export function renderWaiting(label: string, elapsedMs: number, limitsMs: BuildSettings["timeoutsMs"]): string {
  const limits = `build ${seconds(limitsMs.build)}, simulator start ${seconds(limitsMs.start)}, tests ${seconds(limitsMs.test)}`;
  return `      … waiting for the result: ${label}, running ${seconds(elapsedMs)}; time limits: ${limits}\n`;
}
