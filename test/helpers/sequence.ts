import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { PlannedMutant } from "../../src/mutation/selection.ts";
import { projectDir } from "./cli.ts";
import { readJson, runDirOf, runRecord, type Program } from "./fake-run.ts";

export const GOAL = "source/GoalBoundary.mc";

// One attempt in the fake toolchain queues. A string is the test scenario after a successful compile and simulator start.
// `start` without `tests` is a failed start; with `tests` the simulator listened and the tests ran.
export type AttemptSpec = string | { readonly compile: string } | { readonly start: string; readonly tests?: string };

// Queues for consecutive attempts: baseline, mutant attempts and control baselines in execution order.
// The source check before the baseline keeps its own queue (listSources), so it is not part of a sequence.
export function sequence(...attempts: readonly AttemptSpec[]): Required<Omit<Program, "checkPort" | "listSources">> {
  const compile: string[] = [];
  const startSimulator: string[] = [];
  const runTests: string[] = [];
  for (const attempt of attempts) {
    if (typeof attempt === "object" && "compile" in attempt) {
      compile.push(attempt.compile);
      continue;
    }
    compile.push("compile-pass");
    if (typeof attempt === "object") {
      startSimulator.push(attempt.start);
      if (attempt.tests !== undefined) runTests.push(attempt.tests);
      continue;
    }
    startSimulator.push("simulator-start");
    runTests.push(attempt);
  }
  return { compile, startSimulator, runTests };
}

// Three >= comparisons in one file give three mutants.
export const THREE_MUTANTS = [
  "using Toybox.Lang;",
  "",
  "module GoalBoundary {",
  "    function isReached(completed as Lang.Number, target as Lang.Number) as Lang.Boolean {",
  "        return completed >= target;",
  "    }",
  "    function isAdult(age as Lang.Number) as Lang.Boolean {",
  "        return age >= 18;",
  "    }",
  "    function canAfford(balance as Lang.Number, price as Lang.Number) as Lang.Boolean {",
  "        return balance >= price;",
  "    }",
  "}",
  "",
].join("\n");


// The full catalogue yields two mutants per >=. The attempt procedure does not depend on the catalogue, so one replacement per comparison stays.
export const ONE_MUTANT_PER_COMPARISON = {
  target: "operator",
  value: "GreaterThanEqualNegation",
  reason: "attempt loop tests: one mutant per comparison",
};

// A copy of the b3-boundary fixture silencing ONE_MUTANT_PER_COMPARISON; `config` overrides config file fields.
export function loopProject(t: TestContext, config: object = {}): string {
  const project = projectDir(t, "b3-boundary");
  const path = join(project, "mutamonkey.config.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), exclude: [ONE_MUTANT_PER_COMPARISON], ...config }));
  return project;
}

// Mutants selected for attempts; the ones Ignored by ONE_MUTANT_PER_COMPARISON have no attempts/ directory.
export function selectedMutants(project: string): readonly PlannedMutant[] {
  const runDir = runDirOf(project);
  return runRecord(project)
    .mutants.map((entry) => readJson<PlannedMutant>(join(runDir, entry.dir, "mutant.json")))
    .filter((mutant) => mutant.disposition.state === "Pending");
}

// n >= comparisons in one file give (with the silencing from loopProject) n selected and n Ignored mutants.
export function comparisons(n: number): string {
  const functions = Array.from({ length: n }, (_, i) => [
    `    function atLeast${i}(value as Lang.Number) as Lang.Boolean {`,
    `        return value >= ${i};`,
    "    }",
  ]);
  return ["using Toybox.Lang;", "", "module GoalBoundary {", ...functions.flat(), "}", ""].join("\n");
}
