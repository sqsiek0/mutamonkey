import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Mutant } from "../src/mutation/planner.ts";
import type { Verdict } from "../src/run/classify.ts";
import type { VerdictRecord } from "../src/run/verdict-record.ts";
import { projectDir, stubSdk, type CliResult } from "./helpers/cli.ts";
import { fakeRun, readJson, runDirOf, runRecord, type Program } from "./helpers/fake-run.ts";

const GOAL = "source/GoalBoundary.mc";
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

type MutantVerdict = VerdictRecord;

type B3Run = {
  readonly project: string;
  readonly result: CliResult;
  readonly runDir: string;
  readonly mutants: readonly Mutant[];
};

// B3 fixture: one application file with a single `completed >= target` and the native test goal_at_threshold.
// The full initial-1 catalogue yields two mutants from that token: >= to > and >= to <.
function runB3(t: TestContext, program: Program, prepare?: (project: string) => void, args: readonly string[] = []): B3Run {
  const project = projectDir(t, "b3-boundary");
  prepare?.(project);
  const result = fakeRun(t, ["--sdk", stubSdk(t), ...args], { cwd: project, program });
  const runDir = runDirOf(project);
  const mutants = existsSync(join(runDir, "mutants"))
    ? readdirSync(join(runDir, "mutants")).map((dir) => readJson<Mutant>(join(runDir, "mutants", dir, "mutant.json")))
    : [];
  return { project, result, runDir, mutants };
}

const boundaryMutants = (run: B3Run): readonly Mutant[] => {
  assert.equal(run.mutants.length, 2, run.result.stderr);
  assert.deepEqual(new Set(run.mutants.map((mutant) => mutant.edit.replacement)), new Set([">", "<"]));
  return run.mutants;
};

const mutantReplacing = (run: B3Run, replacement: string): Mutant => {
  const mutant = boundaryMutants(run).find((candidate) => candidate.edit.replacement === replacement);
  assert.ok(mutant !== undefined, replacement);
  return mutant;
};

const attemptDir = (run: B3Run, mutant: Mutant): string => join(run.runDir, "mutants", mutant.dir, "attempts", "0001");
const verdictOf = (run: B3Run, mutant: Mutant): MutantVerdict =>
  readJson<MutantVerdict>(join(run.runDir, "mutants", mutant.dir, "verdict.json"));

// The baseline takes the first recording of each queue, and the two >= mutants take one more each.
const passingBaselineAnd = (mutant: { compile?: string; runTests?: string }): Program => {
  const compile = mutant.compile ?? "compile-pass";
  const runTests = mutant.runTests ?? "tests-pass";
  return {
    compile: ["compile-pass", compile, compile],
    startSimulator: ["simulator-start", "simulator-start", "simulator-start"],
    runTests: ["tests-pass", runTests, runTests],
  };
};

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

describe("run: mutant states with the fake toolchain", () => {
  const cases: readonly { name: string; program: Program; state: Verdict["state"]; code: number }[] = [
    { name: "a test detects the change", program: passingBaselineAnd({ runTests: "tests-fail" }), state: "Killed", code: 0 },
    { name: "all tests pass", program: passingBaselineAnd({}), state: "Survived", code: 0 },
    { name: "the compiler rejects the mutant", program: passingBaselineAnd({ compile: "compile-error-105" }), state: "CompileError", code: 0 },
    { name: "the test process dies from a signal", program: passingBaselineAnd({ runTests: "tests-crash" }), state: "RuntimeError", code: 2 },
    { name: "the mutant transcript has no verdict", program: passingBaselineAnd({ runTests: "no-verdict" }), state: "Inconclusive", code: 2 },
    {
      name: "the mutant ran different tests than the baseline",
      program: passingBaselineAnd({ runTests: "exit-1-pass" }),
      state: "Inconclusive",
      code: 2,
    },
  ];

  for (const { name, program, state, code } of cases) {
    it(`${name}: ${state}, code ${code}`, (t) => {
      const run = runB3(t, program);

      assert.equal(run.result.code, code, run.result.stderr);
      for (const mutant of boundaryMutants(run)) {
        const verdict = verdictOf(run, mutant);
        assert.equal(verdict.state, state, verdict.reason);
        assert.deepEqual(verdict.attempts, ["attempts/0001"]);
      }
    });
  }

  it("Killed points to the failing test, and baseline and mutant attempts have separate directories with full evidence", (t) => {
    const run = runB3(t, passingBaselineAnd({ runTests: "tests-fail" }));

    const mutants = boundaryMutants(run);
    for (const mutant of mutants) {
      const verdict = verdictOf(run, mutant);
      assert.ok(verdict.state === "Killed");
      assert.deepEqual(verdict.detectedBy, ["b2_first"]);
      assert.deepEqual(verdict.failedTests, [
        {
          name: "b2_first",
          status: "FAIL",
          lines: { first: 2, last: 4 },
          messages: ["DEBUG (19:50): B2_PAYLOAD=RETURN-FALSE;TEST=first"],
          entry: { kind: "returned-false", line: 4 },
        },
      ]);
      assert.equal(verdict.transcript, "attempts/0001/tests.stdout.log");
      const transcript = readFileSync(join(run.runDir, "mutants", mutant.dir, verdict.transcript), "utf8").split("\n");
      assert.equal(transcript[1], "Executing test b2_first...");
    }
    const evidence = [
      "compile.json", "compile.stdout.log", "compile.stderr.log", "program.json",
      "simulator.stdout.log", "simulator.stderr.log", "tests.json", "tests.stdout.log", "tests.stderr.log", "parse.json",
    ];
    const dirs = [join(run.runDir, "baseline", "attempts", "0001"), ...mutants.map((mutant) => attemptDir(run, mutant))];
    for (const dir of dirs) {
      for (const file of evidence) assert.ok(existsSync(join(dir, file)), `${dir}/${file}`);
      assert.equal(readJson<{ simulator: { tmpDir: string } }>(join(dir, "tests.json")).simulator.tmpDir, "simulator-tmp");
      assert.ok(existsSync(join(dir, "simulator-tmp")), `${dir}: private simulator TMPDIR`);
    }
    const record = runRecord(run.project);
    assert.deepEqual(record.baseline, { attempt: "baseline/attempts/0001", valid: true, expectedTests: ["b2_first", "b2_second"] });
    assert.deepEqual(record.mutants, mutants.map((mutant) => ({ id: mutant.id, dir: `mutants/${mutant.dir}` })));
    assert.equal(record.outcome?.completeness, "complete");
  });

  it("test client exit 1 with a PASSED verdict does not yield Killed", (t) => {
    const run = runB3(t, {
      compile: ["compile-pass", "compile-pass", "compile-pass"],
      startSimulator: ["simulator-start", "simulator-start", "simulator-start"],
      runTests: ["exit-1-pass", "exit-1-pass", "exit-1-pass"],
    });

    for (const mutant of boundaryMutants(run)) {
      assert.equal(verdictOf(run, mutant).state, "Survived");
      const tests = readJson<{ process: { exitCode: number } }>(join(attemptDir(run, mutant), "tests.json"));
      assert.equal(tests.process.exitCode, 1);
    }
  });

  it("no PRG after compilation with code 0 rules out the test phase", (t) => {
    const run = runB3(t, {
      compile: ["compile-pass", "compile-no-prg", "compile-no-prg"],
      startSimulator: ["simulator-start"],
      runTests: ["tests-pass"],
    });

    assert.equal(run.result.code, 2, run.result.stderr);
    for (const mutant of boundaryMutants(run)) {
      assert.equal(verdictOf(run, mutant).state, "Inconclusive");
      const files = readdirSync(attemptDir(run, mutant));
      assert.ok(files.includes("compile.json"));
      assert.deepEqual(
        files.filter((file) => /^(program|tests|parse|simulator)\./.test(file)),
        [],
        "an attempt without a fresh PRG has no test evidence",
      );
      const compile = readJson<{ process: { exitCode: number }; programAfter: unknown }>(join(attemptDir(run, mutant), "compile.json"));
      assert.equal(compile.process.exitCode, 0);
      assert.equal(compile.programAfter, null);
    }
  });
});

describe("run: an invalid baseline stops the study with code 3", () => {
  const cases: readonly { name: string; program: Program }[] = [
    { name: "the baseline fails", program: { compile: ["compile-pass"], startSimulator: ["simulator-start"], runTests: ["tests-fail"] } },
    { name: "no tests", program: { compile: ["compile-pass"], startSimulator: ["simulator-start"], runTests: ["no-tests"] } },
    { name: "no verdict", program: { compile: ["compile-pass"], startSimulator: ["simulator-start"], runTests: ["no-verdict"] } },
    { name: "the baseline does not compile", program: { compile: ["compile-error-100"] } },
  ];

  for (const { name, program } of cases) {
    it(`${name}: code 3, an explanation and no mutant attempt`, (t) => {
      const run = runB3(t, program);

      assert.equal(run.result.code, 3, run.result.stderr);
      assert.match(run.result.stderr, /invalid run: the baseline must pass/);
      for (const mutant of boundaryMutants(run)) {
        assert.equal(existsSync(join(run.runDir, "mutants", mutant.dir, "attempts")), false);
        const verdict = verdictOf(run, mutant);
        assert.equal(verdict.state, "Pending");
        assert.match(verdict.reason, /baseline baseline\/attempts\/0001 did not pass, so the mutant was not run/);
        assert.deepEqual(verdict.attempts, []);
      }
      const record = runRecord(run.project);
      assert.equal(record.baseline?.valid, false);
      assert.equal(record.outcome?.completeness, "invalid");
      assert.equal(record.outcome?.counts?.Pending, 2);
      assert.equal(record.outcome?.score?.kind, "n/a");
    });
  }
});

describe("run: the >= to > mutant and its identity", () => {
  const SURVIVES = passingBaselineAnd({});

  it("the terminal shows file, line and UTF-16 column from 1 and the exact change", (t) => {
    const run = runB3(t, passingBaselineAnd({ runTests: "tests-fail" }));

    for (const mutant of boundaryMutants(run)) {
      assert.match(run.result.stdout, new RegExp(`\\[\\d/2\\] ${mutant.dir}  \\w+  ${GOAL}:5:26  >= → ${mutant.edit.replacement}  Killed: .*\\(\\d+\\.\\d s, attempts 1\\)`));
    }
    assert.match(run.result.stdout, /column in UTF-16 units/);
    assert.match(run.result.stdout, /Baseline: passes, tests \(2\): b2_first, b2_second/);
  });

  it("the ID is the SHA-256 of the canonical mutant-id-1 record, and the directory is its 12-character prefix", (t) => {
    const run = runB3(t, SURVIVES);

    const fileSha256 = sha256(readFileSync(join(run.project, GOAL)));
    for (const replacement of [">", "<"]) {
      const mutant = mutantReplacing(run, replacement);
      const canonical = `{"end":159,"fileSha256":"${fileSha256}","original":">=","path":"${GOAL}","replacement":"${replacement}","start":157}`;
      assert.equal(mutant.id, sha256(canonical));
      assert.equal(mutant.dir, mutant.id.slice(0, 12));
      assert.deepEqual(mutant.location, { line: 5, column: 26, columnUnit: "utf-16" });
    }
  });

  it("LF, CRLF and BOM with CRLF give the same range and a different fileSha256, and the edit keeps the file bytes", (t) => {
    const variants = {
      lf: (bytes: Buffer) => bytes,
      crlf: (bytes: Buffer) => Buffer.from(bytes.toString("utf8").replaceAll("\n", "\r\n")),
      "bom-crlf": (bytes: Buffer) => Buffer.concat([BOM, Buffer.from(bytes.toString("utf8").replaceAll("\n", "\r\n"))]),
    };
    const results = Object.entries(variants).map(([name, transform]) => {
      let original: Buffer = Buffer.alloc(0);
      const run = runB3(t, SURVIVES, (project) => {
        original = transform(readFileSync(join(project, GOAL)));
        writeFileSync(join(project, GOAL), original);
      }, ["--keep-workspaces"]);
      const mutants = boundaryMutants(run).map((mutant) => ({
        replacement: mutant.edit.replacement as string,
        id: mutant.id,
        fileSha256: mutant.edit.fileSha256,
        start: mutant.edit.start,
        end: mutant.edit.end,
        location: mutant.location,
        mutated: readFileSync(join(attemptDir(run, mutant), "workspace", GOAL)),
      }));
      return { name, original, mutants };
    });

    for (const { name, original, mutants } of results) {
      for (const mutant of mutants) {
        assert.deepEqual([mutant.start, mutant.end], [157, 159], `${name} ${mutant.replacement}`);
        assert.deepEqual(mutant.location, { line: 5, column: 26, columnUnit: "utf-16" }, `${name} ${mutant.replacement}`);
        assert.equal(mutant.fileSha256, sha256(original), `${name} ${mutant.replacement}`);
        const expected = Buffer.from(
          original.toString("latin1").replace("completed >= target", `completed ${mutant.replacement} target`),
          "latin1",
        );
        assert.ok(mutant.mutated.equals(expected), `${name} ${mutant.replacement}: only the operator changed`);
      }
    }
    // Each source variant has a different file hash, so both mutants have different IDs in every variant.
    assert.equal(new Set(results.flatMap((result) => result.mutants.map((mutant) => mutant.fileSha256))).size, 3);
    assert.equal(new Set(results.flatMap((result) => result.mutants.map((mutant) => mutant.id))).size, 6);
  });

  it("an operator in a comment and a string is not a mutation site, and the range points to the operator token", (t) => {
    const source = [
      "using Toybox.Lang;",
      "",
      "module GoalBoundary {",
      "    // completed >= target",
      "    function isReached(completed as Lang.Number, target as Lang.Number) as Lang.Boolean {",
      '        var note = "completed >= target";',
      "        return (completed) /* >= */ >= target;",
      "    }",
      "}",
      "",
    ].join("\n");
    const run = runB3(t, SURVIVES, (project) => writeFileSync(join(project, GOAL), source));

    const start = source.lastIndexOf(">=");
    for (const mutant of boundaryMutants(run)) {
      assert.deepEqual([mutant.edit.start, mutant.edit.end], [start, start + 2]);
      assert.deepEqual(mutant.location, { line: 7, column: start - source.lastIndexOf("\n", start), columnUnit: "utf-16" });
    }
  });
});
