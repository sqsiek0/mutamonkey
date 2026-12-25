import type { TimeoutCheck, Verdict } from "./classify.ts";
import type { InterruptSignal } from "./interruption.ts";
import type { MutantState } from "./results.ts";

// Content of verdict.json: the only record of a mutant result, read by run and the reporter.

// A mutant result without reliable attempts: assigned by the planner (Ignored, NotRun(limit)) or the orchestrator (Pending).
// interruptedBy: the signal that interrupted the run while the mutant was waiting or being attempted (Pending only).
export type UntriedResult = {
  readonly state: Exclude<MutantState, Verdict["state"]>;
  readonly reason: string;
  readonly interruptedBy?: InterruptSignal;
};

export type VerdictDetails = {
  readonly attempts: readonly string[];
  readonly decidedBy: string | null;
  readonly timeoutCheck: TimeoutCheck | null;
};

// Every planned mutant has exactly one such file with one state.
export type VerdictRecord = (Verdict | UntriedResult) & { readonly id: string } & VerdictDetails;
