import type { StudySettings } from "../invocation.ts";
import { sha256 } from "./source-text.ts";

// A catalogue rule: a point replacement of a token or expression.
// The default operator and group names come 1:1 from the initial-1 catalogue
// (docs/research/wayfinder/c5-catalogue/catalogue-v1.json).
export type CatalogueRule = {
  readonly operator: string;
  readonly group: string;
  readonly original: string;
  readonly replacement: string;
};

// Group and replacement order as in catalogue-v1.json: comparisons (10), arithmetic (5), logic (4), Boolean (2).
const INITIAL_RULES: readonly CatalogueRule[] = [
  { operator: "LessThanBoundary", group: "comparison", original: "<", replacement: "<=" },
  { operator: "LessThanNegation", group: "comparison", original: "<", replacement: ">=" },
  { operator: "LessThanEqualBoundary", group: "comparison", original: "<=", replacement: "<" },
  { operator: "LessThanEqualNegation", group: "comparison", original: "<=", replacement: ">" },
  { operator: "GreaterThanBoundary", group: "comparison", original: ">", replacement: ">=" },
  { operator: "GreaterThanNegation", group: "comparison", original: ">", replacement: "<=" },
  { operator: "GreaterThanEqualBoundary", group: "comparison", original: ">=", replacement: ">" },
  { operator: "GreaterThanEqualNegation", group: "comparison", original: ">=", replacement: "<" },
  { operator: "EqualityNegation", group: "comparison", original: "==", replacement: "!=" },
  { operator: "InequalityNegation", group: "comparison", original: "!=", replacement: "==" },
  { operator: "AdditionNegation", group: "arithmetic", original: "+", replacement: "-" },
  { operator: "SubtractionNegation", group: "arithmetic", original: "-", replacement: "+" },
  { operator: "MultiplicationNegation", group: "arithmetic", original: "*", replacement: "/" },
  { operator: "DivisionNegation", group: "arithmetic", original: "/", replacement: "*" },
  { operator: "RemainderToMultiplication", group: "arithmetic", original: "%", replacement: "*" },
  { operator: "AndNegation", group: "logical", original: "&&", replacement: "||" },
  { operator: "OrNegation", group: "logical", original: "||", replacement: "&&" },
  { operator: "KeywordAndNegation", group: "logical", original: "and", replacement: "or" },
  { operator: "KeywordOrNegation", group: "logical", original: "or", replacement: "and" },
  { operator: "TrueNegation", group: "boolean", original: "true", replacement: "false" },
  { operator: "FalseNegation", group: "boolean", original: "false", replacement: "true" },
];

// The hash identifies the catalogue version and rules independently of the machine: SHA-256 of canonical JSON
// (lexicographic keys, compact, UTF-8). Changing the rules changes the hash in plan.json and run.json.
export function catalogueFor({ hasToFalse, removeNullGuards }: Pick<StudySettings, "hasToFalse" | "removeNullGuards">) {
  const version = "initial-1" + (hasToFalse ? "+has-to-false" : "") + (removeNullGuards ? "+remove-null-guards" : "");
  const rules = [...INITIAL_RULES];
  if (hasToFalse) rules.push({ operator: "HasToFalse", group: "garmin", original: "has", replacement: "false" });
  if (removeNullGuards) {
    rules.push(
      { operator: "NullGuardRemoval", group: "garmin", original: "== null", replacement: "false" },
      { operator: "NullGuardRemoval", group: "garmin", original: "!= null", replacement: "true" },
    );
  }
  const canonical = JSON.stringify({
    catalogueVersion: version,
    rules: rules.map(({ group, operator, original, replacement }) => ({ group, operator, original, replacement })),
  });
  return { version, rules, sha256: sha256(Buffer.from(canonical, "utf8")) };
}
