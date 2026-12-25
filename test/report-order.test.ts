import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import type { RunRecord } from "../src/run/run-study.ts";
import type { VerdictRecord } from "../src/run/verdict-record.ts";
import { runCli } from "./helpers/cli.ts";
import { completeRun, readText } from "./helpers/study-runs.ts";

it("report counts verdicts and scores them independently of mutant order", (t) => {
  const { project, runDir, code } = completeRun(t);
  assert.equal(code, 0);
  const path = join(runDir, "run.json");
  const reportPath = join(runDir, "report.json");
  const record = JSON.parse(readText(path)) as RunRecord;
  assert.ok(record.outcome);
  const states = record.mutants.map(({ dir }) => (JSON.parse(readText(join(runDir, dir, "verdict.json"))) as VerdictRecord).state);
  const counts = { Killed: 0, Survived: 0, Timeout: 0, CompileError: 0, RuntimeError: 0, Inconclusive: 0, Pending: 0, "NotRun(limit)": 0, Ignored: 0 };
  for (const state of states) counts[state]++;
  const detected = counts.Killed + counts.Timeout;
  const evaluated = detected + counts.Survived;

  for (const outcome of [record.outcome, null]) {
    for (let offset = 0; offset < states.length; offset++) {
      const mutants = [...record.mutants.slice(offset), ...record.mutants.slice(0, offset)];
      writeFileSync(path, JSON.stringify({ ...record, mutants, outcome }));
      unlinkSync(reportPath);
      const result = runCli(["report", "--run", runDir, "--format", "json"], { cwd: project });
      assert.equal(result.code, 0, result.stderr);
      const report = JSON.parse(readText(reportPath)) as RunReport;
      const context = `rotation ${offset}, recorded outcome: ${outcome !== null}`;
      assert.deepEqual(report.outcome.counts, counts, context);
      assert.equal(report.outcome.completeness, outcome ? "complete" : "partial", context);
      assert.deepEqual(report.outcome.score, {
        kind: "percent", detected, evaluated, percent: 100 * detected / evaluated, binding: outcome !== null,
      }, context);
    }
  }
});
