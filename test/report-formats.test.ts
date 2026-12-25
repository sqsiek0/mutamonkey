import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "./helpers/cli.ts";
import { completeRun } from "./helpers/study-runs.ts";

const ANSI = /\u001b\[\d+m/;
const exists = (dir: string, name: string): boolean => existsSync(join(dir, name));

describe("run: --report selects files and terminal output", () => {
  it("--report json creates report.json and neither report.html nor terminal output", (t) => {
    const run = completeRun(t, { args: ["--report", "json"] });

    assert.equal(run.code, 0, run.stderr);
    assert.equal(exists(run.runDir, "report.json"), true);
    assert.equal(exists(run.runDir, "report.html"), false);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, new RegExp(`reports written to ${run.runDir}: report\\.json`));
  });

  it("--report html creates only report.html", (t) => {
    const run = completeRun(t, { args: ["--report", "html"] });

    assert.equal(exists(run.runDir, "report.html"), true);
    assert.equal(exists(run.runDir, "report.json"), false);
  });

  it("--report terminal creates no report file, and the summary is on stdout", (t) => {
    const run = completeRun(t, { args: ["--report", "terminal"] });

    assert.equal(exists(run.runDir, "report.json"), false);
    assert.equal(exists(run.runDir, "report.html"), false);
    assert.match(run.stdout, /^Assessment complete/m);
    assert.doesNotMatch(run.stdout, /^Reports:/m);
  });

  it("by default both files are created and the summary lists their paths", (t) => {
    const run = completeRun(t);

    assert.equal(exists(run.runDir, "report.json"), true);
    assert.equal(exists(run.runDir, "report.html"), true);
    assert.match(run.stdout, new RegExp(`^Reports: json ${run.runDir}/report\\.json; html ${run.runDir}/report\\.html$`, "m"));
  });

  it("a format from the config file works the same way, and the flag overrides it", (t) => {
    const run = completeRun(t, { config: { report: { formats: ["json"] } } });
    const overridden = completeRun(t, { config: { report: { formats: ["json"] } }, args: ["--report", "html"] });

    assert.equal(exists(run.runDir, "report.html"), false);
    assert.equal(exists(overridden.runDir, "report.json"), false);
    assert.equal(exists(overridden.runDir, "report.html"), true);
  });
});

describe("report: --format selects what to rebuild", () => {
  it("--format html rebuilds only report.html", (t) => {
    const run = completeRun(t);
    rmSync(join(run.runDir, "report.json"));
    rmSync(join(run.runDir, "report.html"));

    const result = runCli(["report", "--run", run.runDir, "--format", "html"], { cwd: run.project });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(exists(run.runDir, "report.html"), true);
    assert.equal(exists(run.runDir, "report.json"), false);
    assert.equal(result.stdout, "");
  });

  it("--format terminal prints the summary and writes no files", (t) => {
    const run = completeRun(t);
    rmSync(join(run.runDir, "report.json"));
    rmSync(join(run.runDir, "report.html"));

    const result = runCli(["report", "--run", run.runDir, "--format", "terminal"], { cwd: run.project });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Assessment complete/m);
    assert.equal(exists(run.runDir, "report.json"), false);
    assert.equal(exists(run.runDir, "report.html"), false);
  });
});

describe("run: --quiet and --no-color", () => {
  it("--quiet skips stages and attempt lines and keeps the summary", (t) => {
    const loud = completeRun(t);
    const quiet = completeRun(t, { args: ["--quiet"] });

    assert.match(loud.stdout, /^\[1\/5\] /m);
    assert.match(loud.stdout, /^Baseline: /m);
    assert.doesNotMatch(quiet.stdout, /^\[\d+\/\d+\] /m);
    assert.doesNotMatch(quiet.stdout, /^Baseline: /m);
    assert.match(quiet.stdout, /^Assessment complete/m);
    assert.match(quiet.stdout, /^Mutation score: 75\.00%/m);
    assert.equal(quiet.code, 0);
  });

  it("--quiet does not hide errors on stderr", (t) => {
    const run = completeRun(t, { args: ["--quiet"], attempts: [{ compile: "compile-error-100" }] });

    assert.equal(run.code, 3);
    assert.match(run.stderr, /invalid run/);
  });

  it("FORCE_COLOR enables color, while --no-color and NO_COLOR disable it", (t) => {
    const colored = completeRun(t, { env: { FORCE_COLOR: "1" } });
    const plain = completeRun(t, { env: { FORCE_COLOR: "1" }, args: ["--no-color"] });
    const noColorEnv = completeRun(t, { env: { FORCE_COLOR: "1", NO_COLOR: "1" } });
    const pipe = completeRun(t);

    assert.match(colored.stdout, ANSI);
    assert.doesNotMatch(plain.stdout, ANSI);
    assert.doesNotMatch(noColorEnv.stdout, ANSI);
    assert.doesNotMatch(pipe.stdout, ANSI);
  });

  it("--no-color changes only colors: the text is the same", (t) => {
    const colored = completeRun(t, { env: { FORCE_COLOR: "1" } });
    const plain = completeRun(t, { env: { FORCE_COLOR: "1" }, args: ["--no-color"] });
    const strip = (text: string): string => text.replaceAll(/\u001b\[\d+m/g, "").replaceAll(/\S*mutamonkey\/mutamonkey-test-\w+-[0-9a-f]{12}\/[\w-]+/g, "RUN").replaceAll(/\d+\.\d s\b/g, "T s");

    assert.equal(strip(colored.stdout), strip(plain.stdout));
  });
});
