import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { REPO_ROOT, projectDir, runCli, stubSdk } from "./helpers/cli.ts";
import { fakeRun, readJson, runDirOf, runRecord } from "./helpers/fake-run.ts";

// The default timeouts come from measuring a full run of the validation project (docs/validation.md).
// The test pins them in three places: `run` behaviour, help and documentation. Changing one without the others stops
// it, so a new limit takes a deliberate decision and updated reasoning.
const DEFAULTS_MS = { build: 90_000, start: 30_000, test: 50_000 } as const;
const DEFAULTS_SECONDS = { build: 90, start: 30, test: 50 } as const;

// A passing baseline and two B3 mutants without failures.
const PASSING = {
  compile: ["compile-pass", "compile-pass", "compile-pass"],
  startSimulator: ["simulator-start", "simulator-start", "simulator-start"],
  runTests: ["tests-pass", "tests-pass", "tests-pass"],
};

// Limits recorded in every attempt of the run: baseline, mutant attempts, retries and control baselines.
function limitsOfAttempts(project: string): readonly unknown[] {
  const runDir = runDirOf(project);
  return readdirSync(runDir, { recursive: true })
    .map(String)
    .filter((path) => /(?:^|\/)attempts\/\d+\/attempt\.json$/.test(path))
    .map((path) => readJson<{ readonly build: { readonly timeoutsMs: unknown } }>(join(runDir, path)).build.timeoutsMs);
}

describe("default timeouts", () => {
  it("run without flags and without a timeouts section uses the measured limits in every attempt and records them in run.json", (t) => {
    const project = projectDir(t, "b3-boundary");

    const result = fakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program: PASSING });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(runRecord(project).timeoutsMs, DEFAULTS_MS);
    assert.deepEqual(limitsOfAttempts(project), [DEFAULTS_MS, DEFAULTS_MS, DEFAULTS_MS]);
  });

  it("config and flag replace individual limits, and the others stay at their defaults", (t) => {
    const project = projectDir(t, "b3-boundary");
    const config = join(project, "mutamonkey.config.json");
    writeFileSync(config, JSON.stringify({ ...readJson<Record<string, unknown>>(config), timeouts: { test: 45 } }));

    const result = fakeRun(t, ["--sdk", stubSdk(t), "--timeout-start", "12"], { cwd: project, program: PASSING });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(runRecord(project).timeoutsMs, { build: 90_000, start: 12_000, test: 45_000 });
    assert.deepEqual(limitsOfAttempts(project), [
      { build: 90_000, start: 12_000, test: 45_000 },
      { build: 90_000, start: 12_000, test: 45_000 },
      { build: 90_000, start: 12_000, test: 45_000 },
    ]);
  });

  it("help shows the default limit for every flag", (t) => {
    const result = runCli(["run", "--help"], { cwd: projectDir(t) });

    assert.equal(result.code, 0);
    const descriptions: Record<keyof typeof DEFAULTS_SECONDS, string> = {
      build: "build timeout in seconds",
      start: "simulator start timeout in seconds",
      test: "test timeout in seconds",
    };
    for (const phase of ["build", "start", "test"] as const) {
      assert.match(result.stdout, new RegExp(`^  --timeout-${phase} <s> +${descriptions[phase]} \\(default ${DEFAULTS_SECONDS[phase]}\\)$`, "m"));
    }
  });

  it("the documentation gives the same default limits", () => {
    const doc = readFileSync(join(REPO_ROOT, "docs", "validation.md"), "utf8");
    const sentence = `The default timeouts are ${DEFAULTS_SECONDS.build} s for builds, ${DEFAULTS_SECONDS.start} s for simulator startup, and ${DEFAULTS_SECONDS.test} s for tests.`;

    assert.ok(doc.includes(sentence), "docs/validation.md must state default limits matching this test, with the reasoning");
  });

  it("warns on stderr when baseline tests exceed half of --timeout-test, and stays silent with enough headroom", (t) => {
    const passStdout = readFileSync(join(REPO_ROOT, "test", "fixtures", "toolchain", "recordings", "tests-pass", "stdout.log"), "utf8");
    const slowProject = projectDir(t, "b3-boundary");
    const slow = fakeRun(t, ["--sdk", stubSdk(t), "--timeout-test", "1"], {
      cwd: slowProject,
      program: {
        compile: ["compile-pass", "compile-pass", "compile-pass"],
        startSimulator: ["simulator-start", "simulator-start", "simulator-start"],
        runTests: ["slow-baseline-pass", "tests-pass", "tests-pass"],
      },
      synthetic: [
        {
          scenario: "slow-baseline-pass",
          operation: "runTests",
          termination: "process-exit",
          exitCode: 1,
          signal: null,
          stdout: passStdout,
          holdMs: 650,
        },
      ],
    });

    assert.equal(slow.code, 0, slow.stderr);
    assert.match(slow.stderr, /warning: baseline tests took .*, which is over half of the 1\.0 s test timeout/);

    const fastProject = projectDir(t, "b3-boundary");
    const fast = fakeRun(t, ["--sdk", stubSdk(t), "--timeout-test", "1"], {
      cwd: fastProject,
      program: PASSING,
    });

    assert.equal(fast.code, 0, fast.stderr);
    assert.doesNotMatch(fast.stderr, /warning: baseline tests took/);
    assert.doesNotMatch(fast.stderr, /warning: output directory/);

    const insideProject = projectDir(t, "b3-boundary");
    const inside = fakeRun(t, ["--sdk", stubSdk(t), "--out", "source/out"], {
      cwd: insideProject,
      program: PASSING,
    });
    assert.equal(inside.code, 0, inside.stderr);
    assert.match(inside.stderr, /warning: output directory .* lies inside Jungle sourcePath "source"/);
  });
});
