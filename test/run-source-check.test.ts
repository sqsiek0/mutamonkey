import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { VerdictRecord } from "../src/run/verdict-record.ts";
import type { SourceCheckRecord } from "../src/run/source-check.ts";
import { projectDir, runCli, stubSdk, type CliResult } from "./helpers/cli.ts";
import { fakeRun, readJson, runDirOf, runRecord, startFakeRun, type Program, type SyntheticRecording } from "./helpers/fake-run.ts";
import { waitFor } from "./helpers/wait.ts";

// The b3-boundary fixture builds these files (sourcePath = source;tests).
const PLAN_FILES = ["source/BoundaryApp.mc", "source/GoalBoundary.mc", "tests/GoalBoundaryTest.mc"];

// A run directory as mutamonkey names it: a UTC timestamp and a random suffix.
const RUN_DIR_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
const RUN_DIR_MARKER = ".mutamonkey-run";
const STALL_PRELOAD = resolve(dirname(fileURLToPath(import.meta.url)), "helpers", "stall.ts");

// Baseline and both >= mutants pass: Survived, code 0.
const PASSING: Program = {
  compile: ["compile-pass", "compile-pass", "compile-pass"],
  startSimulator: ["simulator-start", "simulator-start", "simulator-start"],
  runTests: ["tests-pass", "tests-pass", "tests-pass"],
};

const listing = (scenario: string, sources: readonly string[] | undefined, extra: Partial<SyntheticRecording> = {}): SyntheticRecording => ({
  scenario,
  operation: "listSources",
  termination: "process-exit",
  exitCode: 0,
  signal: null,
  stdout: "BUILD SUCCESSFUL\n",
  ...(sources === undefined ? {} : { sources }),
  ...extra,
});

type CheckedRun = { readonly project: string; readonly result: CliResult; readonly runDir: string; readonly check: SourceCheckRecord };

function checkedRun(t: TestContext, recording: SyntheticRecording | null, program: Program = PASSING, project = projectDir(t, "b3-boundary")): CheckedRun {
  const result = fakeRun(t, ["--sdk", stubSdk(t)], {
    cwd: project,
    program: { ...program, listSources: recording === null ? [] : [recording.scenario] },
    synthetic: recording === null ? [] : [recording],
  });
  const runDir = runDirOf(project);
  return { project, result, runDir, check: readJson<SourceCheckRecord>(join(runDir, "source-check.json")) };
}

describe("run: the compiler's source list against the plan", () => {
  it("equal lists, in any order and through `./`: the run continues and keeps the evidence", (t) => {
    const run = checkedRun(t, listing("listed", ["tests/GoalBoundaryTest.mc", "./source/GoalBoundary.mc", "source/BoundaryApp.mc"]));

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /source files/);
    assert.match(run.result.stdout, /^Stage: source check/m);
    assert.deepEqual(run.check.result, { kind: "equal" });
    assert.deepEqual(run.check.plan, PLAN_FILES);
    assert.deepEqual(run.check.compiler, PLAN_FILES);
    assert.equal(run.check.process?.exitCode, 0);
    assert.equal(typeof run.check.process?.durationMs, "number");
    const argv = run.check.process?.argv ?? [];
    assert.deepEqual(argv.slice(-4, -1), ["--debug-log-level", "1", "--debug-log-output"]);
    assert.equal(argv[argv.indexOf("-f") + 1], join(run.project, "monkey.jungle"));
    assert.match(readFileSync(join(run.runDir, run.check.configFile ?? "missing"), "utf8"), /^Project Source Files: $/m);
    assert.equal(readFileSync(join(run.runDir, "source-check", "stdout.log"), "utf8"), "BUILD SUCCESSFUL\n");
  });

  it("a file the compiler builds and the plan lacks: code 4 with the file named, before the baseline", (t) => {
    const run = checkedRun(t, listing("listed", [...PLAN_FILES, "source/linked/More.mc"]), {});

    assert.equal(run.result.code, 4, run.result.stderr);
    assert.match(run.result.stderr, /monkey\.jungle: the compiler builds other source files for device "\w+" than the plan has/);
    assert.match(run.result.stderr, /^ {2}built by the compiler, missing from the plan:\n {4}source\/linked\/More\.mc$/m);
    assert.doesNotMatch(run.result.stderr, /in the plan, not built/);
    assert.doesNotMatch(run.result.stderr, /earlier run/);
    assert.match(run.result.stderr, /No mutants were run\. Evidence: .*source-check\.json/);
    assert.deepEqual(run.check.result, { kind: "differs", missingFromPlan: ["source/linked/More.mc"], extraInPlan: [] });
    assertStoppedBeforeBaseline(run);
  });

  it("a file the plan has and the compiler does not build: code 4 with the file named", (t) => {
    const run = checkedRun(t, listing("listed", ["source/BoundaryApp.mc", "source/GoalBoundary.mc"]), {});

    assert.equal(run.result.code, 4, run.result.stderr);
    assert.match(run.result.stderr, /^ {2}in the plan, not built by the compiler:\n {4}tests\/GoalBoundaryTest\.mc$/m);
    assert.doesNotMatch(run.result.stderr, /missing from the plan/);
    assert.deepEqual(run.check.result, { kind: "differs", missingFromPlan: [], extraInPlan: ["tests/GoalBoundaryTest.mc"] });
    assertStoppedBeforeBaseline(run);
  });

  it("a file outside the project is named by its absolute path", (t) => {
    const run = checkedRun(t, listing("listed", [...PLAN_FILES, "../shared/Outside.mc"]), {});

    assert.equal(run.result.code, 4, run.result.stderr);
    const outside = join(run.project, "..", "shared", "Outside.mc");
    assert.deepEqual(run.check.result, { kind: "differs", missingFromPlan: [outside], extraInPlan: [] });
    assert.ok(run.result.stderr.includes(`\n    ${outside}\n`), run.result.stderr);
  });

  // The plan leaves the output directory out and warns about it; the compiler build of the project reads the input
  // copies from marker-bearing run directories there. They are the tool's own files, not files the plan missed.
  it("--out inside the source path: an earlier marker-bearing run directory's copy is set aside, and the run continues", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const sdk = stubSdk(t);
    const planned = runCli(["plan", "--sdk", sdk, "--out", out], { cwd: project });
    assert.equal(planned.code, 0, planned.stderr);
    const [earlier] = readdirSync(out);
    assert.ok(earlier !== undefined && lstatSync(join(out, earlier, RUN_DIR_MARKER)).isFile());
    const copy = `source/out/${earlier}/input/source/GoalBoundary.mc`;
    const recording = listing("listed", [...PLAN_FILES, copy]);
    const result = fakeRun(t, ["--sdk", sdk, "--out", out], { cwd: project, program: { ...PASSING, listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: output directory/);
    const [run] = readdirSync(out).filter((name) => name !== earlier);
    assert.ok(run !== undefined && lstatSync(join(out, run, RUN_DIR_MARKER)).isFile());
    const check = readJson<SourceCheckRecord>(join(out, run, "source-check.json"));
    assert.deepEqual(check.result, { kind: "equal" });
    assert.deepEqual(check.compiler, PLAN_FILES);
    assert.deepEqual(check.inOutputDirectory, [copy]);
  });

  it("an earlier marked run directory's attempt workspace copies under --out are set aside: equal, exit 0", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const sdk = stubSdk(t);
    const planned = runCli(["plan", "--sdk", sdk, "--out", out], { cwd: project });
    assert.equal(planned.code, 0, planned.stderr);
    const [earlier] = readdirSync(out);
    assert.ok(earlier !== undefined);
    const baselineCopy = `source/out/${earlier}/baseline/attempts/0001/workspace/source/GoalBoundary.mc`;
    const mutantCopy = `source/out/${earlier}/mutants/09f30b18f7c9/attempts/0001/workspace/source/GoalBoundary.mc`;
    for (const rel of [baselineCopy, mutantCopy]) {
      mkdirSync(dirname(join(project, rel)), { recursive: true });
      writeFileSync(join(project, rel), readFileSync(join(project, "source", "GoalBoundary.mc")));
    }
    const recording = listing("listed", [...PLAN_FILES, baselineCopy, mutantCopy]);
    const result = fakeRun(t, ["--sdk", sdk, "--out", out], { cwd: project, program: { ...PASSING, listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 0, result.stderr);
    const [run] = readdirSync(out).filter((name) => name !== earlier);
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "equal" });
    assert.deepEqual(check.compiler, PLAN_FILES);
    assert.deepEqual(check.inOutputDirectory, [baselineCopy, mutantCopy].toSorted());
  });

  it("a file placed beside input/ inside a marked run directory under --out: code 4, missingFromPlan includes it", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const sdk = stubSdk(t);
    const planned = runCli(["plan", "--sdk", sdk, "--out", out], { cwd: project });
    assert.equal(planned.code, 0, planned.stderr);
    const [earlier] = readdirSync(out);
    assert.ok(earlier !== undefined);
    renameSync(join(out, earlier), join(out, "saved-run"));
    const lateSource = "source/out/saved-run/LateSource.mc";
    writeFileSync(join(project, lateSource), "function late() as Number {\n  return 1;\n}\n");
    const recording = listing("listed", [...PLAN_FILES, lateSource]);
    const result = fakeRun(t, ["--sdk", sdk, "--out", out], { cwd: project, program: { listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 4, result.stderr);
    const [run] = readdirSync(out).filter((name) => name !== "saved-run");
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "differs", missingFromPlan: [lateSource], extraInPlan: [] });
    assert.deepEqual(check.inOutputDirectory, []);
  });

  it("running a saved input/ directory as the project with its parent --out: equal, exit 0, inOutputDirectory is empty", (t) => {
    const original = projectDir(t, "b3-boundary");
    const out = projectDir(t);
    const sdk = stubSdk(t);
    const planned = runCli(["plan", "--sdk", sdk, "--out", out], { cwd: original });
    assert.equal(planned.code, 0, planned.stderr);
    const [saved] = readdirSync(out);
    assert.ok(saved !== undefined);
    const savedInput = join(out, saved, "input");
    cpSync(join(original, "mutamonkey.config.json"), join(savedInput, "mutamonkey.config.json"));
    const recording = listing("listed", PLAN_FILES);
    const result = fakeRun(t, ["--sdk", sdk, "--out", out], { cwd: savedInput, program: { ...PASSING, listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 0, result.stderr);
    const [run] = readdirSync(out).filter((name) => name !== saved);
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "equal" });
    assert.deepEqual(check.compiler, PLAN_FILES);
    assert.deepEqual(check.inOutputDirectory, []);
  });

  it("an explicitly planned file inside a marked run directory's input/: equal, exit 0, not discarded", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const sdk = stubSdk(t);
    const planned = runCli(["plan", "--sdk", sdk, "--out", out], { cwd: project });
    assert.equal(planned.code, 0, planned.stderr);
    const [earlier] = readdirSync(out);
    assert.ok(earlier !== undefined);
    renameSync(join(out, earlier), join(out, "saved-run"));
    const explicitCopy = "source/out/saved-run/input/source/GoalBoundary.mc";
    writeFileSync(
      join(project, "monkey.jungle"),
      `project.manifest = manifest.xml\nbase.sourcePath = source/BoundaryApp.mc;${explicitCopy};tests\nbase.resourcePath = resources\n`,
    );
    const expectedPlan = ["source/BoundaryApp.mc", explicitCopy, "tests/GoalBoundaryTest.mc"].toSorted();
    const recording = listing("listed", expectedPlan);
    const result = fakeRun(t, ["--sdk", sdk, "--out", out], { cwd: project, program: { ...PASSING, listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 0, result.stderr);
    const [run] = readdirSync(out).filter((name) => name !== "saved-run");
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "equal" });
    assert.deepEqual(check.compiler, expectedPlan);
    assert.deepEqual(check.inOutputDirectory, []);
  });

  it("a user file in a run-shaped directory under --out: code 4, missingFromPlan includes it, inOutputDirectory is empty", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const userDir = join(out, "20261220T101500Z-a1b2c3");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "Uncovered.mc"), "function uncovered() as Number {\n  return 1;\n}\n");
    const userFile = "source/out/20261220T101500Z-a1b2c3/Uncovered.mc";
    const recording = listing("listed", [...PLAN_FILES, userFile]);
    const result = fakeRun(t, ["--sdk", stubSdk(t), "--out", out], { cwd: project, program: { listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 4, result.stderr);
    const [run] = readdirSync(out).filter((name) => name !== "20261220T101500Z-a1b2c3");
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "differs", missingFromPlan: [userFile], extraInPlan: [] });
    assert.deepEqual(check.inOutputDirectory, []);
  });

  for (const [kind, makeMarker] of [
    ["a symbolic link", (dir: string) => symlinkSync(join(dir, "Uncovered.mc"), join(dir, RUN_DIR_MARKER))],
    ["a directory", (dir: string) => mkdirSync(join(dir, RUN_DIR_MARKER))],
  ] as const) {
    it(`${kind} named ${RUN_DIR_MARKER} under --out does not exempt files: code 4`, (t) => {
      const project = projectDir(t, "b3-boundary");
      const out = join(project, "source", "out");
      const userDir = join(out, "20261220T101500Z-a1b2c3");
      mkdirSync(userDir, { recursive: true });
      writeFileSync(join(userDir, "Uncovered.mc"), "function uncovered() as Number {\n  return 1;\n}\n");
      makeMarker(userDir);
      const userFile = "source/out/20261220T101500Z-a1b2c3/Uncovered.mc";
      const recording = listing("listed", [...PLAN_FILES, userFile]);
      const result = fakeRun(t, ["--sdk", stubSdk(t), "--out", out], { cwd: project, program: { listSources: ["listed"] }, synthetic: [recording] });

      assert.equal(result.code, 4, result.stderr);
      const [run] = readdirSync(out).filter((name) => name !== "20261220T101500Z-a1b2c3");
      const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
      assert.deepEqual(check.result, { kind: "differs", missingFromPlan: [userFile], extraInPlan: [] });
      assert.deepEqual(check.inOutputDirectory, []);
    });
  }

  it("an earlier-version run directory without a marker under --out: code 4, copy in missingFromPlan, stderr names the fix", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const oldRun = "20260101T000000Z-abcdef";
    const copyDir = join(out, oldRun, "input", "source");
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, "GoalBoundary.mc"), readFileSync(join(project, "source", "GoalBoundary.mc")));
    const copy = `source/out/${oldRun}/input/source/GoalBoundary.mc`;
    const recording = listing("listed", [...PLAN_FILES, copy]);
    const result = fakeRun(t, ["--sdk", stubSdk(t), "--out", out], { cwd: project, program: { listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 4, result.stderr);
    assert.match(result.stderr, /earlier run.*--out/);
    assert.match(result.stderr, /move --out out of sourcePath or delete the old run/);
    const [run] = readdirSync(out).filter((name) => name !== oldRun);
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "differs", missingFromPlan: [copy], extraInPlan: [] });
    assert.deepEqual(check.inOutputDirectory, []);
  });

  it("an empty list is a list: every plan file is reported as not built", (t) => {
    const run = checkedRun(t, listing("listed", []), {});

    assert.equal(run.result.code, 4, run.result.stderr);
    assert.deepEqual(run.check.result, { kind: "differs", missingFromPlan: [], extraInPlan: PLAN_FILES });
  });

  it("a compiler without the debug log flags: the run continues with a warning and records why", (t) => {
    const run = checkedRun(t, null);

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(
      run.result.stderr,
      /^mutamonkey: warning: the plan's source files were not compared with the files the compiler builds: this monkeyc does not accept the debug log flags \(--debug-log-level, --debug-log-output\), which SDK 9\.2\.0 has\.$/m,
    );
    assert.equal(run.check.result.kind, "unavailable");
    assert.equal(run.check.debugLog, "no-archive");
    assert.equal(run.check.compiler, null);
    assert.equal(run.check.process?.exitCode, 101);
    assert.equal(runRecord(run.project).outcome?.exitCode, 0);
  });

  it("a compile that leaves no archive: the warning gives the exit code", (t) => {
    const run = checkedRun(t, listing("no-log", undefined, { exitCode: 100, stdout: "ERROR: something\n" }));

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /were not compared with the files the compiler builds: monkeyc wrote no debug log \(exit code 100\)\.$/m);
  });

  it("a compile past the build limit gives no list: the run continues with a warning", (t) => {
    const run = checkedRun(t, listing("deadline", undefined, { termination: "external-deadline", exitCode: null, signal: "SIGKILL" }));

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /did not end within the build time limit/);
  });

  // A compile stopped at the build limit may leave a debug log written before the stop. It is not the list of a
  // finished compile, so it decides nothing, whether it matches the plan or not.
  for (const [name, sources] of [
    ["a matching", PLAN_FILES],
    ["a differing", ["source/BoundaryApp.mc"]],
  ] as const) {
    it(`a compile past the build limit with ${name} list: no comparison, a warning, and the run continues`, (t) => {
      const run = checkedRun(t, listing("deadline", sources, { termination: "external-deadline", exitCode: null, signal: "SIGKILL" }));

      assert.equal(run.result.code, 0, run.result.stderr);
      assert.match(run.result.stderr, /were not compared with the files the compiler builds: the compile did not end within the build time limit \(\d+ s\)\.$/m);
      assert.equal(run.check.result.kind, "unavailable");
      assert.equal(run.check.compiler, null);
    });
  }

  it("a compiler killed directly by a signal after writing a differing list: unavailable with a signal reason, continues to baseline", (t) => {
    const run = checkedRun(t, listing("killed", ["source/BoundaryApp.mc"], { termination: "process-exit", exitCode: null, signal: "SIGKILL" }));

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.match(run.result.stderr, /were not compared with the files the compiler builds: the compile was ended by signal SIGKILL\.$/m);
    assert.doesNotMatch(run.result.stderr, /Project Source Files/);
    assert.deepEqual(run.check.result, { kind: "unavailable", reason: "the compile was ended by signal SIGKILL" });
    assert.equal(run.check.compiler, null);
    assert.equal(run.check.debugLog, "config");
    assert.equal(existsSync(join(run.runDir, "baseline")), true);
  });

  // The list decides, not the exit code: a compile error with the plan's files goes on to the baseline, which reports
  // the error (code 3).
  it("a failed compile with the plan's files: equal, and the baseline reports the compile error", (t) => {
    const run = checkedRun(t, listing("failed", PLAN_FILES, { exitCode: 100, stdout: "ERROR: venu441mm: source/GoalBoundary.mc:3: something\n" }), {
      compile: ["compile-error-100"],
    });

    assert.equal(run.result.code, 3, run.result.stderr);
    assert.doesNotMatch(run.result.stderr, /source files/);
    assert.deepEqual(run.check.result, { kind: "equal" });
    assert.equal(run.check.process?.exitCode, 100);
    assert.equal(existsSync(join(run.runDir, "baseline")), true);
  });

  // The compiler may list a file under a link name; the plan has it under its real path.
  it("a plan file listed through a symbolic link: equal", (t) => {
    const project = projectDir(t, "b3-boundary");
    symlinkSync("source", join(project, "alias"));
    const run = checkedRun(t, listing("listed", ["alias/BoundaryApp.mc", "alias/GoalBoundary.mc", "tests/GoalBoundaryTest.mc"]), PASSING, project);

    assert.equal(run.result.code, 0, run.result.stderr);
    assert.deepEqual(run.check.result, { kind: "equal" });
    assert.deepEqual(run.check.compiler, PLAN_FILES);
  });

  // --out above the project: the project's own files lie under it, and they are compared like any other.
  it("--out containing the project: the project's files are compared, and the run continues", (t) => {
    const parent = projectDir(t);
    const project = join(parent, "proj");
    cpSync(projectDir(t, "b3-boundary"), project, { recursive: true });
    const recording = listing("listed", PLAN_FILES);
    const result = fakeRun(t, ["--sdk", stubSdk(t), "--out", ".."], { cwd: project, program: { ...PASSING, listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 0, result.stderr);
    const [run] = readdirSync(parent).filter((name) => RUN_DIR_NAME.test(name));
    const check = readJson<SourceCheckRecord>(join(parent, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "equal" });
    assert.deepEqual(check.compiler, PLAN_FILES);
    assert.deepEqual(check.inOutputDirectory, []);
  });

  it("a project directory named like a run directory with --out ..: equal, exit 0, inOutputDirectory is empty", (t) => {
    const parent = projectDir(t);
    const projectName = "20261220T101500Z-a1b2c3";
    const project = join(parent, projectName);
    cpSync(projectDir(t, "b3-boundary"), project, { recursive: true });
    const recording = listing("listed", PLAN_FILES);
    const result = fakeRun(t, ["--sdk", stubSdk(t), "--out", ".."], { cwd: project, program: { ...PASSING, listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 0, result.stderr);
    const [run] = readdirSync(parent).filter((name) => name !== projectName);
    const check = readJson<SourceCheckRecord>(join(parent, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "equal" });
    assert.deepEqual(check.compiler, PLAN_FILES);
    assert.deepEqual(check.inOutputDirectory, []);
  });

  // The plan leaves the whole output directory out. A file of the user's under it is built by the compiler and gets
  // no mutants, so it is a difference like any other; only the run directories mutamonkey wrote are set aside.
  it("--out inside the source path with a file of the project under it: code 4 names the file, an earlier run's copy is set aside", (t) => {
    const project = projectDir(t, "b3-boundary");
    const out = join(project, "source", "out");
    const sdk = stubSdk(t);
    const planned = runCli(["plan", "--sdk", sdk, "--out", out], { cwd: project });
    assert.equal(planned.code, 0, planned.stderr);
    const [earlier] = readdirSync(out);
    const copy = `source/out/${earlier}/input/source/GoalBoundary.mc`;
    assert.ok(existsSync(join(project, copy)), copy);
    mkdirSync(join(out, "lib"));
    writeFileSync(join(out, "lib", "Uncovered.mc"), "function uncovered() as Number {\n  return 1;\n}\n");
    const recording = listing("listed", [...PLAN_FILES, copy, "source/out/lib/Uncovered.mc"]);
    const result = fakeRun(t, ["--sdk", sdk, "--out", out], { cwd: project, program: { listSources: ["listed"] }, synthetic: [recording] });

    assert.equal(result.code, 4, result.stderr);
    assert.match(result.stderr, /^ {2}built by the compiler, missing from the plan:\n {4}source\/out\/lib\/Uncovered\.mc$/m);
    const [run] = readdirSync(out).filter((name) => name !== earlier && RUN_DIR_NAME.test(name));
    const check = readJson<SourceCheckRecord>(join(out, run ?? "missing", "source-check.json"));
    assert.deepEqual(check.result, { kind: "differs", missingFromPlan: ["source/out/lib/Uncovered.mc"], extraInPlan: [] });
    assert.deepEqual(check.inOutputDirectory, [copy]);
  });

  it("a signal during the check: code 130, mutants Pending, no baseline and no warning", async (t) => {
    const project = projectDir(t, "b3-boundary");
    // A list written before the stop decides nothing.
    const held = listing("held", ["source/BoundaryApp.mc"], { termination: "aborted", exitCode: null, signal: "SIGTERM", holdMs: 120_000 });
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program: { ...PASSING, listSources: ["held"] }, synthetic: [held] });
    t.after(() => running.child.kill("SIGKILL"));

    await waitFor("the source check", () => /Stage: source check/.test(running.stdoutSoFar()));
    running.child.kill("SIGINT");
    const result = await running.finished;

    assert.equal(result.code, 130, result.stderr);
    assert.doesNotMatch(result.stderr, /warning: the plan's source files/);
    const runDir = runDirOf(project);
    assert.equal(existsSync(join(runDir, "baseline")), false);
    const record = runRecord(project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.interrupt?.during, null);
    assert.ok(record.mutants.length > 0);
    for (const entry of record.mutants) {
      assert.equal(readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json")).state, "Pending");
    }
    const check = readJson<SourceCheckRecord>(join(runDir, "source-check.json"));
    assert.deepEqual(check.result, { kind: "unavailable", reason: "the compile was stopped by a signal" });
  });

  // The compile reached the build limit and is still being stopped when the signal comes. The run-level signal wins
  // over whatever the stopped compile left: code 130, mutants Pending.
  it("a signal while a timed-out compile is being stopped: code 130, mutants Pending, no comparison", async (t) => {
    const project = projectDir(t, "b3-boundary");
    const held = listing("held", ["source/BoundaryApp.mc"], { termination: "external-deadline", exitCode: null, signal: "SIGKILL", holdMs: 120_000 });
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], { cwd: project, program: { ...PASSING, listSources: ["held"] }, synthetic: [held] });
    t.after(() => running.child.kill("SIGKILL"));

    await waitFor("the source check", () => /Stage: source check/.test(running.stdoutSoFar()));
    running.child.kill("SIGINT");
    const result = await running.finished;

    assert.equal(result.code, 130, result.stderr);
    assert.doesNotMatch(result.stderr, /source files/);
    const runDir = runDirOf(project);
    assert.equal(existsSync(join(runDir, "baseline")), false);
    const record = runRecord(project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.outcome?.exitCode, 130);
    for (const entry of record.mutants) {
      assert.equal(readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json")).state, "Pending");
    }
    const check = readJson<SourceCheckRecord>(join(runDir, "source-check.json"));
    assert.equal(check.result.kind, "unavailable");
    assert.equal(check.compiler, null);
  });

  it("a signal right after a differing source-check.json is written: code 130, mutants Pending", async (t) => {
    const project = projectDir(t, "b3-boundary");
    const gate = join(projectDir(t), "stall");
    const differing = listing("differs", ["source/BoundaryApp.mc"]);
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: { listSources: ["differs"] },
      synthetic: [differing],
      env: { NODE_OPTIONS: `--import=${STALL_PRELOAD}`, MUTAMONKEY_TEST_STALL_SOURCE_CHECK_SAVE: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));

    await waitFor("source-check.json written", () => existsSync(`${gate}.reached`));
    running.child.kill("SIGINT");
    await waitFor("SIGINT acknowledged", () => /received SIGINT/.test(running.stderrSoFar()));
    writeFileSync(`${gate}.release`, "");
    const result = await running.finished;

    assert.equal(result.code, 130, result.stderr);
    assert.doesNotMatch(result.stderr, /the compiler builds other source files/);
    const runDir = runDirOf(project);
    const record = runRecord(project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.outcome?.exitCode, 130);
    for (const entry of record.mutants) {
      assert.equal(readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json")).state, "Pending");
    }
  });

  it("no async realpath after source-check.json can turn a SIGINT into exit 4", async (t) => {
    const project = projectDir(t, "b3-boundary");
    const gate = join(projectDir(t), "stall");
    const differing = listing("differs", ["source/BoundaryApp.mc"]);
    const running = startFakeRun(t, ["--sdk", stubSdk(t)], {
      cwd: project,
      program: { listSources: ["differs"] },
      synthetic: [differing],
      env: { NODE_OPTIONS: `--import=${STALL_PRELOAD}`, MUTAMONKEY_TEST_STALL_SOURCE_CHECK_REALPATH: gate },
    });
    t.after(() => running.child.kill("SIGKILL"));

    const first = await Promise.race([
      waitFor("post-save realpath", () => existsSync(`${gate}.reached`)).then(() => "stalled" as const),
      running.finished.then((result) => ({ kind: "finished" as const, result })),
    ]);
    if (first === "stalled") {
      running.child.kill("SIGINT");
      await waitFor("SIGINT acknowledged", () => /received SIGINT/.test(running.stderrSoFar()));
      writeFileSync(`${gate}.release`, "");
      const result = await running.finished;
      assert.equal(result.code, 130, `SIGINT during post-save realpath returned ${result.code}:\n${result.stderr}`);
      const runDir = runDirOf(project);
      for (const entry of runRecord(project).mutants) {
        assert.equal(readJson<VerdictRecord>(join(runDir, entry.dir, "verdict.json")).state, "Pending");
      }
      return;
    }
    assert.equal(first.result.code, 4, first.result.stderr);
  });
});

// Code 4 before any attempt: no baseline directory, no verdict, run.json with the outcome and no baseline.
function assertStoppedBeforeBaseline(run: CheckedRun): void {
  assert.equal(existsSync(join(run.runDir, "baseline")), false);
  const record = runRecord(run.project);
  assert.equal(record.outcome?.exitCode, 4);
  assert.equal(record.baseline, null);
  assert.ok(record.mutants.length > 0);
  for (const entry of record.mutants) assert.equal(existsSync(join(run.runDir, entry.dir, "verdict.json")), false);
}
