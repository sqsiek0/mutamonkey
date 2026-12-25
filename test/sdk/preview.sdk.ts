import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import type { MutationPlan } from "../../src/plan.ts";
import type { Preview } from "../../src/preview.ts";
import { exampleDir, projectDir, runCli } from "../helpers/cli.ts";
import { readJson } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey } from "../helpers/sdk-processes.ts";

const sdk = installedSdk("venu441mm");

// This optimization is an observation about SDK 9.2.0. Both functions are reachable from test_remaining.
it("preview detects a folded constant but distinguishes a changed result without a simulator", {
  skip: !sdk || readFileSync(join(sdk, "bin/version.txt"), "utf8").trim() !== "9.2.0" ? "requires SDK 9.2.0" : false,
}, (t) => {
  const cwd = exampleDir(t, "validation");
  const config = join(cwd, "mutamonkey.config.json");
  const settings = readJson<{ compile: { optimization: number } }>(config);
  settings.compile.optimization = 3;
  writeFileSync(config, JSON.stringify(settings));
  writeFileSync(join(cwd, "source/History.mc"), `using Toybox.Lang;
module History {
    function zero() as Lang.Number { return 0 + 0; }
    function change(n as Lang.Number) as Lang.Number { return n - 1; }
}
`);
  const intervals = join(cwd, "source/Intervals.mc");
  writeFileSync(intervals, readFileSync(intervals, "utf8").replace(
    "return duration - elapsed;", "return duration - elapsed + History.zero() + History.change(1);",
  ));
  const result = runCli([
    "preview", "--sdk", sdk!, "--key", developerKey(projectDir(t)), "--scope", "source/History.mc", "--json",
  ], { cwd, timeoutMs: 400_000 });
  assert.equal(result.code, 0, result.stderr);
  const preview = JSON.parse(result.stdout) as Preview;
  const plan = readJson<MutationPlan>(join(preview.runDir, "plan.json"));
  assert.equal(preview.comparisons.length, 2);
  assert.equal(preview.potentialTestRunsSaved, 1);
  for (const operator of ["+", "-"]) {
    const mutant = plan.mutants.find((m) => m.edit.original === operator);
    const comparison = preview.comparisons.find((c) => c.id === mutant?.id);
    assert.ok(comparison?.sha256);
    assert.equal(comparison.identicalTo, operator === "+" ? "baseline" : null);
    assert.equal(comparison.sha256 === preview.baselineSha256, operator === "+");
  }
});
