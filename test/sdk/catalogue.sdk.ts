import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import type { PlannedMutant } from "../../src/mutation/selection.ts";
import type { Verdict } from "../../src/run/classify.ts";
import type { TranscriptReading } from "../../src/run/transcript.ts";
import { docsRules } from "../helpers/catalogue.ts";
import { projectDir, runCli } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey, isSimulatorOrClient, leftovers, processes } from "../helpers/sdk-processes.ts";

// Slow test on the real SDK (`npm run test:sdk`): each of the 21 replacements of the initial-1 catalogue goes through
// `mutamonkey run` with a real simulator and monkeydo. The catalogue-covered fixture has one covered site per catalogue
// original (a test with a boundary and a non-boundary case detects both operator alternatives), four untested sites
// and string concatenation whose replacement with minus fails type checking.
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;

// Fixture tests in file order. The `swap_<function>` test detects every replacement in function <function> of Swaps.mc.
// The only exception is swap_label: the compiler rejects that mutant, so the test does not run on the mutated program.
const TESTS = [
  "swap_below",
  "swap_atMost",
  "swap_above",
  "swap_atLeast",
  "swap_same",
  "swap_different",
  "swap_both",
  "swap_either",
  "swap_keywordBoth",
  "swap_keywordEither",
  "swap_add",
  "swap_subtract",
  "swap_multiply",
  "swap_divide",
  "swap_remainder",
  "swap_label",
  "swap_yes",
  "swap_no",
] as const;

// A mutant's state depends on its function: a tested function (Killed), an untested spare* function (Survived) or
// label, where replacing + with - fails type checking (CompileError). undefined: a mutant outside these functions.
type Expected = { readonly state: "Killed"; readonly test: string } | { readonly state: "Survived" } | { readonly state: "CompileError" };

function expectedIn(fn: string): Expected | undefined {
  if (fn === "label") return { state: "CompileError" };
  if (fn.startsWith("spare")) return { state: "Survived" };
  const test = TESTS.find((name) => name === `swap_${fn}`);
  return test === undefined ? undefined : { state: "Killed", test };
}

// Name of the function a line lies in: the closest function declaration above it.
function functionAt(lines: readonly string[], line: number): string {
  for (let index = line - 1; index >= 0; index--) {
    const match = /^\s*function (\w+)\(/.exec(lines[index] ?? "");
    if (match !== null) return match[1] as string;
  }
  throw new Error(`line ${line} is not inside any function`);
}

type Process = { readonly exitCode: number | null; readonly termination: string };
type Compile = { readonly kind: string; readonly process: Process; readonly buildSuccessful: boolean; readonly errorLines: readonly string[] };
type Tests = { readonly kind: string; readonly simulator: { readonly stop: Process } | null };
type Program = { readonly sha256: string; readonly size: number };

describe("run: initial-1 catalogue on the real SDK", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("each of the 21 replacements yields a mutant detected by a native test, and untested and compiler-rejected mutants have separate states", { timeout: 900_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = projectDir(t, "catalogue-covered");

    const result = runCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t))], { cwd: project });
    t.diagnostic(`stdout:\n${result.stdout}`);
    if (result.stderr !== "") t.diagnostic(`stderr:\n${result.stderr}`);

    assert.equal(result.code, 0, result.stderr);
    const runDir = runDirOf(project);
    const record = runRecord(project);
    // The version from the installation directory name (connectiq-sdk-mac-<version>-<date>-<hash>), independent of the tool's code.
    assert.equal(record.sdkVersion, /-(\d+\.\d+\.\d+)-/.exec(basename(sdkDir))?.[1]);
    assert.deepEqual(record.baseline, { attempt: "baseline/attempts/0001", valid: true, expectedTests: TESTS });

    const lines = readFileSync(join(project, "source/Swaps.mc"), "utf8").split("\n");
    const mutants = record.mutants.map((entry) => ({
      dir: entry.dir,
      fn: "",
      mutant: readJson<PlannedMutant>(join(runDir, entry.dir, "mutant.json")),
      verdict: readJson<Verdict & { readonly attempts: readonly string[]; readonly timeoutCheck: unknown }>(join(runDir, entry.dir, "verdict.json")),
    }));
    for (const entry of mutants) entry.fn = functionAt(lines, entry.mutant.location.line);
    t.diagnostic(
      "replacements → state:\n" +
        mutants
          .toSorted((a, b) => a.mutant.location.line - b.mutant.location.line)
          .map(({ fn, mutant, verdict }) =>
            `  ${String(mutant.location.line).padStart(3)}  ${(mutant.edit.original + " → " + mutant.edit.replacement).padEnd(10)} ` +
            `${(mutant.origins[0]?.operator ?? "").padEnd(26)} ${fn.padEnd(14)} ${verdict.state}${verdict.state === "Killed" ? ` (${verdict.detectedBy.join(", ")})` : ""}`,
          )
          .join("\n"),
    );

    // 17 covered sites give 21 mutants (eight originals have two alternatives), four untested sites give 5, label gives 1.
    assert.equal(mutants.length, 27);

    // Every mutant has the state from the table and full evidence of its single attempt.
    for (const { dir, fn, mutant, verdict } of mutants) {
      const expected = expectedIn(fn);
      assert.ok(expected !== undefined, `${dir}: mutant in function ${fn}, which is not in the table`);
      const swap = `${dir} (${fn}, ${mutant.edit.original} → ${mutant.edit.replacement})`;
      assert.equal(verdict.state, expected.state, `${swap}: ${verdict.reason}`);
      assert.deepEqual(verdict.attempts, ["attempts/0001"], swap);
      assert.equal(verdict.timeoutCheck, null, swap);
      const attempt = join(runDir, dir, "attempts/0001");
      for (const name of ["attempt.json", "compile.json", "compile.stdout.log", "compile.stderr.log"]) assert.ok(existsSync(join(attempt, name)), `${swap}: missing ${name}`);
      const compile = readJson<Compile>(join(attempt, "compile.json"));
      assert.equal(compile.kind, "ran", swap);
      if (expected.state === "CompileError") {
        assert.equal(compile.process.exitCode, 105, swap);
        assert.ok(compile.errorLines.some((line) => line.includes("Cannot perform operation 'sub' on types")), `${swap}: ${compile.errorLines.join(" | ")}`);
        for (const name of ["program.json", "tests.json", "parse.json"]) assert.equal(existsSync(join(attempt, name)), false, `${swap}: no ${name} without a program`);
        continue;
      }
      assert.deepEqual([compile.process.exitCode, compile.buildSuccessful], [0, true], swap);
      const program = readJson<Program>(join(attempt, "program.json"));
      assert.ok(program.size > 0, swap);
      for (const name of ["tests.json", "parse.json", "tests.stdout.log", "tests.stderr.log", "simulator.stdout.log", "simulator.stderr.log"]) {
        assert.ok(existsSync(join(attempt, name)), `${swap}: missing ${name}`);
      }
      const tests = readJson<Tests>(join(attempt, "tests.json"));
      assert.equal(tests.simulator?.stop.termination, "owner-stop", `${swap}: the simulator did not survive the tests`);
      const transcript = readJson<TranscriptReading>(join(attempt, "parse.json"));
      assert.equal(transcript.kind, "complete", `${swap}: ${JSON.stringify(transcript)}`);
      if (transcript.kind !== "complete") continue;
      if (expected.state === "Killed") {
        assert.equal(transcript.verdict, "FAILED", swap);
        assert.deepEqual(verdict.state === "Killed" ? verdict.detectedBy : [], [expected.test], swap);
        assert.deepEqual(
          transcript.tests.filter((test) => test.status !== "PASS").map((test) => [test.name, test.status, test.entry?.kind]),
          [[expected.test, "FAIL", "returned-false"]],
          swap,
        );
      } else {
        assert.equal(transcript.verdict, "PASSED", swap);
        assert.deepEqual(transcript.tests.map((test) => test.status), TESTS.map(() => "PASS"), swap);
      }
    }

    // Each of the 21 replacements has exactly one Killed mutant, in the function with its test. That is the full path: build and tests.
    assert.equal(docsRules().length, 21, "the initial-1 catalogue has 21 replacements");
    for (const rule of docsRules()) {
      const killed = mutants.filter(({ mutant, verdict }) => mutant.origins.some((origin) => origin.operator === rule.operator) && verdict.state === "Killed");
      assert.equal(killed.length, 1, rule.operator);
      const { fn, mutant, verdict } = killed[0] as (typeof mutants)[number];
      assert.deepEqual([mutant.edit.original, mutant.edit.replacement], [rule.original, rule.replacement], rule.operator);
      assert.deepEqual(verdict.state === "Killed" ? verdict.detectedBy : [], [`swap_${fn}`], rule.operator);
    }

    // Every tested mutant's program differs from the baseline program: the tests ran on the mutated program.
    const baseline = readJson<Program>(join(runDir, "baseline/attempts/0001/program.json"));
    for (const { dir, verdict } of mutants) {
      if (verdict.state === "CompileError") continue;
      const program = readJson<Program>(join(runDir, dir, "attempts/0001/program.json"));
      assert.match(program.sha256, /^[0-9a-f]{64}$/, dir);
      assert.notEqual(program.sha256, baseline.sha256, `${dir}: the mutant PRG equals the baseline`);
    }

    // CompileError is outside the score, and the assessment is complete: 21 detected of 26 assessed.
    const outcome = record.outcome;
    if (outcome === null || outcome.counts === null || outcome.score === null) throw new Error("no assessment in run.json");
    assert.equal(outcome.completeness, "complete", outcome.reason);
    assert.deepEqual(
      Object.fromEntries(Object.entries(outcome.counts).filter(([, count]) => count !== 0)),
      { Killed: 21, Survived: 5, CompileError: 1 },
    );
    assert.deepEqual(outcome.score, { kind: "percent", percent: (21 * 100) / 26, detected: 21, evaluated: 26, binding: true });
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });
});
