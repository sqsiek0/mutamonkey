import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { projectDir, REPO_ROOT } from "./helpers/cli.ts";
import { comparisons, GOAL } from "./helpers/sequence.ts";
import { completeRun } from "./helpers/study-runs.ts";

for (const prefix of ["", "apps/my watch"]) {
  it(`annotates the PR head at ${prefix || "root"} and rejects stale artifacts`, (t) => {
    const source = comparisons(1);
    const run = completeRun(t, { source, attempts: ["tests-pass", "tests-pass"] });
    assert.equal(run.code, 0, run.stderr);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const repo = projectDir(t);
    const project = join(repo, prefix);
    cpSync(join(run.runDir, "input"), project, { recursive: true });
    rmSync(join(project, "manifest.json"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    const commit = (title: string) => {
      git("add", ".");
      git("commit", "-qm", title);
      return git("rev-parse", "HEAD");
    };
    writeFileSync(join(project, GOAL), source.replace("value >= 0", "value > 0"));
    symlinkSync(GOAL, join(project, "alias.mc"));
    writeFileSync(join(run.runDir, "input", "alias.mc"), source);
    const base = commit("base");
    writeFileSync(join(project, GOAL), source);
    const head = commit("head");
    const marker = join(run.runDir, "head.sha");
    const annotate = (baseSha: string, headSha: string) => spawnSync(
      "bash", [join(REPO_ROOT, "scripts/annotate-pr.sh"), repo, run.runDir],
      { encoding: "utf8", env: { ...process.env, BASE_SHA: baseSha, HEAD_SHA: headSha, PROJECT_PREFIX: prefix } },
    );

    writeFileSync(marker, head + "\n");
    const result = annotate(base, head);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith(`::warning file=${prefix ? prefix + "/" : ""}${GOAL},line=5::Tests didn't detect >= → >%0AMutant: `), result.stdout);
    assert.equal(result.stdout.trim().split("\n").length, 1);
    const empty = annotate(head, head);
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(empty.stdout, "No surviving mutants on changed lines.\n");

    writeFileSync(marker, base);
    const stale = annotate(base, head);
    assert.equal(stale.status, 1);
    assert.equal(stale.stdout, "");
    assert.match(stale.stderr, /head.sha/);

    writeFileSync(join(repo, ".gitattributes"), "*.mc -diff\n");
    const binary = commit("suppress textual diffs");
    writeFileSync(marker, binary);
    const hidden = annotate(base, binary);
    assert.equal(hidden.status, 4);
    assert.equal(hidden.stdout, "");
    assert.match(hidden.stderr, /binary diff/);

    appendFileSync(join(project, "monkey.jungle"), "\n");
    const changed = commit("different build inputs");
    writeFileSync(marker, changed);
    const relabelled = annotate(changed, changed);
    assert.notEqual(relabelled.status, 0);
    assert.equal(relabelled.stdout, "");
    assert.match(relabelled.stderr, /monkey\.jungle/);
  });
}
