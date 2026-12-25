import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { MutationPlan } from "../src/plan.ts";
import { plan, planJson, setup } from "./helpers/plan-env.ts";
import { readJson, runDirOf } from "./helpers/fake-run.ts";
const SWAPS = "source/Swaps.mc";
const reason = "operator's reason";
const BROKEN_SOURCE = "module Broken {\n    function ( {\n";

describe("plan: file exclusion happens before parsing", () => {
  const cases = [
    { name: "file", exclude: { target: "file", value: "source/Broken.mc" }, broken: "source/Broken.mc" },
    { name: "folder", exclude: { target: "folder", value: "source/broken/" }, broken: "source/broken/Nested.mc" },
  ] as const;

  for (const { name, exclude, broken } of cases) {
    it(`${name} target: a file with unsupported syntax does not stop the plan`, (t) => {
      const env = setup(t, { exclude: [{ ...exclude, reason }] });
      mkdirSync(dirname(join(env.cwd, broken)), { recursive: true });
      writeFileSync(join(env.cwd, broken), BROKEN_SOURCE);

      const result = plan(env, "--json");
      assert.equal(result.code, 0, result.stderr);
      const parsed = JSON.parse(result.stdout) as MutationPlan;

      const entry = parsed.exclusions[0];
      assert.equal(entry?.reason, reason);
      assert.equal(entry?.target, name);
      assert.deepEqual(entry?.files, [broken]);
      assert.equal(entry?.matched, 0);
      assert.equal(parsed.mutants.length, 26);
      assert.equal(parsed.mutants.some((m) => m.edit.path === broken), false);
      assert.equal(parsed.warnings.length, 0);
      assert.equal(existsSync(join(parsed.runDir, "input", broken)), true, "the file stays in the input image");
      assert.equal(readJson<MutationPlan>(join(runDirOf(env.cwd), "plan.json")).exclusions[0]?.reason, reason);
    });
  }

  it("the terminal shows the excluded file with the reason and the file count", (t) => {
    const env = setup(t, { exclude: [{ target: "file", value: "source/Broken.mc", reason }] });
    writeFileSync(join(env.cwd, "source/Broken.mc"), BROKEN_SOURCE);

    const result = plan(env);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /exclude\[0\] file "source\/Broken\.mc"; files \(1\): source\/Broken\.mc; no candidates; reason: operator's reason/);
    assert.match(result.stdout, /config-excluded +source\/Broken\.mc/);
  });

  it("a file with unsupported syntax that is not excluded still stops the plan", (t) => {
    const env = setup(t, { exclude: [{ target: "file", value: "source/Other.mc", reason }] });
    writeFileSync(join(env.cwd, "source/Broken.mc"), BROKEN_SOURCE);

    const result = plan(env);

    assert.equal(result.code, 4);
    assert.match(result.stderr, /source\/Broken\.mc:\d+:\d+: the parser does not support this syntax/);
  });

  it("excluding all files yields a plan without mutants, not an error", (t) => {
    const env = setup(t, { exclude: [{ target: "folder", value: ".", reason }] });

    const parsed = planJson(env);

    assert.equal(parsed.mutants.length, 0);
    assert.equal(parsed.counts.found, 0);
  });

  it("operator, group and ID silencing and the limit still work alongside a file exclusion", (t) => {
    const env = setup(t, {
      exclude: [
        { target: "file", value: SWAPS, reason },
        { target: "group", value: "comparison", reason },
      ],
    });
    const parsed = planJson(env, "--limit", "2");

    assert.equal(parsed.mutants.some((m) => m.edit.path === SWAPS), false);
    assert.equal(parsed.counts.selected, 2);
    assert.equal(parsed.counts.ignored > 0, true);
  });
});
