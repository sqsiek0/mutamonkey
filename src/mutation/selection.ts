import type { Equivalence, Exclusion } from "../invocation.ts";
import { fileExclusionCovers } from "../project-path.ts";
import type { SourceFile } from "../project-sources.ts";
import type { StudyIdentity } from "../study-identity.ts";
import type { CatalogueRule } from "./catalogue.ts";
import type { Mutant } from "./planner.ts";

// Steps 4 and 5 of the C5 planner pipeline: silencing and manual equivalence, then the limit.
// The input is the list of mutants after deduplication; the output is the same list with each mutant's disposition.

export const SELECTION_ORDER = "mutant-id-asc";

// Mutant state set by the planner. Separate from classifier states: those only come from attempts.
export type Disposition =
  | { readonly state: "Pending" }
  | { readonly state: "Ignored"; readonly reason: string; readonly decision: DecisionRef }
  | { readonly state: "NotRun(limit)"; readonly reason: string };

// The config entry that silenced the mutant: the list and its position in it (from 0).
export type DecisionRef = { readonly list: "exclude" | "equivalent"; readonly index: number };

export type PlannedMutant = Mutant & { readonly disposition: Disposition };

export type ExclusionReport = Exclusion & {
  readonly index: number;
  // Files covered by the entry (file and folder targets). Such files get no candidates, so they have no Ignored mutants.
  // Empty for other targets.
  readonly files: readonly string[];
  // Number of mutants the entry silences (operator, group, ID). Always 0 for file and folder. An entry shadowed by
  // an earlier one still counts them.
  readonly matched: number;
};

export type EquivalenceReport = Equivalence & { readonly index: number };

export type PlanWarning = DecisionRef & { readonly message: string };

export type PlanCounts = {
  readonly found: number;
  readonly ignored: number;
  readonly selected: number;
  readonly notRun: number;
};

export type SilenceRequest = {
  readonly rules: readonly CatalogueRule[];
  readonly exclude: readonly Exclusion[];
  readonly equivalent: readonly Equivalence[];
  readonly identity: StudyIdentity;
  // All plan files, also out of scope, tests and those excluded in the Jungle: an entry naming any of them is not stale.
  readonly files: readonly SourceFile[];
};

export type Silenced = {
  readonly mutants: readonly PlannedMutant[];
  readonly exclusions: readonly ExclusionReport[];
  readonly equivalences: readonly EquivalenceReport[];
  readonly warnings: readonly PlanWarning[];
};

const pending: Disposition = { state: "Pending" };

export function silence(found: readonly Mutant[], request: SilenceRequest): Silenced {
  const exclusions = request.exclude.map((exclusion, index) => describeExclusion(exclusion, index, found, request.files));
  const equivalences = request.equivalent.map((equivalence, index): EquivalenceReport => ({ ...equivalence, index }));
  const ids = new Set(found.map((mutant) => mutant.id));
  const warnings = [
    ...exclusions.flatMap((report) => exclusionWarning(report, ids, request.rules)),
    ...request.equivalent.flatMap((equivalence, index) => equivalenceWarning(equivalence, index, ids, request.identity)),
  ];
  const stale = new Set(warnings.filter((warning) => warning.list === "equivalent").map((warning) => warning.index));

  const mutants = found.map((mutant): PlannedMutant => {
    const excluded = exclusions.find((report) => covers(report, mutant));
    if (excluded !== undefined) {
      const reason = `excluded (${excluded.target} "${excluded.value}"): ${excluded.reason}`;
      return { ...mutant, disposition: { state: "Ignored", reason, decision: { list: "exclude", index: excluded.index } } };
    }
    const equivalent = equivalences.find((entry) => entry.mutantId === mutant.id && !stale.has(entry.index));
    if (equivalent !== undefined) {
      const reason = `manually marked equivalent: ${equivalent.reason}`;
      return { ...mutant, disposition: { state: "Ignored", reason, decision: { list: "equivalent", index: equivalent.index } } };
    }
    return { ...mutant, disposition: pending };
  });
  return { mutants, exclusions, equivalences, warnings };
}

// The `limit` mutants with the lowest IDs among those not silenced go to attempts. The rest get NotRun(limit),
// not Ignored: the limit must not hide work that was not done.
export function applyLimit(mutants: readonly PlannedMutant[], limit: number | null): readonly PlannedMutant[] {
  if (limit === null) return mutants;
  const selected = new Set(
    mutants
      .filter((mutant) => mutant.disposition.state === "Pending")
      .map((mutant) => mutant.id)
      .toSorted()
      .slice(0, limit),
  );
  const reason = `over limit ${limit}: only the lowest mutant IDs are attempted (at most ${limit})`;
  return mutants.map((mutant) =>
    mutant.disposition.state === "Pending" && !selected.has(mutant.id)
      ? { ...mutant, disposition: { state: "NotRun(limit)", reason } }
      : mutant,
  );
}

export function countMutants(mutants: readonly PlannedMutant[]): PlanCounts {
  const count = (state: Disposition["state"]): number => mutants.filter((mutant) => mutant.disposition.state === state).length;
  return { found: mutants.length, ignored: count("Ignored"), selected: count("Pending"), notRun: count("NotRun(limit)") };
}

function describeExclusion(exclusion: Exclusion, index: number, found: readonly Mutant[], files: readonly SourceFile[]): ExclusionReport {
  const covered = coveredFiles(exclusion, files);
  const report = { ...exclusion, index, files: covered, matched: 0 };
  return { ...report, matched: found.filter((mutant) => covers(report, mutant)).length };
}

function coveredFiles(exclusion: Exclusion, files: readonly SourceFile[]): readonly string[] {
  // A `folder` entry naming a file is stale: a folder covers the files under it.
  return files.map((file) => file.path).filter((path) => fileExclusionCovers(exclusion, path));
}

// A mutant with several origins (the same edit reported by several rules) is silenced by operator or group only when
// the entry covers every origin. Otherwise silencing one operator would hide an edit the user still wants to study
// through the other.
function covers(report: Pick<ExclusionReport, "target" | "value" | "files">, mutant: Mutant): boolean {
  switch (report.target) {
    case "id":
      return mutant.id === report.value;
    case "operator":
      return mutant.origins.every((origin) => origin.operator === report.value);
    case "group":
      return mutant.origins.every((origin) => origin.group === report.value);
    case "file":
    case "folder":
      return false;
  }
}

function exclusionWarning(report: ExclusionReport, ids: ReadonlySet<string>, rules: readonly CatalogueRule[]): readonly PlanWarning[] {
  const problem = targetProblem(report, ids, rules);
  if (problem === null) return [];
  const message = `exclude[${report.index}] (${report.target} "${report.value}"): ${problem}; the entry silences nothing.`;
  return [{ list: "exclude", index: report.index, message }];
}

function targetProblem(report: ExclusionReport, ids: ReadonlySet<string>, rules: readonly CatalogueRule[]): string | null {
  switch (report.target) {
    case "id":
      return ids.has(report.value) ? null : "ID not in the plan";
    case "operator":
      return rules.some((rule) => rule.operator === report.value) ? null : "operator not in the catalogue";
    case "group":
      return rules.some((rule) => rule.group === report.value) ? null : "group not in the catalogue";
    case "file":
    case "folder":
      return report.files.length > 0 ? null : `${report.target} does not exist in the project`;
  }
}

// A stale entry silences nothing: the mutant stays in the assessment, and the user gets the current identities to review it again.
function equivalenceWarning(
  equivalence: Equivalence,
  index: number,
  ids: ReadonlySet<string>,
  identity: StudyIdentity,
): readonly PlanWarning[] {
  const problems = [
    ids.has(equivalence.mutantId) ? null : "ID not in the plan",
    equivalence.inputIdentity === identity.input ? null : `input identity differs from the current one (${identity.input})`,
    equivalence.configIdentity === identity.config ? null : `config identity differs from the current one (${identity.config})`,
  ].filter((problem): problem is string => problem !== null);
  if (problems.length === 0) return [];
  const message = `equivalent[${index}] (${equivalence.mutantId.slice(0, 12)}): stale: ${problems.join("; ")}. The mutant stays in the assessment.`;
  return [{ list: "equivalent", index, message }];
}
