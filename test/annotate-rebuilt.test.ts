import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import { runCli } from "./helpers/cli.ts";
import { readJson } from "./helpers/fake-run.ts";
import { comparisons, GOAL } from "./helpers/sequence.ts";
import { completeRun } from "./helpers/study-runs.ts";

function diff(line: number, value: number): string {
  return [
    `diff --git a/${GOAL} b/${GOAL}`,
    `--- a/${GOAL}`,
    `+++ b/${GOAL}`,
    `@@ -${line} +${line} @@`,
    `-        return value > ${value};`,
    `+        return value >= ${value};`,
    "",
  ].join("\n");
}

function rebuild(t: TestContext, code: 0 | 1) {
  const run = completeRun(t, {
    source: comparisons(2),
    args: code === 1 ? ["--threshold", "80"] : [],
    attempts: ["tests-pass", "tests-pass", "tests-pass"],
  });
  assert.equal(run.code, code, run.stderr);
  const path = join(run.runDir, "report.json");
  const original = readJson<RunReport>(path);
  const lost = original.mutants.find((m) => m.selected && m.location.line === 8);
  assert.ok(lost?.files.verdict);
  rmSync(join(run.runDir, lost.files.verdict));
  const result = runCli(["report", "--run", run.runDir], { cwd: run.project });
  assert.equal(result.code, 0, result.stderr);
  const report = readJson<RunReport>(path);
  assert.equal(report.outcome.completeness, "partial");
  assert.equal(report.outcome.exitCode, code);
  const annotate = (input: string) => runCli(["annotate", "--report", path, "--diff", "-"], { cwd: run.project, input });
  return { path, original, report, annotate };
}

for (const code of [0, 1] as const) {
  it(`annotates a surviving comparison after losing a verdict outside the diff (run code ${code})`, (t) => {
    const { report, annotate } = rebuild(t, code);
    const survivor = report.mutants.find((m) => m.state === "Survived");
    assert.ok(survivor);
    const result = annotate(diff(5, 0));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `${GOAL}:5 [${survivor.id}] >= -> >\n`);
  });
}

it("still rejects a missing verdict on an added line and a stale diff after rebuilding", (t) => {
  const { annotate } = rebuild(t, 0);
  const pending = annotate(diff(8, 1));
  assert.equal(pending.code, 4);
  assert.equal(pending.stdout, "");
  assert.match(pending.stderr, /incomplete report.*Pending/);
  const stale = annotate(diff(5, 99));
  assert.equal(stale.code, 4);
  assert.equal(stale.stdout, "");
  assert.match(stale.stderr, /version mismatch/);
});

it("requires evidence of lost verdicts and a consistent reassessment regardless of reason text", (t) => {
  const { path, original, report, annotate } = rebuild(t, 1);
  const { outcome, mutants } = report;
  const edited = {
    ...report,
    outcome: { ...outcome, reason: "different wording" },
    mutants: mutants.map((m) => ({ ...m, reason: "different wording" })),
  };
  writeFileSync(path, JSON.stringify(edited));
  const result = annotate(diff(5, 0));
  assert.equal(result.code, 0, result.stderr);

  for (const change of [
    { ...original, outcome: { ...original.outcome, completeness: "partial" } },
    { mutants: mutants.map((m) => m.state === "Pending" ? { ...m, selected: false } : m) },
    { mutants: mutants.map((m) => m.state === "Pending" ? { ...m, files: { ...m.files, verdict: `${m.dir}/verdict.json` } } : m) },
    { outcome: { ...outcome, counts: { ...outcome.counts, Survived: 2 } } },
    { outcome: { ...outcome, missing: 0 } },
    { outcome: { ...outcome, score: { ...outcome.score, binding: true } } },
    { outcome: { ...outcome, threshold: { percent: 80, met: false } } },
    { outcome: { ...outcome, interrupted: true } },
    { outcome: { ...outcome, exitCode: 3 } },
  ]) {
    writeFileSync(path, JSON.stringify({ ...report, ...change }));
    const invalid = annotate(diff(5, 0));
    assert.equal(invalid.code, 4, JSON.stringify(change));
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /outcome|invalid run/);
  }
});
