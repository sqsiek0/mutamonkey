import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { CatalogueRule } from "../src/mutation/catalogue.ts";
import type { MutationPlan } from "../src/plan.ts";
import type { RunRecord } from "../src/run/run-study.ts";
import { docsRules } from "./helpers/catalogue.ts";
import { projectDir, runCli, stubSdk, type CliResult } from "./helpers/cli.ts";
import { fakeRun, readJson, runDirOf } from "./helpers/fake-run.ts";

const COMPLETE = 0;
const INVALID_RUN = 3;
const INPUT_ERROR = 4;

type Setup = { readonly cwd: string; readonly sdk: string };

function setup(t: TestContext, prepare?: (project: string) => void): Setup {
  const cwd = projectDir(t, "catalogue-app");
  prepare?.(cwd);
  return { cwd, sdk: stubSdk(t) };
}

function plan(env: Setup, ...args: string[]): CliResult {
  return runCli(["plan", "--sdk", env.sdk, ...args], { cwd: env.cwd });
}

function planJson(env: Setup, ...args: string[]): MutationPlan {
  const result = plan(env, "--json", ...args);
  assert.equal(result.code, COMPLETE, result.stderr);
  return JSON.parse(result.stdout) as MutationPlan;
}

const byOperator = (a: CatalogueRule, b: CatalogueRule): number => (a.operator < b.operator ? -1 : 1);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const catalogueCanonical = (version: string, rules: readonly CatalogueRule[]): string =>
  JSON.stringify({
    catalogueVersion: version,
    rules: rules.map((rule) => ({
      group: rule.group,
      operator: rule.operator,
      original: rule.original,
      replacement: rule.replacement,
    })),
  });

const swapOf = (mutant: MutationPlan["mutants"][number]): string =>
  `${mutant.edit.original} → ${mutant.edit.replacement}`;

const lineOf = (text: string, offset: number): { line: number; column: number } => {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return { line, column: offset - lineStart + 1 };
};

describe("plan: initial-1 catalogue", () => {
  it("rules in the code match catalogue-v1.json 1:1, and the hash is SHA-256 of the version and rules", (t) => {
    const plan = planJson(setup(t));

    assert.equal(plan.catalogue.version, "initial-1");
    assert.deepEqual([...plan.catalogue.rules].sort(byOperator), [...docsRules()].sort(byOperator));
    assert.equal(plan.catalogue.sha256, sha256(catalogueCanonical(plan.catalogue.version, plan.catalogue.rules)));
  });

  it("each of the 21 replacements yields a separate mutant, also two alternatives of the same operator", (t) => {
    const plan = planJson(setup(t), "--scope", "source/Swaps.mc");

    // Swaps.mc has exactly one site per original, so 21 replacements yield 21 mutants.
    assert.equal(plan.mutants.length, 21);
    const counts = new Map<string, number>();
    for (const mutant of plan.mutants) counts.set(swapOf(mutant), (counts.get(swapOf(mutant)) ?? 0) + 1);
    for (const rule of docsRules()) assert.equal(counts.get(`${rule.original} → ${rule.replacement}`), 1, rule.operator);

    const less = plan.mutants.filter((mutant) => mutant.edit.original === "<");
    assert.deepEqual(new Set(less.map((mutant) => mutant.edit.replacement)), new Set(["<=", ">="]));
    assert.equal(new Set(plan.mutants.map((mutant) => mutant.id)).size, plan.mutants.length);
  });

  it("operators in comments, strings and type declarations yield no mutants", (t) => {
    const plan = planJson(setup(t), "--scope", "source/Decoys.mc");

    assert.deepEqual(plan.mutants, []);
  });

  it("(:test) declarations and their bodies in a mixed file yield no mutants", (t) => {
    const env = setup(t);
    const plan = planJson(env, "--scope", "source/Mixed.mc");

    assert.deepEqual(plan.mutants.map(swapOf).sort(), ["+ → -", ">= → <", ">= → >"]);
    const text = readFileSync(join(env.cwd, "source/Mixed.mc"), "utf8");
    const statements = ["return a >= b;", "return a + 1;"];
    for (const mutant of plan.mutants) {
      const statement = statements.find((candidate) => candidate.includes(mutant.edit.original));
      assert.ok(statement !== undefined, swapOf(mutant));
      const at = text.indexOf(statement) + statement.indexOf(mutant.edit.original);
      assert.deepEqual([mutant.edit.start, mutant.edit.end], [at, at + mutant.edit.original.length], swapOf(mutant));
      assert.deepEqual(mutant.location, { ...lineOf(text, at), columnUnit: "utf-16" }, swapOf(mutant));
    }
  });

  it("the same edit reported by several rules yields one mutant with a list of origins", (t) => {
    const plan = planJson(setup(t), "--scope", "source/Swaps.mc");

    // initial-1 has no two rules with the same (original, replacement) pair, so a full merge of origins cannot be
    // triggered through the CLI; the contract is one mutant per edit with the full list of rules that reported it.
    const rules = new Map(docsRules().map((rule) => [`${rule.original} → ${rule.replacement}`, rule]));
    for (const mutant of plan.mutants) {
      const rule = rules.get(swapOf(mutant));
      assert.ok(rule !== undefined, swapOf(mutant));
      assert.deepEqual(mutant.origins, [{ operator: rule.operator, group: rule.group }], mutant.id);
    }
    assert.equal(new Set(plan.mutants.map((mutant) => mutant.id)).size, plan.mutants.length);
  });

  it("non-BMP Unicode, BOM, CRLF and parentheses around an expression do not shift the token range", (t) => {
    const env = setup(t);
    const plan = planJson(env, "--scope", "source/Encodings.mc");

    const text = readFileSync(join(env.cwd, "source/Encodings.mc"))
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .replaceAll("\r\n", "\n");
    // A comment in the file deliberately contains ">=" and "true", so we find the token in the code via "== true".
    const comparison = text.indexOf("== true");
    assert.notEqual(comparison, -1);
    const offsets: Record<string, number> = { "==": comparison, true: comparison + 3 };
    // A non-BMP character before the operator: the byte offset differs from the UTF-16 offset, so the fixture really measures units.
    assert.notEqual(Buffer.byteLength(text.slice(0, offsets["=="])), offsets["=="]);

    assert.equal(plan.mutants.length, 2);
    for (const mutant of plan.mutants) {
      const start = offsets[mutant.edit.original];
      assert.ok(start !== undefined, swapOf(mutant));
      assert.deepEqual([mutant.edit.start, mutant.edit.end], [start, start + mutant.edit.original.length], swapOf(mutant));
      assert.deepEqual(mutant.location, { ...lineOf(text, start), columnUnit: "utf-16" }, swapOf(mutant));
    }
  });

  it("unsupported syntax ends the plan with code 4 with the file, position and cause, without plan.json", (t) => {
    const env = setup(t, (project) => {
      writeFileSync(join(project, "source/Swaps.mc"), "module Broken {\n    function ( {\n");
    });
    const result = plan(env);

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /source\/Swaps\.mc:\d+:\d+: the parser does not support this syntax/);
    assert.equal(existsSync(join(runDirOf(env.cwd), "plan.json")), false);
  });

  it("a recognized construct without a rule creates no mutant and is not an error", (t) => {
    const plan = planJson(setup(t), "--scope", "source/NoRules.mc");

    assert.deepEqual(plan.mutants, []);
  });

  it("plan works without running the SDK: the stub has only installation files, no binaries", (t) => {
    const env = setup(t);
    const result = plan(env);

    assert.equal(result.code, COMPLETE, result.stderr);
    assert.match(result.stdout, /Mutation catalogue: initial-1, hash [0-9a-f]{12}, 21 replacements/);
    assert.match(result.stdout, /Mutants: 26 unique/);
    const saved = readJson<MutationPlan>(join(runDirOf(env.cwd), "plan.json"));
    assert.equal(saved.mutants.length, 26);
    assert.equal(saved.catalogue.version, "initial-1");
  });

  it("two plan --json calls on the same input give identical IDs", (t) => {
    const env = setup(t);
    const first = planJson(env);
    const second = planJson(env);

    assert.notEqual(first.runDir, second.runDir);
    assert.deepEqual(first.mutants, second.mutants);
    assert.deepEqual(first.catalogue, second.catalogue);
    assert.deepEqual(first.input, second.input);
  });
});

describe("plan: declarations skipped by the build", () => {
  it("declarations with an annotation from excludeAnnotations yield no mutants, while neighbouring declarations in the same file do", (t) => {
    // The build skips declarations annotated boring (base.excludeAnnotations), so a change in them never reaches the program.
    const plan = planJson({ cwd: projectDir(t, "source-selection"), sdk: stubSdk(t) }, "--scope", "source/vendor", "--device", "venu441mm");

    assert.deepEqual(plan.excludeAnnotations, ["boring"]);
    // Module Vendored and class BoringClass are skipped entirely; in MixedAnnotations only boringMethod and limit are skipped.
    // Mutants are ordered by ID, so we compare the set of sites.
    assert.deepEqual(
      plan.mutants.map(({ edit, location }) => `${edit.path}:${location.column} ${edit.original} → ${edit.replacement}`).toSorted(),
      ["source/vendor/DeviceSpecific.mc:18 != → ==", "source/vendor/Generated.mc:18 >= → <", "source/vendor/Generated.mc:18 >= → >"],
    );
  });

  it("without excludeAnnotations the same declarations are mutated", (t) => {
    const project = projectDir(t, "source-selection");
    writeFileSync(join(project, "monkey.jungle"), "project.manifest = manifest.xml\nbase.sourcePath = source;tests\n");
    const plan = planJson({ cwd: project, sdk: stubSdk(t) }, "--scope", "source/vendor", "--device", "venu441mm");

    const count = (path: string): number => plan.mutants.filter((mutant) => mutant.edit.path === path).length;

    assert.deepEqual(plan.excludeAnnotations, []);
    // DeviceSpecific.mc has nine sites: two in each >= and <, one in ||, true and !=.
    assert.deepEqual([count("source/vendor/DeviceSpecific.mc"), count("source/vendor/Generated.mc"), count("source/vendor/Vendored.mc")], [9, 2, 2]);
  });
});

describe("plan: run.json with the catalogue", () => {
  it("run records the catalogue version and hash next to the rules, and the mutant index of the same planner", (t) => {
    const project = projectDir(t, "b3-boundary");
    const sdk = stubSdk(t);
    const planned = planJson({ cwd: project, sdk }, "--out", join(project, "plan-out"));

    const result = fakeRun(t, ["--sdk", sdk], { cwd: project, program: { compile: ["compile-error-100"] } });

    assert.equal(result.code, INVALID_RUN, result.stderr);
    const record = readJson<RunRecord>(join(runDirOf(project), "run.json"));
    assert.equal(record.catalogue.version, "initial-1");
    assert.equal(record.catalogue.sha256, sha256(catalogueCanonical(record.catalogue.version, record.rules)));
    assert.equal(record.rules.length, 21);
    assert.equal(record.mutants.length, 2);
    assert.deepEqual(
      new Set(record.mutants.map((entry) => entry.id)),
      new Set(planned.mutants.map((mutant) => mutant.id)),
    );
  });
});

describe("optional Garmin has expression", () => {
  const path = "source/Capabilities.mc";
  const source = readFileSync("test/fixtures/has-to-false/Capabilities.mc", "utf8");

  it("replaces only complete symbol checks and preserves the default mutant", (t) => {
    const env = setup(t, (cwd) => writeFileSync(join(cwd, path), source));
    const defaults = planJson(env, "--scope", path);
    const enabled = planJson(env, "--scope", path, "--has-to-false");

    assert.deepEqual(defaults.mutants.map(swapOf), ["&& → ||"]);
    assert.deepEqual(enabled.catalogue.rules, [
      ...defaults.catalogue.rules,
      { operator: "HasToFalse", group: "garmin", original: "has", replacement: "false" },
    ]);
    assert.equal(enabled.catalogue.sha256, sha256(catalogueCanonical(enabled.catalogue.version, enabled.catalogue.rules)));
    assert.deepEqual(enabled.counts, { found: 3, selected: 3, ignored: 0, notRun: 0 });
    assert.deepEqual(enabled.mutants.filter((m) => m.edit.original === "&&"), defaults.mutants);
    for (const original of ["System has :getDeviceSettings", "System.getDeviceSettings() /* has :other */ has :screenWidth"]) {
      const start = source.lastIndexOf(original);
      const end = start + original.length;
      const fileSha256 = sha256(source);
      const replacement = "false";
      const mutant = enabled.mutants.find((m) => m.edit.start === start);
      assert.ok(mutant);
      assert.deepEqual(mutant.edit, { path, fileSha256, start, end, original, replacement });
      assert.equal(mutant.id, sha256(JSON.stringify({ end, fileSha256, original, path, replacement, start })));
      assert.deepEqual(mutant.location, { ...lineOf(source, start), columnUnit: "utf-16" });
      assert.deepEqual(mutant.origins, [{ operator: "HasToFalse", group: "garmin" }]);
      assert.deepEqual(mutant.disposition, { state: "Pending" });
    }
  });

  it("respects test declarations and operator exclusions in the run plan", (t) => {
    const { cwd, sdk } = setup(t, (project) => {
      writeFileSync(join(project, path), source + "\n(:test) function check(logger) { return logger has :debug; }\n");
      writeFileSync(join(project, "mutamonkey.config.json"), JSON.stringify({
        configVersion: 1, device: "venu441mm",
        exclude: [{ target: "operator", value: "HasToFalse", reason: "skip capability checks" }],
      }));
    });
    const result = fakeRun(t, ["--sdk", sdk, "--scope", path, "--has-to-false"], {
      cwd, program: { compile: ["compile-error-100"] },
    });
    assert.equal(result.code, INVALID_RUN, result.stderr);
    const dir = runDirOf(cwd);
    const plan = readJson<MutationPlan>(join(dir, "plan.json"));
    const record = readJson<RunRecord>(join(dir, "run.json"));
    assert.deepEqual(plan.warnings, []);
    assert.deepEqual(plan.counts, { found: 3, selected: 1, ignored: 2, notRun: 0 });
    assert.deepEqual({ ...record.catalogue, rules: record.rules }, plan.catalogue);
  });
});
