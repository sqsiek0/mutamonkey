import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import type { MutationPlan } from "../../src/plan.ts";
import type { RunReport } from "../../src/report/model.ts";
import type { CompileEvidence, TestEvidence } from "../../src/run/evidence.ts";
import { REPO_ROOT, projectDir, runCli } from "../helpers/cli.ts";
import { readJson, runDirOf } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey } from "../helpers/sdk-processes.ts";

const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;

it("null-guard removal compiles and a native test detects the changed branch", {
  skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false,
}, (t) => {
  const project = projectDir(t, "catalogue-covered");
  const fixture = join(REPO_ROOT, "test/fixtures/null-guard");
  copyFileSync(join(fixture, "GuardResult.mc"), join(project, "source/GuardResult.mc"));
  copyFileSync(join(fixture, "GuardResultTest.mc"), join(project, "tests/GuardResultTest.mc"));
  const result = runCli([
    "run", "--sdk", sdk!, "--key", developerKey(projectDir(t)),
    "--scope", "source/GuardResult.mc", "--remove-null-guards",
  ], { cwd: project, timeoutMs: 180_000 });
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const dir = runDirOf(project);
  const report = readJson<RunReport>(join(dir, "report.json"));
  const plan = readJson<MutationPlan>(join(dir, "plan.json"));
  const guard = plan.mutants.find(({ origins }) => origins.some(({ operator }) => operator === "NullGuardRemoval"));
  assert.ok(guard);
  assert.deepEqual([guard.edit.original, guard.edit.replacement], ["value == null", "false"]);
  const verdict = report.mutants.find(({ id }) => id === guard.id);
  assert.ok(verdict);
  const attempt = verdict.attempts[0];
  assert.ok(attempt, `${verdict.state}: ${verdict.reason}`);
  const attemptDir = join(dir, attempt.dir);
  const compile = readJson<CompileEvidence>(join(attemptDir, "compile.json"));
  assert.ok(compile.kind === "ran", JSON.stringify(compile));
  assert.deepEqual([compile.process.exitCode, compile.buildSuccessful], [0, true],
    `${verdict.state}: ${compile.errorLines.join("\n")}`);
  assert.ok(compile.programAfter?.size);
  const tests = readJson<TestEvidence>(join(attemptDir, "tests.json"));
  assert.ok(tests.kind === "ran", JSON.stringify(tests));
  assert.equal(tests.push.kind, "pushed");
  assert.equal(verdict.state, "Killed", verdict.reason);
  assert.deepEqual(verdict.detectedBy, ["distinguishesNull"]);
  assert.deepEqual(verdict.failedTests.map(({ name, status }) => [name, status]), [["distinguishesNull", "FAIL"]]);
});
