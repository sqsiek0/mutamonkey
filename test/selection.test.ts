import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { PlannedMutant } from "../src/mutation/selection.ts";
import type { MutationPlan } from "../src/plan.ts";
import { projectDir, runCli, stubSdk, type CliResult } from "./helpers/cli.ts";
import { fakeRun, readJson, runDirOf, runRecord, type Program } from "./helpers/fake-run.ts";

const SWAPS = "source/Swaps.mc";
const ABSENT_ID = "f".repeat(64);

type Env = { readonly cwd: string; readonly sdk: string };
type ConfigPatch = Readonly<Record<string, unknown>>;

function setup(t: TestContext, fixture = "catalogue-app", patch: ConfigPatch = {}): Env {
  const cwd = projectDir(t, fixture);
  const env = { cwd, sdk: stubSdk(t) };
  writeConfig(env, patch);
  return env;
}

// Adds fields to the fixture's mutamonkey.config.json, the way a user would.
function writeConfig(env: Env, patch: ConfigPatch): void {
  const path = join(env.cwd, "mutamonkey.config.json");
  writeFileSync(path, `${JSON.stringify({ ...readJson<ConfigPatch>(path), ...patch }, null, 2)}\n`);
}

const plan = (env: Env, ...args: string[]): CliResult => runCli(["plan", "--sdk", env.sdk, ...args], { cwd: env.cwd });

function planJson(env: Env, ...args: string[]): MutationPlan {
  const result = plan(env, "--json", ...args);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as MutationPlan;
}

const swapsPlan = (env: Env, ...args: string[]): MutationPlan => planJson(env, "--scope", SWAPS, ...args);
const swap = (mutant: PlannedMutant): string => `${mutant.edit.original} → ${mutant.edit.replacement}`;
const ofState = (mutants: readonly PlannedMutant[], state: PlannedMutant["disposition"]["state"]): PlannedMutant[] =>
  mutants.filter((mutant) => mutant.disposition.state === state);
const ids = (mutants: readonly PlannedMutant[]): string[] => mutants.map((mutant) => mutant.id).toSorted();

// A plan without silencing or limit: the reference point for the same input.
const baselinePlan = (t: TestContext): { env: Env; plan: MutationPlan } => {
  const env = setup(t);
  return { env, plan: swapsPlan(env) };
};

describe("plan: silencing and file exclusions with reasons in plan.json", () => {
  const reason = "helper code, not under study";

  it("file target: the file gets no candidates, and the reason and covered files stay in plan.json", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "file", value: SWAPS, reason }] });
    const result = plan(env);
    assert.equal(result.code, 0, result.stderr);

    const saved = readJson<MutationPlan>(join(runDirOf(env.cwd), "plan.json"));
    assert.equal(saved.mutants.some((mutant) => mutant.edit.path === SWAPS), false);
    assert.equal(ofState(saved.mutants, "Ignored").length, 0);
    assert.equal(ofState(saved.mutants, "Pending").length, 5);
    assert.deepEqual(
      { target: saved.exclusions[0]?.target, files: saved.exclusions[0]?.files, reason: saved.exclusions[0]?.reason },
      { target: "file", files: [SWAPS], reason },
    );
    assert.equal(saved.files.find((file) => file.path === SWAPS)?.role, "config-excluded");
  });

  it("folder target: files under the folder get no candidates, and the covered files are in the plan", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "folder", value: "source/", reason }] });
    const result = planJson(env);

    assert.equal(result.mutants.length, 0);
    assert.equal(result.exclusions[0]?.files.includes(SWAPS), true);
    assert.equal(result.exclusions[0]?.reason, reason);
  });

  it("operator target: only that operator's mutants are Ignored", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "operator", value: "LessThanBoundary", reason }] });
    const result = swapsPlan(env);

    const ignored = ofState(result.mutants, "Ignored");
    assert.deepEqual(ignored.map(swap), ["< → <="]);
    assert.equal(ignored[0]?.disposition.state === "Ignored" && ignored[0].disposition.reason.endsWith(reason), true);
    assert.equal(ofState(result.mutants, "Pending").length, 20);
  });

  it("group target: all mutants of the group are Ignored", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "group", value: "comparison", reason }] });
    const result = swapsPlan(env);

    const ignored = ofState(result.mutants, "Ignored");
    assert.equal(ignored.length, 10);
    assert.ok(ignored.every((mutant) => mutant.origins.every((origin) => origin.group === "comparison")));
    assert.equal(ofState(result.mutants, "Pending").length, 11);
  });

  it("id target: exactly one mutant is Ignored", (t) => {
    const { env, plan: base } = baselinePlan(t);
    const target = base.mutants[3] as PlannedMutant;
    writeConfig(env, { exclude: [{ target: "id", value: target.id, reason }] });

    const result = swapsPlan(env);

    assert.deepEqual(ids(ofState(result.mutants, "Ignored")), [target.id]);
    assert.equal(result.warnings.length, 0);
  });

  it("excluding a file without candidates is visible in the plan with the reason and without a warning", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "file", value: "source/NoRules.mc", reason }] });
    const result = plan(env);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`exclude\\[0\\] file "source/NoRules\\.mc"; files \\(1\\): source/NoRules\\.mc; no candidates; reason: ${reason}`));
    assert.equal(result.stderr, "");
  });

  it("the terminal shows the found, excluded and selected counts", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "group", value: "comparison", reason }] });
    const result = plan(env, "--scope", SWAPS, "--limit", "4");

    assert.match(result.stdout, /Mutants: 21 unique/);
    assert.match(result.stdout, /found 21, excluded 10, selected 4, over limit 7 \(limit 4, order: ascending ID\)/);
  });
});

describe("plan: stale entries are reported and silence nothing", () => {
  const reason = "the change does not affect the result";

  // An equivalence entry for a mutant from a plan without entries, with fresh identities copied from `plan --json`.
  function withEquivalence(t: TestContext): { env: Env; target: PlannedMutant; entry: Record<string, string> } {
    const { env, plan: base } = baselinePlan(t);
    const target = base.mutants[0] as PlannedMutant;
    const entry = { id: target.id, reason, inputIdentity: base.identity.input, configIdentity: base.identity.config };
    writeConfig(env, { equivalent: [entry] });
    return { env, target, entry };
  }

  it("a current equivalent entry yields Ignored with its reason", (t) => {
    const { env, target } = withEquivalence(t);
    const result = plan(env, "--json", "--scope", SWAPS);
    const parsed = JSON.parse(result.stdout) as MutationPlan;

    assert.equal(result.stderr, "");
    const mutant = parsed.mutants.find((candidate) => candidate.id === target.id);
    assert.deepEqual(mutant?.disposition, {
      state: "Ignored",
      reason: `manually marked equivalent: ${reason}`,
      decision: { list: "equivalent", index: 0 },
    });
    assert.equal(ofState(parsed.mutants, "Ignored").length, 1);
  });

  it("a mismatched input identity: a warning in the plan and on stderr, and the mutant stays in the assessment", (t) => {
    const { env, target } = withEquivalence(t);
    // Changing a file other than the mutant's: the mutant ID stays, so only the input identity changes.
    const testFile = join(env.cwd, "tests/SampleTest.mc");
    writeFileSync(testFile, `${readFileSync(testFile, "utf8")}\n// input change\n`);

    const result = plan(env, "--json", "--scope", SWAPS);
    const parsed = JSON.parse(result.stdout) as MutationPlan;

    assert.equal(parsed.mutants.find((mutant) => mutant.id === target.id)?.disposition.state, "Pending");
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0]?.message ?? "", /equivalent\[0\].*stale: input identity differs from the current one \([0-9a-f]{64}\)/);
    assert.ok(!(parsed.warnings[0]?.message ?? "").includes("config identity"));
    assert.match(result.stderr, /mutamonkey: warning: equivalent\[0\]/);
  });

  it("Git metadata in a resource directory stays out of the input image and equivalent identity", (t) => {
    const env = setup(t, "source-selection");
    const scope = ["--scope", "source/Plain.mc"];
    const index = "resources/.git/index";
    mkdirSync(join(env.cwd, "resources", ".git"));
    writeFileSync(join(env.cwd, "resources", ".asset"), "hidden resource\n");
    writeFileSync(join(env.cwd, index), "first index\n");
    const base = planJson(env, ...scope);
    const target = base.mutants[0];
    assert.ok(target);
    writeConfig(env, { equivalent: [{ id: target.id, reason, inputIdentity: base.identity.input, configIdentity: base.identity.config }] });
    writeFileSync(join(env.cwd, index), "updated index\n");

    const updated = planJson(env, ...scope);
    assert.deepEqual({
      copiedIndex: existsSync(join(updated.runDir, "input", index)),
      inputChanged: updated.identity.input !== base.identity.input,
      disposition: updated.mutants.find(({ id }) => id === target.id)?.disposition.state,
    }, { copiedIndex: false, inputChanged: false, disposition: "Ignored" });
    assert.deepEqual(updated.warnings, []);
    assert.ok(updated.buildSupport.includes("resources/.asset"));
  });

  it("a mismatched config identity (compile flags): a warning, the mutant stays Pending", (t) => {
    const { env, target } = withEquivalence(t);
    writeConfig(env, { compile: { typeCheckLevel: 2 } });

    const parsed = swapsPlan(env);

    assert.equal(parsed.mutants.find((mutant) => mutant.id === target.id)?.disposition.state, "Pending");
    assert.match(parsed.warnings[0]?.message ?? "", /config identity differs from the current one/);
    assert.ok(!(parsed.warnings[0]?.message ?? "").includes("input identity"));
  });

  it("changing the mutant's file changes its ID, so the entry does not move to another change", (t) => {
    const { env } = withEquivalence(t);
    writeFileSync(join(env.cwd, SWAPS), `${readFileSync(join(env.cwd, SWAPS), "utf8")}\n// new line\n`);

    const parsed = swapsPlan(env);

    assert.equal(ofState(parsed.mutants, "Ignored").length, 0);
    assert.equal(ofState(parsed.mutants, "Pending").length, 21);
    assert.match(parsed.warnings[0]?.message ?? "", /ID not in the plan/);
  });

  it("an equivalent with an ID that is not in the plan is reported", (t) => {
    const { env, entry } = withEquivalence(t);
    writeConfig(env, { equivalent: [{ ...entry, id: ABSENT_ID }] });

    const parsed = swapsPlan(env);

    assert.equal(ofState(parsed.mutants, "Ignored").length, 0);
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0]?.message ?? "", /ID not in the plan/);
  });

  const staleExclusions: readonly { name: string; entry: { target: string; value: string }; message: RegExp }[] = [
    { name: "an ID not in the plan", entry: { target: "id", value: ABSENT_ID }, message: /ID not in the plan/ },
    { name: "an operator outside the catalogue", entry: { target: "operator", value: "NoSuchOperator" }, message: /operator not in the catalogue/ },
    { name: "a group outside the catalogue", entry: { target: "group", value: "nogroup" }, message: /group not in the catalogue/ },
    { name: "a missing file", entry: { target: "file", value: "source/Missing.mc" }, message: /file does not exist in the project/ },
    { name: "a missing folder", entry: { target: "folder", value: "nowhere" }, message: /folder does not exist in the project/ },
    { name: "a folder entry naming a file", entry: { target: "folder", value: SWAPS }, message: /folder does not exist in the project/ },
  ];
  for (const { name, entry, message } of staleExclusions) {
    it(`exclude: ${name} is reported and silences nothing`, (t) => {
      const env = setup(t, "catalogue-app", { exclude: [{ ...entry, reason }] });
      const result = plan(env, "--json", "--scope", SWAPS);
      const parsed = JSON.parse(result.stdout) as MutationPlan;

      assert.equal(ofState(parsed.mutants, "Ignored").length, 0);
      assert.equal(parsed.warnings.length, 1);
      assert.match(parsed.warnings[0]?.message ?? "", message);
      assert.match(result.stderr, /warning: exclude\[0\]/);
    });
  }

  it("excluding a file outside --scope is not stale", (t) => {
    const env = setup(t, "catalogue-app", { exclude: [{ target: "file", value: "source/Mixed.mc", reason }] });
    const parsed = swapsPlan(env);

    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.exclusions[0]?.matched, 0);
  });
});

describe("plan: input and config identity", () => {
  it("plan --json gives both identities, and the input one is the image manifest hash", (t) => {
    const { plan: base } = baselinePlan(t);

    assert.match(base.identity.input, /^[0-9a-f]{64}$/);
    assert.match(base.identity.config, /^[0-9a-f]{64}$/);
    assert.equal(base.identity.input, base.input.manifestSha256);
  });

  it("the terminal prints full identities for an equivalent entry", (t) => {
    const env = setup(t);
    const result = plan(env, "--scope", SWAPS);
    const json = swapsPlan(env);

    assert.ok(result.stdout.includes(`Input identity: ${json.identity.input}`));
    assert.ok(result.stdout.includes(`Config identity: ${json.identity.config}`));
  });

  it("fields without effect on the result (exclude, equivalent, limit, scope, tests) do not change the identity", (t) => {
    const { env, plan: base } = baselinePlan(t);
    writeConfig(env, {
      exclude: [{ target: "group", value: "logical", reason: "x" }],
      equivalent: [{ id: ABSENT_ID, reason: "x", inputIdentity: "a", configIdentity: "b" }],
      limit: 3,
      tests: { sources: ["tests/"], helpers: [] },
    });

    const changed = planJson(env);

    assert.deepEqual(changed.identity, base.identity);
  });

  it("compile flags change the config identity but not the input identity", (t) => {
    const { env, plan: base } = baselinePlan(t);
    writeConfig(env, { compile: { optimization: 2 } });

    const changed = swapsPlan(env);

    assert.notEqual(changed.identity.config, base.identity.config);
    assert.equal(changed.identity.input, base.identity.input);
  });
});

describe("plan: --limit", () => {
  it("the same code, settings and catalogue give the same subset, and the selected are the lowest IDs", (t) => {
    const { env, plan: base } = baselinePlan(t);

    const first = swapsPlan(env, "--limit", "5");
    const second = swapsPlan(env, "--limit", "5");

    assert.deepEqual(ids(ofState(first.mutants, "Pending")), ids(ofState(second.mutants, "Pending")));
    assert.deepEqual(ids(ofState(first.mutants, "Pending")), ids(base.mutants).slice(0, 5));
    assert.equal(first.selectionOrder, "mutant-id-asc");
  });

  it("a smaller limit selects a subset of a larger one", (t) => {
    const { env } = baselinePlan(t);

    const small = ids(ofState(swapsPlan(env, "--limit", "3").mutants, "Pending"));
    const large = ids(ofState(swapsPlan(env, "--limit", "8").mutants, "Pending"));

    assert.equal(small.length, 3);
    assert.ok(small.every((id) => large.includes(id)));
  });

  it("mutants over the limit are NotRun(limit) with a reason, not Ignored", (t) => {
    const { env } = baselinePlan(t);
    const limited = swapsPlan(env, "--limit", "5");

    const notRun = ofState(limited.mutants, "NotRun(limit)");
    assert.equal(notRun.length, 16);
    assert.equal(ofState(limited.mutants, "Ignored").length, 0);
    for (const mutant of notRun) {
      assert.deepEqual(mutant.disposition, {
        state: "NotRun(limit)",
        reason: "over limit 5: only the lowest mutant IDs are attempted (at most 5)",
      });
    }
    assert.deepEqual(limited.counts, { found: 21, ignored: 0, selected: 5, notRun: 16 });
  });

  it("silenced mutants do not use up limit slots", (t) => {
    const { env, plan: base } = baselinePlan(t);
    const sorted = ids(base.mutants);
    // We silence the three lowest IDs: if the limit ran before silencing, only two mutants would be selected.
    writeConfig(env, { exclude: sorted.slice(0, 3).map((id) => ({ target: "id", value: id, reason: "silenced" })) });

    const limited = swapsPlan(env, "--limit", "5");

    assert.deepEqual(ids(ofState(limited.mutants, "Ignored")), sorted.slice(0, 3));
    assert.deepEqual(ids(ofState(limited.mutants, "Pending")), sorted.slice(3, 8));
    assert.deepEqual(limited.counts, { found: 21, ignored: 3, selected: 5, notRun: 13 });
  });

  it("every found mutant has exactly one disposition, and IDs are unique", (t) => {
    const { env } = baselinePlan(t);
    writeConfig(env, { exclude: [{ target: "group", value: "boolean", reason: "x" }] });

    const limited = swapsPlan(env, "--limit", "6");

    const { found, ignored, selected, notRun } = limited.counts;
    assert.equal(found, limited.mutants.length);
    assert.equal(found, ignored + selected + notRun);
    assert.equal(new Set(limited.mutants.map((mutant) => mutant.id)).size, found);
  });

  it("a limit above the mutant count holds nothing back", (t) => {
    const { env } = baselinePlan(t);

    const limited = swapsPlan(env, "--limit", "100");

    assert.equal(ofState(limited.mutants, "Pending").length, 21);
    assert.equal(ofState(limited.mutants, "NotRun(limit)").length, 0);
  });

  it("a limit from the config works like the flag", (t) => {
    const { env } = baselinePlan(t);
    writeConfig(env, { limit: 2 });

    assert.equal(ofState(swapsPlan(env).mutants, "Pending").length, 2);
  });
});

describe("run: respects the planner's selection", () => {
  const B3 = "b3-boundary";
  const passing: Program = {
    compile: ["compile-pass", "compile-pass", "compile-pass"],
    startSimulator: ["simulator-start", "simulator-start", "simulator-start"],
    runTests: ["tests-pass", "tests-pass", "tests-pass"],
  };

  // Two mutants (>= to > and >= to <) from a plan of the same input, in ascending ID order.
  function b3Mutants(t: TestContext): { project: string; sdk: string; mutants: readonly PlannedMutant[] } {
    const project = projectDir(t, B3);
    const sdk = stubSdk(t);
    const planned = planJson({ cwd: project, sdk }, "--out", join(project, "plan-out"));
    return { project, sdk, mutants: planned.mutants };
  }

  const verdict = (runDir: string, mutant: PlannedMutant): Record<string, unknown> =>
    readJson<Record<string, unknown>>(join(runDir, "mutants", mutant.dir, "verdict.json"));
  const attemptsDir = (runDir: string, mutant: PlannedMutant): string => join(runDir, "mutants", mutant.dir, "attempts");

  it("exclude with an id target: the silenced mutant gets no attempt, the other one does", (t) => {
    const { project, sdk, mutants } = b3Mutants(t);
    const [ignored, tried] = mutants as [PlannedMutant, PlannedMutant];
    writeConfig({ cwd: project, sdk }, { exclude: [{ target: "id", value: ignored.id, reason: "known noise" }] });

    const result = fakeRun(t, ["--sdk", sdk], { cwd: project, program: passing });

    assert.equal(result.code, 0, result.stderr);
    const runDir = runDirOf(project);
    assert.equal(existsSync(attemptsDir(runDir, ignored)), false);
    assert.deepEqual(verdict(runDir, ignored), {
      id: ignored.id,
      state: "Ignored",
      reason: `excluded (id "${ignored.id}"): known noise`,
      attempts: [],
      decidedBy: null,
      timeoutCheck: null,
    });
    assert.equal(verdict(runDir, tried)["state"], "Survived");
    assert.match(result.stdout, /\[1\/1\]/);
    assert.match(result.stdout, /found 2, excluded 1, selected 1/);
    assert.match(result.stdout, /Assessment complete/);
    assert.match(result.stdout, /States: .*NotRun\(limit\) 0, Ignored 1/);
    const saved = readJson<MutationPlan>(join(runDir, "plan.json"));
    assert.equal(saved.mutants.find((mutant) => mutant.id === ignored.id)?.disposition.state, "Ignored");
    assert.deepEqual(runRecord(project).selection, { found: 2, ignored: 1, selected: 1, notRun: 0 });
  });

  it("--limit: a mutant over the limit is NotRun(limit) without attempts, and the assessment is partial (code 2)", (t) => {
    const { project, sdk, mutants } = b3Mutants(t);
    const [selected, skipped] = mutants as [PlannedMutant, PlannedMutant];

    const result = fakeRun(t, ["--sdk", sdk, "--limit", "1"], { cwd: project, program: passing });

    assert.equal(result.code, 2, result.stderr);
    const runDir = runDirOf(project);
    assert.equal(existsSync(attemptsDir(runDir, skipped)), false);
    assert.equal(verdict(runDir, skipped)["state"], "NotRun(limit)");
    assert.match(String(verdict(runDir, skipped)["reason"]), /over limit 1/);
    assert.equal(verdict(runDir, selected)["state"], "Survived");
    assert.match(result.stdout, /Assessment partial/);
    assert.match(result.stdout, /States: .*NotRun\(limit\) 1, Ignored 0/);
    assert.equal(runRecord(project).outcome?.reason, "undecided mutants: NotRun(limit) 1");
  });

  it("a stale equivalent entry in run: a warning on stderr, the mutants stay in the assessment", (t) => {
    const { project, sdk } = b3Mutants(t);
    writeConfig({ cwd: project, sdk }, {
      equivalent: [{ id: ABSENT_ID, reason: "old entry", inputIdentity: "x", configIdentity: "y" }],
    });

    const result = fakeRun(t, ["--sdk", sdk], { cwd: project, program: passing });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: equivalent\[0\].*ID not in the plan/);
    assert.match(result.stdout, /found 2, excluded 0, selected 2/);
    assert.equal(readJson<MutationPlan>(join(runDirOf(project), "plan.json")).warnings.length, 1);
  });
});
