import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { MutationPlan } from "../src/plan.ts";
import { plan, planJson, setup, writeConfig, type Env } from "./helpers/plan-env.ts";
import { stubSdk } from "./helpers/cli.ts";
const SWAPS = "source/Swaps.mc";
const reason = "operator's reason";

const setSdkVersion = (sdk: string, version: string): void => writeFileSync(join(sdk, "bin", "version.txt"), `${version}\n`);

describe("plan: the config identity includes the SDK version", () => {
  function withEquivalence(t: TestContext): { env: Env; targetId: string; base: MutationPlan } {
    const env = setup(t);
    const base = planJson(env, "--scope", SWAPS);
    const target = base.mutants[0];
    assert.ok(target !== undefined);
    writeConfig(env, {
      equivalent: [{ id: target.id, reason, inputIdentity: base.identity.input, configIdentity: base.identity.config }],
    });
    return { env, targetId: target.id, base };
  }

  it("changing the SDK version invalidates an equivalent entry: a warning, and the mutant stays in the assessment", (t) => {
    const { env, targetId, base } = withEquivalence(t);
    assert.equal(planJson(env, "--scope", SWAPS).mutants.find((m) => m.id === targetId)?.disposition.state, "Ignored");

    const other = { ...env, sdk: stubSdk(t) };
    setSdkVersion(other.sdk, "9.3.0");
    const result = plan(other, "--json", "--scope", SWAPS);
    const changed = JSON.parse(result.stdout) as MutationPlan;

    assert.equal(changed.mutants.find((m) => m.id === targetId)?.disposition.state, "Pending");
    assert.equal(changed.warnings.length, 1);
    assert.match(changed.warnings[0]?.message ?? "", /equivalent\[0\].*stale: config identity differs from the current one/);
    assert.match(result.stderr, /warning: equivalent\[0\]/);
    assert.notEqual(changed.identity.config, base.identity.config);
    assert.equal(changed.identity.input, base.identity.input);
    assert.equal(changed.sdkVersion, "9.3.0");
  });

  it("the same SDK version in another directory gives the same identity: the path is not part of the hash", (t) => {
    const { env, targetId, base } = withEquivalence(t);
    const moved = { ...env, sdk: stubSdk(t) };

    const same = planJson(moved, "--scope", SWAPS);

    assert.equal(same.identity.config, base.identity.config);
    assert.deepEqual(same.warnings, []);
    assert.equal(same.mutants.find((m) => m.id === targetId)?.disposition.state, "Ignored");
  });

  it("an SDK without bin/version.txt ends the plan with code 4 naming the file", (t) => {
    const env = setup(t);
    writeFileSync(join(env.sdk, "bin", "version.txt"), "\n");
    const result = plan(env);

    assert.equal(result.code, 4);
    assert.match(result.stderr, /version\.txt/);
  });

  it("the terminal shows the SDK version", (t) => {
    const env = setup(t);

    assert.match(plan(env).stdout, /SDK: 9\.2\.0/);
  });
});
