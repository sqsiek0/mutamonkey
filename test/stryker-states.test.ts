import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import { projectDir, REPO_ROOT } from "./helpers/cli.ts";
import { comparisons } from "./helpers/sequence.ts";
import { completeRun, readText } from "./helpers/study-runs.ts";

function mapStates(input: string) {
  return spawnSync(process.execPath, ["scripts/stryker-states.ts"], { input, encoding: "utf8" });
}

function assertRejected(input: string) {
  const result = mapStates(input);
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.trim());
}

function exportPreview(inputPath: string, parent: string) {
  return spawnSync(process.execPath, [join(REPO_ROOT, "scripts/stryker-export.ts"), inputPath, parent], {
    cwd: parent,
    encoding: "utf8",
    timeout: 5_000,
  });
}

function assertPreview(parent: string, reportPath: string, expectedExport: unknown, badgeValue: string) {
  const result = exportPreview(reportPath, parent);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const dir = result.stdout.trim();
  assert.equal(dirname(dir), parent);
  assert.deepEqual(readdirSync(dir).sort(), ["mutation-score.svg", "stryker-states.json"]);
  const json = readText(join(dir, "stryker-states.json"));
  const svg = readText(join(dir, "mutation-score.svg"));
  assert.equal(json, `${JSON.stringify(expectedExport, null, 2)}\n`);
  assert.match(svg, /^<svg [^>]+>\n/);
  assert.ok(svg.includes(`<title id="title">Mutation score: ${badgeValue}</title>`), svg);
  assert.ok([...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].some((match) => match[1] === badgeValue), svg);
  if (!badgeValue.endsWith("%")) assert.doesNotMatch(svg, /\d%/);
  return { dir, json, svg };
}

const partial = { reportSchemaVersion: 1, outcome: { completeness: "partial" } };
const killed = { id: "first", state: "Killed" };

test("Stryker preserves seven report v1 states and lists both omissions", () => {
  const states = ["Killed", "Survived", "Timeout", "CompileError", "RuntimeError", "Pending", "Ignored"];
  const mutants = [...states, "Inconclusive", "NotRun(limit)"].map((state, index) => ({ id: String(index), state }));
  const result = mapStates(JSON.stringify({ ...partial, mutants }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    completeness: "partial",
    mapped: states.map((status, index) => ({ id: String(index), status })),
    omitted: [
      { id: "7", state: "Inconclusive" },
      { id: "8", state: "NotRun(limit)" },
    ],
  });
});

test("Stryker preserves a partial outcome even when every mutant has a decision", () => {
  const result = mapStates(JSON.stringify({ ...partial, mutants: [killed] }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    completeness: "partial",
    mapped: [{ id: "first", status: "Killed" }],
    omitted: [],
  });
});

for (const state of ["Pending", "NotRun(limit)", "Inconclusive", "RuntimeError"]) {
  test(`Stryker rejects a complete outcome containing ${state} without emitting earlier detections`, () => {
    assertRejected(JSON.stringify({
      reportSchemaVersion: 1,
      outcome: { completeness: "complete", missing: 0 },
      mutants: [killed, { id: "next", state }],
    }));
  });
}

for (const mutant of [
  { id: "next", state: ["Killed"] },
  { id: "next", state: "toString" },
  { id: "next", state: "NoCoverage" },
  { id: "next" },
  { id: 2, state: "Ignored" },
  { id: " ", state: "Ignored" },
  { state: "Ignored" },
  { id: "first", state: "Survived" },
  null,
]) {
  test(`Stryker writes nothing if a later mutant is invalid: ${JSON.stringify(mutant)}`, () => {
    assertRejected(JSON.stringify({ ...partial, mutants: [killed, mutant] }));
  });
}

test("Stryker requires valid JSON, version 1, a known outcome and a mutant array", () => {
  assertRejected("{");
  assertRejected(JSON.stringify({ ...partial, reportSchemaVersion: 2, mutants: [] }));
  assertRejected(JSON.stringify({ reportSchemaVersion: 1, mutants: [killed] }));
  assertRejected(JSON.stringify({ ...partial, outcome: { completeness: "unknown" }, mutants: [killed] }));
  assertRejected(JSON.stringify({ ...partial, mutants: "" }));
});

test("Stryker maps the complete report.json written by run", (t) => {
  const run = completeRun(t);
  assert.equal(run.code, 0, run.stderr);
  const reportPath = join(run.runDir, "report.json");
  const input = readText(reportPath);
  const report: RunReport = JSON.parse(input);
  const result = mapStates(input);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    completeness: "complete",
    mapped: report.mutants.map(({ id, state }) => ({ id, status: state })),
    omitted: [],
  });

  const parent = projectDir(t);
  const expected = {
    completeness: "complete",
    score: { kind: "percent", percent: 75, detected: 3, evaluated: 4, binding: true },
    mapped: report.mutants.map(({ id, state }) => ({ id, status: state })),
    omitted: [],
  };
  const first = assertPreview(parent, reportPath, expected, "75.00%");
  const second = assertPreview(parent, reportPath, expected, "75.00%");
  assert.notEqual(first.dir, second.dir);
  assert.equal(first.json, second.json);
  assert.equal(first.svg, second.svg);

  const edited = join(parent, "edited-report.json");
  for (const corrupt of [
    "{",
    JSON.stringify({ ...report, outcome: { ...report.outcome, score: { ...expected.score, percent: 100 } } }),
    JSON.stringify({ ...report, outcome: { ...report.outcome, counts: { ...report.outcome.counts, Timeout: 0 } } }),
    JSON.stringify({ ...report, mutants: [...report.mutants, report.mutants[0]] }),
  ]) {
    writeFileSync(edited, corrupt);
    const before = readdirSync(parent).sort();
    const rejected = exportPreview(edited, parent);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, "");
    assert.ok(rejected.stderr.trim());
    assert.deepEqual(readdirSync(parent).sort(), before);
    assert.equal(readText(join(second.dir, "mutation-score.svg")), second.svg);
    assert.equal(readText(join(second.dir, "stryker-states.json")), second.json);
  }
});

test("Stryker keeps a limited report.json partial and lists both unmapped states", (t) => {
  const run = completeRun(t, {
    source: comparisons(3),
    args: ["--limit", "2"],
    attempts: ["tests-pass", "tests-fail", "no-verdict"],
  });
  assert.equal(run.code, 2, run.stderr);
  const reportPath = join(run.runDir, "report.json");
  const input = readText(reportPath);
  const report: RunReport = JSON.parse(input);
  const skipped = report.mutants.find(({ state }) => state === "NotRun(limit)");
  const inconclusive = report.mutants.find(({ state }) => state === "Inconclusive");
  assert.ok(skipped && inconclusive);
  const result = mapStates(input);
  assert.equal(result.status, 0, result.stderr);
  const mapped = report.mutants.filter((mutant) => mutant !== skipped && mutant !== inconclusive)
    .map(({ id, state }) => ({ id, status: state }));
  const omitted = report.mutants.filter((mutant) => mutant === skipped || mutant === inconclusive)
    .map(({ id, state }) => ({ id, state }));
  assert.deepEqual(JSON.parse(result.stdout), { completeness: "partial", mapped, omitted });
  assertPreview(projectDir(t), reportPath, {
    completeness: "partial",
    score: { kind: "percent", percent: 100, detected: 1, evaluated: 1, binding: false },
    mapped,
    omitted,
  }, "Incomplete");
});

test("Stryker discards earlier detections when a failed control baseline invalidates report.json", (t) => {
  const run = completeRun(t, {
    source: comparisons(3),
    attempts: ["tests-pass", "tests-fail", "tests-hang", "tests-hang", "tests-fail"],
  });
  assert.equal(run.code, 3, run.stderr);
  const reportPath = join(run.runDir, "report.json");
  const input = readText(reportPath);
  const report: RunReport = JSON.parse(input);
  assert.equal(report.outcome.completeness, "invalid");
  assert.ok(report.mutants.some(({ state }) => state === "Killed"));
  assert.equal(report.controlBaselines[0]?.passed, false);
  assertRejected(input);
  assertPreview(projectDir(t), reportPath, {
    completeness: "invalid",
    score: { kind: "n/a" },
    mapped: [],
    omitted: [],
  }, "Invalid");
});

test("Stryker previews N/A for a complete report.json with no evaluated mutants", (t) => {
  const run = completeRun(t, {
    source: comparisons(1),
    attempts: ["tests-pass", { compile: "compile-error-105" }],
  });
  assert.equal(run.code, 0, run.stderr);
  const reportPath = join(run.runDir, "report.json");
  const report: RunReport = JSON.parse(readText(reportPath));
  assert.ok(report.mutants.some(({ state }) => state === "CompileError"));
  assertPreview(projectDir(t), reportPath, {
    completeness: "complete",
    score: { kind: "n/a" },
    mapped: report.mutants.map(({ id, state }) => ({ id, status: state })),
    omitted: [],
  }, "N/A");
});
