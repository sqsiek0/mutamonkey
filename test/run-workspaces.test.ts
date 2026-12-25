import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { projectDir, stubSdk } from "./helpers/cli.ts";
import { fakeRun, runDirOf } from "./helpers/fake-run.ts";
import { addExternalResourceAliases, EXTERNAL_RESOURCE_PATH, EXTERNAL_RESOURCE_XML } from "./helpers/jungle-resolver-cases.ts";
import { comparisons, GOAL, loopProject, sequence } from "./helpers/sequence.ts";
import { COMPLETE_ATTEMPTS, interruptedRun, completeRun } from "./helpers/study-runs.ts";

// Attempt directories under the run directory: baseline, control baselines and mutant attempts.
function attemptDirs(runDir: string): readonly string[] {
  return readdirSync(runDir, { recursive: true })
    .map(String)
    .filter((path) => /(^|\/)attempts\/\d+$/.test(path))
    .map((path) => join(runDir, path));
}

const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("run: --keep-workspaces", () => {
  it("by default source copies and the PRG disappear after each attempt, and hashes and logs stay", (t) => {
    const run = completeRun(t);
    const dirs = attemptDirs(run.runDir);

    assert.equal(run.code, 0, run.stderr);
    assert.ok(dirs.length >= 8);
    for (const dir of dirs) {
      assert.equal(existsSync(join(dir, "workspace")), false, dir);
      assert.equal(existsSync(join(dir, "build")), false, dir);
      assert.ok(existsSync(join(dir, "compile.json")), dir);
      assert.ok(existsSync(join(dir, "attempt.json")), dir);
    }
    const tested = dirs.filter((dir) => existsSync(join(dir, "program.json")));
    assert.ok(tested.length > 0);
    for (const dir of tested) {
      const program = JSON.parse(readFileSync(join(dir, "program.json"), "utf8")) as { sha256: string; size: number };
      assert.match(program.sha256, /^[0-9a-f]{64}$/);
      assert.ok(existsSync(join(dir, "tests.stdout.log")), dir);
    }
    const mutated = dirs.filter((dir) => dir.includes("/mutants/") && existsSync(join(dir, "compile.json")));
    for (const dir of mutated) {
      const { mutatedSource } = JSON.parse(readFileSync(join(dir, "compile.json"), "utf8")) as { mutatedSource: { sha256: string } | null };
      assert.match(mutatedSource?.sha256 ?? "", /^[0-9a-f]{64}$/, dir);
    }
  });

  it("with --keep-workspaces each attempt keeps the source copy and a PRG matching the hash in program.json", (t) => {
    const run = completeRun(t, { args: ["--keep-workspaces"] });
    const tested = attemptDirs(run.runDir).filter((dir) => existsSync(join(dir, "program.json")));

    assert.equal(run.code, 0, run.stderr);
    assert.ok(tested.length > 0);
    for (const dir of tested) {
      assert.ok(existsSync(join(dir, "workspace")), dir);
      const program = JSON.parse(readFileSync(join(dir, "program.json"), "utf8")) as { path: string; sha256: string };
      assert.equal(sha256(join(dir, program.path)), program.sha256, dir);
    }
  });

  it("an interrupted attempt also leaves only hashes and logs", async (t) => {
    const run = await interruptedRun(t);
    const dirs = attemptDirs(run.runDir);

    assert.equal(run.code, 130, run.stderr);
    assert.ok(dirs.length >= 3);
    for (const dir of dirs) {
      assert.equal(existsSync(join(dir, "workspace")), false, dir);
      assert.equal(existsSync(join(dir, "build")), false, dir);
    }
  });

  it("a directory link in sourcePath and resourcePath: the workspace has the link, and files under their real paths", (t) => {
    const project = loopProject(t);
    mkdirSync(join(project, "lib", "resources"), { recursive: true });
    writeFileSync(join(project, "lib", "GoalBoundary.mc"), comparisons(5));
    writeFileSync(join(project, "lib", "resources", "s.xml"), '<strings><string id="S">s</string></strings>\n');
    rmSync(join(project, GOAL));
    symlinkSync("lib", join(project, "shared"));
    writeFileSync(join(project, "monkey.jungle"), "project.manifest = manifest.xml\nbase.sourcePath = source;tests;shared\nbase.resourcePath = resources;shared/resources\n");
    const result = fakeRun(t, ["--sdk", stubSdk(t, projectDir(t)), "--keep-workspaces"], { cwd: project, program: sequence(...COMPLETE_ATTEMPTS) });
    const dirs = attemptDirs(runDirOf(project));

    assert.equal(result.code, 0, result.stderr);
    assert.ok(dirs.length >= 8);
    for (const dir of dirs) {
      assert.equal(readlinkSync(join(dir, "workspace", "shared")), "lib", dir);
      assert.ok(lstatSync(join(dir, "workspace", "lib", "resources", "s.xml")).isFile(), dir);
    }
  });

  it("the workspace has the project's symbolic links, and the mutant changes the file they lead to", (t) => {
    // The compiler reads source/GoalBoundary.mc through a link; the plan and image have the file under its real path.
    const project = loopProject(t);
    mkdirSync(join(project, "shared"));
    writeFileSync(join(project, "shared", "GoalBoundary.mc"), comparisons(5));
    rmSync(join(project, GOAL));
    symlinkSync("../shared/GoalBoundary.mc", join(project, GOAL));
    const result = fakeRun(t, ["--sdk", stubSdk(t, projectDir(t)), "--keep-workspaces"], { cwd: project, program: sequence(...COMPLETE_ATTEMPTS) });
    const dirs = attemptDirs(runDirOf(project));

    assert.equal(result.code, 0, result.stderr);
    assert.ok(dirs.length >= 8);
    for (const dir of dirs) {
      assert.equal(readlinkSync(join(dir, "workspace", GOAL)), "../shared/GoalBoundary.mc", dir);
    }
    const mutated = dirs.filter((dir) => dir.includes("/mutants/"));
    assert.ok(mutated.length > 0);
    for (const dir of mutated) {
      const { mutatedSource } = JSON.parse(readFileSync(join(dir, "compile.json"), "utf8")) as { mutatedSource: { path: string; sha256: string } };
      assert.equal(mutatedSource.path, "shared/GoalBoundary.mc", dir);
      assert.equal(sha256(join(dir, "workspace", GOAL)), mutatedSource.sha256, dir);
    }
  });

  it("recreates an empty link target before following .. in the attempt workspace", (t) => {
    const project = loopProject(t);
    mkdirSync(join(project, "empty"));
    symlinkSync("../empty", join(project, "source", "step"));
    writeFileSync(join(project, "monkey.jungle"), "project.manifest = manifest.xml\nbase.sourcePath = source/step/../source;tests\n");
    const result = fakeRun(t, ["--sdk", stubSdk(t), "--keep-workspaces"], { cwd: project, program: sequence(...COMPLETE_ATTEMPTS) });
    assert.equal(result.code, 0, result.stderr);
    const dirs = attemptDirs(runDirOf(project));
    assert.ok(dirs.length > 0);
    for (const attempt of dirs) {
      const workspace = join(attempt, "workspace");
      assert.deepEqual(readdirSync(join(workspace, "empty")), []);
      assert.equal(readlinkSync(join(workspace, "source", "step")), "../empty");
      assert.deepEqual(readFileSync(`${workspace}/source/step/../${GOAL}`), readFileSync(join(workspace, GOAL)));
    }
  });

  it("copies external resources under the aliases named by Jungle in each attempt workspace", (t) => {
    const project = loopProject(t);
    addExternalResourceAliases(project, projectDir(t));
    writeFileSync(join(project, "monkey.jungle"), `project.manifest = manifest.xml\nbase.sourcePath = source;tests\nbase.resourcePath = resources;${EXTERNAL_RESOURCE_PATH}\n`);
    const result = fakeRun(t, ["--sdk", stubSdk(t), "--keep-workspaces"], { cwd: project, program: sequence(...COMPLETE_ATTEMPTS) });
    assert.equal(result.code, 0, result.stderr);
    const dirs = attemptDirs(runDirOf(project));
    assert.ok(dirs.length > 0);
    for (const attempt of dirs) {
      assert.equal(readFileSync(join(attempt, "workspace", EXTERNAL_RESOURCE_PATH, "external.xml"), "utf8"), EXTERNAL_RESOURCE_XML);
    }
  });
});
