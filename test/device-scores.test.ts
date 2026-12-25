import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import { comparisons } from "./helpers/sequence.ts";
import { completeRun, invalidRun } from "./helpers/study-runs.ts";

function scores(...args: string[]): string {
  return execFileSync(process.execPath, ["scripts/device-scores.ts", ...args], { encoding: "utf8" });
}

test("each device keeps its own score even when another report is unavailable", () => {
  const dir = "test/fixtures/device-scores";
  assert.equal(scores(`fenix7=${dir}/fenix7.json`, `venu3=${dir}/venu3.json`, `edge=${dir}/missing.json`, `fr255=${dir}/fr255.json`),
    "fenix7: 3/4 (75.00%)\nvenu3: incomplete report\nedge: missing report\nfr255: 2/5 (40.00%)\n");
});

test("checks the requested device against a saved CLI report", t => {
  const path = join(completeRun(t).runDir, "report.json");
  const { run }: RunReport = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(scores(`${run.device}=${path}`, `other=${path}`),
    `${run.device}: 3/4 (75.00%)\nother: device mismatch (got ${run.device})\n`);
});

test("a real zero score stays distinct from a stale v1 summary or missing mutant data", t => {
  const { runDir } = completeRun(t, { source: comparisons(1), attempts: ["tests-pass", "tests-pass"] });
  const path = join(runDir, "report.json");
  const report: RunReport = JSON.parse(readFileSync(path, "utf8"));
  const device = report.run.device;
  const input = (name: string, data: object) => {
    const file = join(runDir, name);
    writeFileSync(file, JSON.stringify(data));
    return `${device}=${file}`;
  };
  // Older report rebuilds retained the complete outcome after losing the Survived verdict.
  const pending = report.mutants.map(mutant => mutant.selected
    ? { ...mutant, state: "Pending", files: { ...mutant.files, verdict: null } }
    : mutant);
  const wrongScore = { kind: "percent", binding: true, detected: 0, evaluated: 2, percent: 0 };
  assert.equal(scores(
    `${device}=${path}`,
    input("stale.json", { ...report, mutants: pending, totals: { ...report.totals, decided: 0 } }),
    input("missing.json", { ...report, mutants: undefined }),
    input("truncated.json", { ...report, mutants: report.mutants.filter(mutant => !mutant.selected) }),
    input("wrong-score.json", { ...report, outcome: { ...report.outcome, score: wrongScore } }),
  ), `${device}: 0/1 (0.00%)\n` + `${device}: incomplete report\n`.repeat(4));
});

test("a complete run without an evaluated mutant has no percentage", t => {
  const { runDir } = completeRun(t, { source: comparisons(1), attempts: ["tests-pass", { compile: "compile-error-105" }] });
  const path = join(runDir, "report.json");
  const { run }: RunReport = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(scores(`${run.device}=${path}`), `${run.device}: N/A\n`);
});

test("a failed baseline and an undecided mutant produce distinct rows", t => {
  const invalid = invalidRun(t);
  const partial = completeRun(t, { source: comparisons(1), attempts: ["tests-pass", "no-verdict"] });
  assert.equal(invalid.code, 3);
  assert.equal(partial.code, 2);
  assert.equal(scores(`venu441mm=${join(invalid.runDir, "report.json")}`, `venu441mm=${join(partial.runDir, "report.json")}`),
    "venu441mm: invalid run\nvenu441mm: incomplete report\n");
});
