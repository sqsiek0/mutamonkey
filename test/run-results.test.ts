import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { PlannedMutant } from "../src/mutation/selection.ts";
import type { MutantState, StateCounts } from "../src/run/results.ts";
import type { RunRecord } from "../src/run/run-study.ts";
import type { VerdictRecord } from "../src/run/verdict-record.ts";
import { REPO_ROOT, projectDir, runCli, stubSdk, type CliResult } from "./helpers/cli.ts";
import { fakeRun, fakeRunGated, readJson, runDirOf, runRecord, type SyntheticRecording } from "./helpers/fake-run.ts";
import { comparisons, GOAL, loopProject, sequence, type AttemptSpec } from "./helpers/sequence.ts";

// The nine C2 states listed here rather than imported from src/: the test must catch a state removed from the model.
const MUTANT_STATES: readonly MutantState[] = [
  "Killed",
  "Survived",
  "Timeout",
  "CompileError",
  "RuntimeError",
  "Inconclusive",
  "Pending",
  "NotRun(limit)",
  "Ignored",
];

// The full catalogue yields two mutants per >=; silencing the second replacement leaves one selected mutant per
// comparison, and the silenced one is Ignored. Mutants are attempted in ascending ID order.
const ONE_PER_COMPARISON = { target: "operator", value: "GreaterThanEqualNegation", reason: "results matrix: one mutant per comparison" };

const NO_OPERATORS = ["using Toybox.Lang;", "", "module GoalBoundary {", "    function identity(value as Lang.Boolean) as Lang.Boolean {", "        return value;", "    }", "}", ""].join("\n");

// Transcripts with the baseline test names (tests-pass: b2_first, b2_second). Blocks and table are consistent, so they
// differ only in the evidence of entering a test.
const block = (name: string, body: readonly string[], status: string): string[] => [
  "------------------------------------------------------------------------------",
  `Executing test ${name}...`,
  ...body,
  status,
];
const transcript = (blocks: readonly string[][], rows: readonly [string, string][], verdict: string): string =>
  [
    ...blocks.flat(),
    "",
    "==============================================================================",
    "RESULTS",
    "Test:                               Status:",
    ...rows.map(([name, status]) => `${name.padEnd(36)}${status}`),
    `Ran ${rows.length} tests`,
    "",
    verdict,
    "",
  ].join("\n");

const FRAME_SECOND = "  - b2_second() at /project/tests/ProbeTest.mc:13 0x1000005d ";
const RUN_TEST_ONLY = ["", "Error: Unhandled Exception", "Exception: ASSERTION FAILED: Could not find 'b2_first'", "Stack: ", "  - API code 0x30000252 ", "  - runTest() at /project/bin/gen/UnitTests.mcgen:66 0x1000020c "];
const ASSERTION_IN_SECOND = ["", "Error: Unhandled Exception", "Exception: ASSERTION FAILED", "Stack: ", "  - API code 0x30000203 ", FRAME_SECOND, "  - runTest() at /project/bin/gen/UnitTests.mcgen:69 0x10000227 "];
const RETURNED_FALSE = ["DEBUG (19:50): B2_PAYLOAD=RETURN-FALSE;TEST=first"];

const tests = (scenario: string, stdout: string): SyntheticRecording => ({
  scenario,
  operation: "runTests",
  termination: "process-exit",
  exitCode: 1,
  signal: null,
  stdout,
});

const SYNTHETIC: readonly SyntheticRecording[] = [
  tests(
    "error-without-entry",
    transcript([block("b2_first", RUN_TEST_ONLY, "ERROR"), block("b2_second", [], "PASS")], [["b2_first", "ERROR"], ["b2_second", "PASS"]], "FAILED (passed=1, failed=0, errors=1)"),
  ),
  tests(
    "fail-and-error",
    transcript([block("b2_first", RETURNED_FALSE, "FAIL"), block("b2_second", ASSERTION_IN_SECOND, "ERROR")], [["b2_first", "FAIL"], ["b2_second", "ERROR"]], "FAILED (passed=0, failed=1, errors=1)"),
  ),
  tests(
    "fail-and-error-without-entry",
    transcript([block("b2_first", RETURNED_FALSE, "FAIL"), block("b2_second", RUN_TEST_ONLY, "ERROR")], [["b2_first", "FAIL"], ["b2_second", "ERROR"]], "FAILED (passed=0, failed=1, errors=1)"),
  ),
  // A copy of tests-fail under another name: the test stops the CLI when it reads it (fakeRunGated).
  tests("tests-fail-gate", readFileSync(join(import.meta.dirname, "fixtures", "toolchain", "recordings", "tests-fail", "stdout.log"), "utf8")),
];

type ResultsRun = { readonly project: string; readonly result: CliResult; readonly record: RunRecord; readonly verdicts: readonly VerdictRecord[] };

function resultsProject(t: TestContext, source: string, config: object = {}): string {
  const project = projectDir(t, "b3-boundary");
  writeFileSync(join(project, GOAL), source);
  const path = join(project, "mutamonkey.config.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), exclude: [ONE_PER_COMPARISON], ...config }));
  return project;
}

function verdictsOf(project: string): readonly VerdictRecord[] {
  const runDir = runDirOf(project);
  return runRecord(project).mutants.map((entry) => readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json")));
}

function runResults(t: TestContext, source: string, attempts: readonly AttemptSpec[], args: readonly string[] = []): ResultsRun {
  const project = resultsProject(t, source);
  const result = fakeRun(t, ["--sdk", stubSdk(t), ...args], { cwd: project, program: sequence(...attempts), synthetic: SYNTHETIC });
  return { project, result, record: runRecord(project), verdicts: verdictsOf(project) };
}

const counts = (partial: Partial<Record<MutantState, number>>): StateCounts =>
  Object.fromEntries(MUTANT_STATES.map((state) => [state, partial[state] ?? 0])) as Record<MutantState, number>;

// Every planned mutant has exactly one verdict.json, and the counts are their states: the sum equals the number found.
function assertCountedOnce(run: ResultsRun): void {
  const tally = Object.fromEntries(MUTANT_STATES.map((state) => [state, run.verdicts.filter((v) => v.state === state).length]));
  assert.deepEqual(run.record.outcome?.counts, tally);
  assert.equal(run.verdicts.length, run.record.selection?.found);
}

// Matrix runs: each of the nine states and each exit code 0, 1, 2, 3 through the CLI with the fake toolchain.
// Code 5 has a separate test below (it needs a gate during the run).
const COMPLETE = {
  source: comparisons(5),
  // Ascending ID: Killed (FAIL), Survived, Timeout (two timeouts and a passing control baseline), CompileError, Killed (ERROR with a test frame).
  attempts: ["tests-pass", "tests-fail", "tests-pass", "tests-hang", "tests-hang", "tests-pass", { compile: "compile-error-105" }, "assertion-error"],
  counts: counts({ Killed: 2, Survived: 1, Timeout: 1, CompileError: 1, Ignored: 5 }),
} as const;
const PARTIAL = {
  source: comparisons(4),
  attempts: ["tests-pass", "tests-fail", "tests-crash", "no-verdict"],
  counts: counts({ Killed: 1, RuntimeError: 1, Inconclusive: 1, "NotRun(limit)": 1, Ignored: 4 }),
} as const;
const INVALID = {
  source: comparisons(3),
  // Second mutant: two timeouts and a failing control baseline; the third stays Pending.
  attempts: ["tests-pass", "tests-fail", "tests-hang", "tests-hang", "tests-fail"],
  counts: counts({ Killed: 1, Inconclusive: 1, Pending: 1, Ignored: 3 }),
} as const;

const MATRIX: readonly {
  readonly name: string;
  readonly run: typeof COMPLETE | typeof PARTIAL | typeof INVALID;
  readonly args: readonly string[];
  readonly code: number;
  readonly completeness: string;
}[] = [
  { name: "complete without a threshold", run: COMPLETE, args: [], code: 0, completeness: "complete" },
  { name: "complete, score equal to the threshold", run: COMPLETE, args: ["--threshold", "75"], code: 0, completeness: "complete" },
  { name: "complete, score below the threshold", run: COMPLETE, args: ["--threshold", "75.5"], code: 1, completeness: "complete" },
  { name: "partial with a score above the threshold", run: PARTIAL, args: ["--limit", "3", "--threshold", "50"], code: 2, completeness: "partial" },
  { name: "partial without a threshold", run: PARTIAL, args: ["--limit", "3"], code: 2, completeness: "partial" },
  { name: "invalid with a score above the threshold", run: INVALID, args: ["--threshold", "10"], code: 3, completeness: "invalid" },
];

describe("run: matrix of C2 states, completeness and exit codes", () => {
  for (const { name, run: spec, args, code, completeness } of MATRIX) {
    it(`${name}: code ${code}`, (t) => {
      const run = runResults(t, spec.source, spec.attempts, args);

      assert.equal(run.result.code, code, run.result.stderr);
      assert.equal(run.record.outcome?.exitCode, code);
      assert.equal(run.record.outcome?.completeness, completeness);
      assert.deepEqual(run.record.outcome?.counts, spec.counts);
      assertCountedOnce(run);
    });
  }

  it("the matrix covers all nine states and codes 0, 1, 2, 3", () => {
    const states = new Set(MATRIX.flatMap(({ run }) => MUTANT_STATES.filter((state) => run.counts[state] > 0)));
    assert.deepEqual([...states].toSorted(), [...MUTANT_STATES].toSorted());
    assert.deepEqual([...new Set(MATRIX.map(({ code }) => code))].toSorted(), [0, 1, 2, 3]);
  });

  it("complete assessment: binding score (K + T) / (K + T + S), the threshold with the comparison result and a terminal summary", (t) => {
    const run = runResults(t, COMPLETE.source, COMPLETE.attempts, ["--threshold", "75.5"]);

    assert.deepEqual(run.record.outcome?.score, { kind: "percent", percent: 75, detected: 3, evaluated: 4, binding: true });
    assert.deepEqual(run.record.outcome?.threshold, { percent: 75.5, met: false });
    assert.equal(run.record.outcome?.missing, 0);
    assert.match(run.result.stdout, /Assessment complete: all mutants decided/);
    assert.match(
      run.result.stdout,
      /States: Killed 2, Survived 1, Timeout 1, CompileError 1, RuntimeError 0, Inconclusive 0, Pending 0, NotRun\(limit\) 0, Ignored 5/,
    );
    assert.match(run.result.stdout, /Mutation score: 75\.00% \(detected 3 of 4 assessed\)/);
    assert.match(run.result.stdout, /Threshold 75\.50%: not met/);
  });

  it("a score exactly equal to the threshold has no rounding error: 23 of 40 is 57.5%, not 57.49999…", (t) => {
    const attempts = ["tests-pass", ...Array.from({ length: 40 }, (_, i) => (i < 23 ? "tests-fail" : "tests-pass"))];
    const run = runResults(t, comparisons(40), attempts, ["--threshold", "57.5"]);

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.deepEqual(run.record.outcome?.score, { kind: "percent", percent: 57.5, detected: 23, evaluated: 40, binding: true });
    assert.match(run.result.stdout, /Mutation score: 57\.50% \(detected 23 of 40 assessed\)/);
    assert.match(run.result.stdout, /Threshold 57\.50%: met/);
  });

  it("a retry after a timeout creates no mutant and does not change the counts", (t) => {
    const run = runResults(t, COMPLETE.source, COMPLETE.attempts);

    const timeout = run.verdicts.find((verdict) => verdict.state === "Timeout");
    assert.deepEqual(timeout?.attempts, ["attempts/0001", "attempts/0002"]);
    assert.equal(run.record.outcome?.counts?.Timeout, 1);
    assert.equal(run.record.controlBaselines.length, 1);
    assert.equal(run.record.selection?.found, 10);
    assertCountedOnce(run);
  });

  it("partial assessment: a provisional subset score with a missing count, the threshold not compared", (t) => {
    const run = runResults(t, PARTIAL.source, PARTIAL.attempts, ["--limit", "3", "--threshold", "50"]);

    assert.deepEqual(run.record.outcome?.score, { kind: "percent", percent: 100, detected: 1, evaluated: 1, binding: false });
    assert.equal(run.record.outcome?.threshold, null);
    assert.equal(run.record.outcome?.missing, 3);
    assert.equal(run.record.outcome?.reason, "undecided mutants: RuntimeError 1, Inconclusive 1, NotRun(limit) 1");
    assert.match(run.result.stdout, /Assessment partial: undecided mutants/);
    assert.match(run.result.stdout, /Provisional mutation score, for the assessed subset only: 100\.00% .*undecided 3/);
    assert.doesNotMatch(run.result.stdout, /Threshold/);
  });

  it("invalid run: no binding score, the remaining mutants Pending with a reason", (t) => {
    const run = runResults(t, INVALID.source, INVALID.attempts, ["--threshold", "10"]);

    const outcome = run.record.outcome;
    assert.deepEqual(outcome?.score, { kind: "n/a", reason: outcome?.reason });
    assert.equal(outcome?.threshold, null);
    const pending = run.verdicts.filter((verdict) => verdict.state === "Pending");
    assert.equal(pending.length, 1);
    assert.match(pending[0]?.reason ?? "", /control baseline control-baseline\/attempts\/0001 did not pass, so the mutant was not run/);
    assert.match(run.result.stdout, /Assessment invalid \(invalid run\): invalid run: after the timeout of mutant/);
    assert.match(run.result.stdout, /Mutation score: N\/A, an invalid run has no binding score/);
  });
});

describe("run: a zero denominator gives N/A with a cause", () => {
  it("only CompileError: complete assessment, N/A, code 0 without a threshold", (t) => {
    const run = runResults(t, comparisons(2), ["tests-pass", { compile: "compile-error-105" }, { compile: "compile-error-105" }]);

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.equal(run.record.outcome?.completeness, "complete");
    assert.deepEqual(run.record.outcome?.score, {
      kind: "n/a",
      reason: "no mutant is Killed, Survived or Timeout, so there is nothing to assess (assessed = 0)",
    });
    assert.match(run.result.stdout, /Mutation score: N\/A \(no mutant is Killed, Survived or Timeout/);
  });

  it("N/A with a threshold set does not meet it: code 1", (t) => {
    const run = runResults(t, comparisons(2), ["tests-pass", { compile: "compile-error-105" }, { compile: "compile-error-105" }], ["--threshold", "50"]);

    assert.equal(run.result.code, 1, run.result.stderr);
    assert.deepEqual(run.record.outcome?.threshold, { percent: 50, met: false });
  });

  it("no mutants in scope: N/A with a cause, code 0", (t) => {
    const run = runResults(t, NO_OPERATORS, ["tests-pass"]);

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.equal(run.record.selection?.found, 0);
    assert.deepEqual(run.record.outcome?.score, { kind: "n/a", reason: "no mutants in scope" });
  });
});

describe("run: Killed needs evidence of entering a test and lists all failed tests", () => {
  const killed = (run: ResultsRun): Extract<VerdictRecord, { state: "Killed" }> => {
    const [verdict] = run.verdicts.filter((candidate) => candidate.state !== "Ignored");
    assert.ok(verdict?.state === "Killed", verdict?.reason);
    return verdict;
  };

  it("FAIL and ERROR with a test frame: both tests detect, with messages and transcript lines", (t) => {
    const run = runResults(t, comparisons(1), ["tests-pass", "fail-and-error"]);

    const verdict = killed(run);
    assert.deepEqual(verdict.detectedBy, ["b2_first", "b2_second"]);
    const [first, second] = verdict.failedTests;
    assert.deepEqual(first, {
      name: "b2_first",
      status: "FAIL",
      lines: { first: 2, last: 4 },
      messages: RETURNED_FALSE,
      entry: { kind: "returned-false", line: 4 },
    });
    assert.equal(second?.status, "ERROR");
    assert.deepEqual(second?.messages, ASSERTION_IN_SECOND.filter((line) => line !== "").map((line) => line.trimEnd()));
    const dir = run.record.mutants.find((entry) => entry.id === verdict.id)?.dir ?? "";
    const lines = readFileSync(join(runDirOf(run.project), dir, verdict.transcript), "utf8").split("\n");
    assert.equal(lines[(second?.entry?.line ?? 0) - 1], FRAME_SECOND);
    assert.equal(lines[(second?.lines.first ?? 0) - 1], "Executing test b2_second...");
    assert.equal(lines[(second?.lines.last ?? 0) - 1], "ERROR");
  });

  it("ERROR without a test frame does not detect but stays on the failed list", (t) => {
    const run = runResults(t, comparisons(1), ["tests-pass", "fail-and-error-without-entry"]);

    const verdict = killed(run);
    assert.deepEqual(verdict.detectedBy, ["b2_first"]);
    assert.deepEqual(verdict.failedTests.map((test) => [test.name, test.status, test.entry?.kind ?? null]), [
      ["b2_first", "FAIL", "returned-false"],
      ["b2_second", "ERROR", null],
    ]);
    assert.match(verdict.reason, /tests detected the change: b2_first FAIL$/);
  });

  it("the only failed test without entry evidence: Inconclusive, not Killed", (t) => {
    const run = runResults(t, comparisons(1), ["tests-pass", "error-without-entry"]);

    const [verdict] = run.verdicts.filter((candidate) => candidate.state !== "Ignored");
    assert.equal(verdict?.state, "Inconclusive");
    assert.match(verdict?.reason ?? "", /b2_first ERROR without evidence of entering the test body/);
    assert.equal(run.result.code, 2);
  });

  it("an assertion in a test (B4 recording): ERROR with a test frame yields Killed", (t) => {
    const run = runResults(t, comparisons(1), ["tests-pass", "assertion-error"]);

    const verdict = killed(run);
    assert.deepEqual(verdict.detectedBy, ["b2_first"]);
    assert.equal(verdict.failedTests[0]?.entry?.kind, "stack-frame");
  });
});

describe("run: unexpected internal error", () => {
  it("code 5, run.json with the reason, and the started attempt's evidence stays", { timeout: 60_000 }, async (t) => {
    const project = resultsProject(t, comparisons(1));
    let mutantDir = "";
    const result = await fakeRunGated(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: sequence("tests-pass", "tests-fail-gate"),
      synthetic: SYNTHETIC,
      // The CLI is stopped in the first mutant attempt's tests; a taken verdict.json makes writing the result (flag wx) fail.
      gate: {
        scenario: "tests-fail-gate",
        whileHeld: () => {
          const runDir = runDirOf(project);
          const selected = runRecord(project)
            .mutants.map((entry) => ({ entry, mutant: readJson<PlannedMutant>(join(runDir, entry.dir, "mutant.json")) }))
            .find(({ mutant }) => mutant.disposition.state === "Pending");
          assert.ok(selected !== undefined);
          mutantDir = join(runDir, selected.entry.dir);
          writeFileSync(join(mutantDir, "verdict.json"), "{}\n");
        },
      },
    });

    assert.equal(result.code, 5, result.stderr);
    assert.match(result.stderr, /unexpected internal error/);
    const outcome = runRecord(project).outcome;
    assert.equal(outcome?.exitCode, 5);
    assert.match(outcome?.reason ?? "", /EEXIST/);
    assert.equal(outcome?.completeness, null);
    for (const file of ["compile.json", "tests.json", "tests.stdout.log", "parse.json"]) {
      assert.ok(existsSync(join(mutantDir, "attempts", "0001", file)), file);
    }
  });
});

// #73, point 6 (from #68): a wrong MUTAMONKEY_FAKE_TOOLCHAIN is an input error of whoever writes the test, not a tool bug.
describe("run and preview: a wrong MUTAMONKEY_FAKE_TOOLCHAIN value", () => {
  const cases = [
    { name: "a missing file", content: null, message: /MUTAMONKEY_FAKE_TOOLCHAIN: cannot read .*program\.json/ },
    { name: "no recordings field", content: "{}\n", message: /MUTAMONKEY_FAKE_TOOLCHAIN: .*program\.json requires a "recordings" field/ },
    { name: "a null scenario list", content: '{ "recordings": ".", "compile": null }\n', message: /MUTAMONKEY_FAKE_TOOLCHAIN: .*program\.json: field "compile" must be a list/ },
  ] as const;
  for (const command of ["run", "preview"] as const) {
    for (const { name, content, message } of cases) {
      it(`${command}, ${name}: code 4 with a message, without a stack trace`, (t) => {
        const project = loopProject(t);
        const program = join(project, "program.json");
        if (content !== null) writeFileSync(program, content);
        const args = command === "run" ? ["run"] : ["preview", "--key", "test.der"];
        const result = runCli([...args, "--sdk", stubSdk(t)], { cwd: project, env: { MUTAMONKEY_FAKE_TOOLCHAIN: program } });

        assert.equal(result.code, 4, result.stderr);
        assert.match(result.stderr, message);
        assert.doesNotMatch(result.stderr, /unexpected internal error|\n {4}at /);
        if (command === "run") assert.equal(runRecord(project).outcome?.exitCode, 4);
      });
    }
  }
});

describe("run: run.json records the run's provenance", () => {
  it("versions, device, flags, catalogue, config and input hashes, times, limits, reason, completeness and score", (t) => {
    const run = runResults(t, comparisons(1), ["tests-pass", "tests-fail"], ["--limit", "5", "--timeout-test", "7"]);

    const record = run.record;
    const configPath = join(run.project, "mutamonkey.config.json");
    assert.equal(record.tool.version, readJson<{ version: string }>(join(REPO_ROOT, "package.json")).version);
    assert.equal(record.node, process.version);
    assert.equal(record.sdkVersion, "9.2.0");
    assert.equal(record.device, "venu441mm");
    assert.deepEqual(record.compile, { typeCheckLevel: 3, optimization: 0 });
    assert.equal(record.catalogue.version, "initial-1");
    assert.match(record.catalogue.sha256, /^[0-9a-f]{64}$/);
    assert.equal(record.config.path, configPath);
    assert.equal(record.config.sha256, createHash("sha256").update(readFileSync(configPath)).digest("hex"));
    assert.match(record.config.identity, /^[0-9a-f]{64}$/);
    assert.equal(record.config.identitySchema, "config-identity-2");
    assert.match(record.input.manifestSha256, /^[0-9a-f]{64}$/);
    assert.ok(Date.parse(record.startedAt) <= Date.parse(record.finishedAt ?? ""));
    assert.equal(record.limit, 5);
    assert.deepEqual(record.timeoutsMs, { build: 90_000, start: 30_000, test: 7_000 });
    assert.equal(record.outcome?.reason, "all mutants decided");
    assert.equal(record.outcome?.completeness, "complete");
    assert.deepEqual(record.outcome?.score, { kind: "percent", percent: 100, detected: 1, evaluated: 1, binding: true });
  });
});
