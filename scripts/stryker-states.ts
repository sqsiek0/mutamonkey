import { readFileSync } from "node:fs";
import { REPORT_SCHEMA_VERSION, type ReportOutcome } from "../src/report/model.ts";
import { STATE_ROLES, type MutantState } from "../src/run/results.ts";

// mutation-testing-report-schema 3.9.0, schemaVersion "2". NoCoverage has no report v1 counterpart.
const statuses = {
  Killed: "Killed",
  Survived: "Survived",
  Timeout: "Timeout",
  CompileError: "CompileError",
  RuntimeError: "RuntimeError",
  Inconclusive: null,
  Pending: "Pending",
  "NotRun(limit)": null,
  Ignored: "Ignored",
} satisfies { [State in MutantState]: State | null };

type Mutant = { readonly id: string; readonly state: MutantState };

export function readStates(input: string) {
  let report: {
    reportSchemaVersion?: unknown;
    outcome?: Partial<ReportOutcome>;
    mutants?: unknown;
  } | null;
  try {
    report = JSON.parse(input);
  } catch {
    throw new Error("Expected a JSON report");
  }
  if (report?.reportSchemaVersion !== REPORT_SCHEMA_VERSION) throw new Error("Expected reportSchemaVersion 1");
  const outcome = report.outcome;
  const completeness = outcome?.completeness;
  if (completeness !== "complete" && completeness !== "partial" && completeness !== "invalid") {
    throw new Error("Expected outcome.completeness to be complete, partial or invalid");
  }
  if (!Array.isArray(report.mutants)) throw new Error("Expected a mutants array");

  const ids = new Set<string>();
  const mutants = report.mutants.map((mutant: { id?: unknown; state?: unknown } | null, index): Mutant => {
    const { id, state } = mutant ?? {};
    if (typeof id !== "string" || !id.trim()) throw new Error(`Expected a non-empty string at mutants[${index}].id`);
    if (ids.has(id)) throw new Error(`Duplicate id at mutants[${index}].id`);
    ids.add(id);
    if (typeof state !== "string" || !Object.hasOwn(statuses, state)) throw new Error(`Invalid state at mutants[${index}].state`);
    const key = state as MutantState;
    if (completeness === "complete" && !STATE_ROLES[key].assessed) {
      throw new Error(`Complete report contains an undecided mutant at mutants[${index}]: ${state}`);
    }
    return { id, state: key };
  });
  return { outcome, completeness, mutants };
}

export function mapStates(mutants: readonly Mutant[]) {
  const mapped = [];
  const omitted = [];
  for (const { id, state } of mutants) {
    const status = statuses[state];
    if (status === null) omitted.push({ id, state });
    else mapped.push({ id, status });
  }
  return { mapped, omitted };
}

if (import.meta.main) {
  try {
    const { completeness, mutants } = readStates(readFileSync(0, "utf8"));
    if (completeness === "invalid") throw new Error("Cannot map detections from an invalid run");
    console.log(JSON.stringify({ completeness, ...mapStates(mutants) }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
