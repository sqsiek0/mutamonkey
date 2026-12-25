import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { MutationPlan } from "../src/plan.ts";
import type { Preview } from "../src/preview.ts";
import type { RunReport } from "../src/report/model.ts";
import type { CompileEvidence, TestEvidence } from "../src/run/evidence.ts";
import { REPO_ROOT, projectDir, runCli, stubSdk } from "./helpers/cli.ts";
import { fakeRun, readJson, runDirOf, runRecord } from "./helpers/fake-run.ts";
import { GOAL, sequence } from "./helpers/sequence.ts";
import { completeRun } from "./helpers/study-runs.ts";

const PATH = "source/NullGuards.mc";
const FLAG = "--remove-null-guards";
const OPERATOR = "NullGuardRemoval";
const FIXTURE = join(REPO_ROOT, "test/fixtures/null-guard");
const source = readFileSync(join(FIXTURE, "NullGuards.mc"), "utf8");
const raw = (text: string): Buffer => Buffer.from("\uFEFF" + text.replaceAll("\n", "\r\n"));
const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

const swaps = [
  [4, 9, "value != null", "true"],
  [5, 15, "null == (other)", "false"],
  [6, 28, "(value) ==\n        (null)", "false"],
  [7, 21, "other != null", "true"],
  [11, 17, "null != value", "true"],
  [11, 35, "other == null", "false"],
  [12, 9, "lookup(\")\", '(') != null", "true"],
  [13, 9, "value == null", "false"],
  [15, 19, "(value)!=(null)", " true "],
] as const;
const lineStarts = [0, ...Array.from(source.matchAll(/\n/g), ({ index }) => index + 1)];
const expected = swaps.map(([line, column, original, replacement]) => {
  const start = lineStarts[line - 1]! + column - 1;
  const end = start + original.length;
  const fileSha256 = sha256(raw(source));
  const edit = { end, fileSha256, original, path: PATH, replacement, start };
  return {
    id: sha256(JSON.stringify(edit)),
    edit,
    line,
    column,
    patched: raw(source.slice(0, start) + replacement + source.slice(end)),
  };
});

function setup(t: TestContext) {
  const cwd = projectDir(t, "catalogue-covered");
  writeFileSync(join(cwd, PATH), raw(source));
  const sdk = stubSdk(t);
  return { cwd, sdk, args: ["--sdk", sdk, "--scope", PATH, "--json"] };
}

const isNullGuard = (mutant: MutationPlan["mutants"][number]): boolean => mutant.origins.some(({ operator }) => operator === OPERATOR);

it("plans only null comparisons in if guards and keeps default and HasToFalse IDs", (t) => {
  const { cwd, args } = setup(t);
  const plan = (...flags: string[]): MutationPlan => {
    const result = runCli(["plan", ...args, ...flags], { cwd });
    assert.equal(result.code, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as MutationPlan;
    assert.equal(readFileSync(join(plan.runDir, "plan.json"), "utf8"), result.stdout);
    return plan;
  };
  const defaults = plan();
  const has = plan("--has-to-false");
  const onlyNull = plan(FLAG);
  const both = plan("--has-to-false", FLAG);
  assert.deepEqual([defaults.catalogue.version, defaults.catalogue.sha256], [
    "initial-1", "e7dbfae8ed6aeff2024e9db587096d5e74fd6ec9f7decd03fdba634fb6fd1742",
  ]);
  assert.deepEqual([has.catalogue.version, has.catalogue.sha256], [
    "initial-1+has-to-false", "45e9afee6a5dfc5078131ba22c0cde6f922b8f810ac461005ddbeb73328cefec",
  ]);
  assert.equal(onlyNull.catalogue.version, "initial-1+remove-null-guards");
  assert.equal(both.catalogue.version, "initial-1+has-to-false+remove-null-guards");
  const added = [
    { group: "garmin", operator: OPERATOR, original: "== null", replacement: "false" },
    { group: "garmin", operator: OPERATOR, original: "!= null", replacement: "true" },
  ];
  assert.deepEqual(onlyNull.catalogue.rules, [...defaults.catalogue.rules, ...added]);
  assert.deepEqual(both.catalogue.rules, [...has.catalogue.rules, ...added]);
  assert.deepEqual(onlyNull.mutants.filter((mutant) => !isNullGuard(mutant)), defaults.mutants);
  assert.deepEqual(both.mutants.filter((mutant) => !isNullGuard(mutant)), has.mutants);
  assert.deepEqual(both.mutants.filter(isNullGuard), onlyNull.mutants.filter(isNullGuard));
  assert.deepEqual(onlyNull.mutants.filter(isNullGuard).toSorted((a, b) => a.edit.start - b.edit.start), expected.map((entry) => ({
    id: entry.id,
    idSchema: "mutant-id-1",
    dir: entry.id.slice(0, 12),
    edit: entry.edit,
    location: { line: entry.line, column: entry.column, columnUnit: "utf-16" },
    origins: [{ operator: OPERATOR, group: "garmin" }],
    disposition: { state: "Pending" },
  })));
});

it("preview sends the exact one-edit copies to the compiler, with BOM and CRLF", (t) => {
  const { cwd, sdk, args } = setup(t);
  writeFileSync(join(sdk, "bin", "monkeyc"), `#!/bin/sh
set -eu
cp ${PATH} "$6"
echo BUILD SUCCESSFUL
`, { mode: 0o755 });
  const result = runCli(["preview", ...args, FLAG, "--key", "test.der"], { cwd, timeoutMs: 30_000 });
  assert.equal(result.code, 0, result.stderr);
  const preview = JSON.parse(result.stdout) as Preview;
  assert.equal(preview.baselineSha256, sha256(raw(source)));
  const ids = new Set(expected.map(({ id }) => id));
  assert.deepEqual(preview.comparisons.filter(({ id }) => ids.has(id)).map(({ id, sha256, identicalTo }) => ({ id, sha256, identicalTo })),
    expected.map(({ id, patched }) => ({ id, sha256: sha256(patched), identicalTo: null }))
      .toSorted((a, b) => a.id.localeCompare(b.id)));
  assert.deepEqual(readFileSync(join(cwd, PATH)), raw(source));
});

it("runs the optional operator and replays its report byte for byte", (t) => {
  const run = completeRun(t, {
    source: readFileSync(join(FIXTURE, "GuardResult.mc"), "utf8"),
    args: [FLAG],
    attempts: ["tests-pass", "tests-fail"],
    config: { exclude: [{ target: "operator", value: "EqualityNegation", reason: "run only the null-guard mutant" }] },
  });
  assert.equal(run.code, 0, run.stderr);
  const plan = readJson<MutationPlan>(join(run.runDir, "plan.json"));
  const record = runRecord(run.project);
  assert.deepEqual({ ...record.catalogue, rules: record.rules }, plan.catalogue);
  const reportPath = join(run.runDir, "report.json");
  const saved = readFileSync(reportPath, "utf8");
  const report = JSON.parse(saved) as RunReport;
  const mutant = report.mutants.find(({ operators }) => operators.includes(OPERATOR));
  assert.ok(mutant);
  assert.deepEqual([mutant.file, mutant.original, mutant.replacement, mutant.state], [GOAL, "value == null", "false", "Killed"]);
  const attempt = mutant.attempts[0];
  assert.ok(attempt);
  const compile = readJson<CompileEvidence>(join(run.runDir, attempt.dir, "compile.json"));
  const tests = readJson<TestEvidence>(join(run.runDir, attempt.dir, "tests.json"));
  assert.ok(compile.kind === "ran" && compile.programAfter?.size);
  assert.equal(tests.kind, "ran");
  unlinkSync(reportPath);
  const replay = runCli(["report", "--run", run.runDir, "--format", "json"], { cwd: run.project });
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(readFileSync(reportPath, "utf8"), saved);
});

it("operator exclusions silence only the null-guard mutant", (t) => {
  const cwd = projectDir(t, "catalogue-covered");
  const sdk = stubSdk(t);
  writeFileSync(join(cwd, "source/GuardResult.mc"), readFileSync(join(FIXTURE, "GuardResult.mc")));
  writeFileSync(join(cwd, "mutamonkey.config.json"), JSON.stringify({
    configVersion: 1, device: "venu441mm",
    exclude: [{ target: "operator", value: OPERATOR, reason: "skip null guards" }],
  }));
  const result = fakeRun(t, ["--sdk", sdk, "--scope", "source/GuardResult.mc", FLAG], {
    cwd, program: sequence("tests-pass", { compile: "compile-error-105" }),
  });
  assert.equal(result.code, 0, result.stderr);
  const plan = readJson<MutationPlan>(join(runDirOf(cwd), "plan.json"));
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.counts, { found: 2, selected: 1, ignored: 1, notRun: 0 });
  assert.equal(plan.mutants.find(isNullGuard)?.disposition.state, "Ignored");
  const report = readJson<RunReport>(join(plan.runDir, "report.json"));
  assert.deepEqual(report.mutants.find(({ state }) => state === "CompileError")?.operators, ["EqualityNegation"]);
});
