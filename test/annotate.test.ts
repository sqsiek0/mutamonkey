import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AnnotationsJson } from "../src/annotate/render.ts";
import type { RunReport } from "../src/report/model.ts";
import { runCli } from "./helpers/cli.ts";
import { comparisons, GOAL } from "./helpers/sequence.ts";
import { completeRun } from "./helpers/study-runs.ts";

function writeDiff(dir: string, content: string, name = "changes.diff"): string {
  const path = join(dir, name);
  writeFileSync(path, content, "utf8");
  return path;
}

function readReportJson(runDir: string): RunReport {
  return JSON.parse(readFileSync(join(runDir, "report.json"), "utf8")) as RunReport;
}

describe("annotate", () => {
  it("annotates only Survived mutants on added lines across multiple hunks without SDK", (t) => {
    const run = completeRun(t, {
      source: comparisons(6),
      attempts: [
        "tests-pass", // baseline
        "tests-fail", // Killed
        "tests-pass", // Survived
        "tests-pass", // Survived
        "tests-hang", "tests-hang", "tests-pass", // Timeout
        { compile: "compile-error-105" }, // CompileError
        "tests-pass", // Survived
      ],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });

    const reportPath = join(run.runDir, "report.json");
    const report = readReportJson(run.runDir);
    const survived = report.mutants
      .filter((m) => m.state === "Survived")
      .sort((a, b) => a.location.line - b.location.line);
    assert.equal(survived.length, 3);
    // Keep the middle Survived mutant unchanged (context); change the first and last Survived plus all non-Survived lines.
    const unchangedSurvivedLine = survived[1]!.location.line;
    const expectedMutants = [survived[0]!, survived[2]!];

    const sourceLines = readFileSync(join(run.runDir, "input", GOAL), "utf8").split("\n");
    if (sourceLines.at(-1) === "") sourceLines.pop();
    const mutantLines = new Set(report.mutants.map((m) => m.location.line));

    // Build two separate hunks: lines 4..11 (atLeast0..atLeast2) and lines 13..21 (atLeast3..atLeast5).
    const buildHunk = (startLine: number, endLine: number): string[] => {
      const count = endLine - startLine + 1;
      const out = [`@@ -${startLine},${count} +${startLine},${count} @@ module GoalBoundary {`];
      for (let line = startLine; line <= endLine; line++) {
        const text = sourceLines[line - 1]!;
        if (mutantLines.has(line) && line !== unchangedSurvivedLine) {
          out.push(`-${text.replace(">=", ">")}`);
          out.push(`+${text}`);
        } else {
          out.push(` ${text}`);
        }
      }
      return out;
    };

    const diff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      ...buildHunk(4, 11),
      ...buildHunk(13, 21),
      "",
    ].join("\n");
    const diffPath = writeDiff(run.project, diff);

    const jsonResult = runCli(["annotate", "--report", reportPath, "--diff", diffPath, "--format", "json"], {
      cwd: run.project,
    });
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    assert.equal(jsonResult.stderr, "");
    const parsed = JSON.parse(jsonResult.stdout) as AnnotationsJson;
    assert.equal(parsed.annotationsSchemaVersion, 1);
    assert.equal(parsed.count, 2);
    assert.deepEqual(
      parsed.annotations.map((a) => ({
        file: a.file,
        line: a.line,
        mutantId: a.mutantId,
        original: a.original,
        replacement: a.replacement,
      })),
      expectedMutants.map((m) => ({
        file: GOAL,
        line: m.location.line,
        mutantId: m.id,
        original: m.original,
        replacement: m.replacement,
      })),
    );

    const terminalResult = runCli(["annotate", "--report", reportPath, "--diff", diffPath], {
      cwd: run.project,
    });
    assert.equal(terminalResult.code, 0, terminalResult.stderr);
    assert.equal(terminalResult.stderr, "");
    assert.equal(
      terminalResult.stdout,
      expectedMutants.map((m) => `${GOAL}:${m.location.line} [${m.id}] ${m.original} -> ${m.replacement}\n`).join(""),
    );
  });

  it("handles renamed files with edits, pure renames, and rejects stale pre-rename reports", (t) => {
    const run = completeRun(t, {
      source: comparisons(2),
      attempts: ["tests-pass", "tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // Rename with edits: old path -> GOAL (new path present in report input).
    const renameWithEdits = [
      `diff --git a/source/OldBoundary.mc b/${GOAL}`,
      "similarity index 80%",
      "rename from source/OldBoundary.mc",
      `rename to ${GOAL}`,
      "--- a/source/OldBoundary.mc",
      `+++ b/${GOAL}`,
      "@@ -4,3 +4,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "",
    ].join("\n");
    const editResult = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, renameWithEdits, "rename-edit.diff"), "--format", "json"], {
      cwd: run.project,
    });
    assert.equal(editResult.code, 0, editResult.stderr);
    const parsedEdit = JSON.parse(editResult.stdout) as AnnotationsJson;
    assert.equal(parsedEdit.count, 1);
    assert.equal(parsedEdit.annotations[0]?.file, GOAL);
    assert.equal(parsedEdit.annotations[0]?.line, 5);

    const replaceDeleted = [
      `diff --git a/${GOAL} b/${GOAL}`,
      "deleted file mode 100644",
      `--- a/${GOAL}`,
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      renameWithEdits,
    ].join("\n");
    const replacement = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: run.project, input: replaceDeleted,
    });
    assert.equal(replacement.code, 0, replacement.stderr);
    assert.deepEqual(JSON.parse(replacement.stdout), parsedEdit);

    // Pure rename with 0 hunks -> 0 annotations.
    const pureRename = [
      `diff --git a/source/OldBoundary.mc b/${GOAL}`,
      "similarity index 100%",
      "rename from source/OldBoundary.mc",
      `rename to ${GOAL}`,
      "",
    ].join("\n");
    const pureResult = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, pureRename, "rename-pure.diff"), "--format", "json"], {
      cwd: run.project,
    });
    assert.equal(pureResult.code, 0, pureResult.stderr);
    assert.equal((JSON.parse(pureResult.stdout) as AnnotationsJson).count, 0);

    // Stale report: GOAL is oldPath in diff, renamed to a new path not in report input -> exit 4.
    const staleRename = [
      `diff --git a/${GOAL} b/source/RenamedBoundary.mc`,
      "similarity index 100%",
      `rename from ${GOAL}`,
      "rename to source/RenamedBoundary.mc",
      "",
    ].join("\n");
    const staleResult = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, staleRename, "rename-stale.diff")], {
      cwd: run.project,
    });
    assert.equal(staleResult.code, 4);
    assert.equal(staleResult.stdout, "");
    assert.match(staleResult.stderr, /pre-rename/i);
  });

  it("produces 0 annotations for deleted lines and rejects deleted files still in report", (t) => {
    const run = completeRun(t, {
      source: comparisons(2),
      attempts: ["tests-pass", "tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // Deleted line only (no added lines) -> 0 annotations.
    const deletedLineDiff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -4,4 +4,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        // removed comment",
      "         return value >= 0;",
      "     }",
      "",
    ].join("\n");
    const lineResult = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, deletedLineDiff, "del-line.diff")], {
      cwd: run.project,
    });
    assert.equal(lineResult.code, 0, lineResult.stderr);
    assert.equal(lineResult.stdout, "No surviving mutants on changed lines.\n");

    const lineJson = runCli(["annotate", "--report", reportPath, "--diff", join(run.project, "del-line.diff"), "--format", "json"], {
      cwd: run.project,
    });
    assert.equal(lineJson.code, 0, lineJson.stderr);
    assert.deepEqual(JSON.parse(lineJson.stdout), {
      annotationsSchemaVersion: 1,
      count: 0,
      annotations: [],
    });

    const lineGithub = runCli(
      ["annotate", "--report", reportPath, "--diff", join(run.project, "del-line.diff"), "--format", "github"],
      { cwd: run.project },
    );
    assert.equal(lineGithub.code, 0, lineGithub.stderr);
    assert.equal(lineGithub.stderr, "");
    assert.equal(lineGithub.stdout, "No surviving mutants on changed lines.\n");

    // Deleted file still present in report input -> exit 4.
    const deletedFileDiff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      "deleted file mode 100644",
      `--- a/${GOAL}`,
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-using Toybox.Lang;",
      "-",
      "-module GoalBoundary {",
      "",
    ].join("\n");
    const fileResult = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, deletedFileDiff, "del-file.diff")], {
      cwd: run.project,
    });
    assert.equal(fileResult.code, 4);
    assert.equal(fileResult.stdout, "");
    assert.match(fileResult.stderr, /deleted file/i);
  });

  it("emits one annotation per surviving mutant on the same line in deterministic order", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      config: { exclude: [] },
      attempts: ["tests-pass", "tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });

    const diff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -4,3 +4,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "",
    ].join("\n");
    const reportPath = join(run.runDir, "report.json");
    const result = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, diff), "--format", "json"], {
      cwd: run.project,
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as AnnotationsJson;
    assert.equal(parsed.count, 2);
    assert.equal(parsed.annotations[0]?.line, 5);
    assert.equal(parsed.annotations[1]?.line, 5);
    assert.ok(parsed.annotations[0]!.mutantId < parsed.annotations[1]!.mutantId);
    assert.deepEqual(
      parsed.annotations.map((a) => a.replacement).sort(),
      ["<", ">"],
    );

    const report = readReportJson(run.runDir);
    const reversedMutants = report.mutants.toSorted((a, b) => b.id.localeCompare(a.id));
    writeFileSync(reportPath, JSON.stringify({ ...report, mutants: reversedMutants }), "utf8");
    const github = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "github"], {
      cwd: run.project, input: diff,
    });
    assert.equal(github.code, 0, github.stderr);
    assert.equal(github.stderr, "");
    assert.equal(
      github.stdout,
      parsed.annotations.map((a) => `::warning file=${GOAL},line=5::Tests didn't detect >= → ${a.replacement}%0AMutant: ${a.mutantId.slice(0, 12)}\n`).join(""),
    );
  });

  it("escapes GitHub warning properties and keeps each message on one line", (t) => {
    const run = completeRun(t, {
      source: "function check(obj) { return obj /* %0A\n::error::text, */ has :name; }\n",
      args: ["--has-to-false"],
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });

    const report = readReportJson(run.runDir);
    const survivor = report.mutants.find((mutant) => mutant.state === "Survived")!;
    const reportPath = join(run.runDir, "report.json");
    writeFileSync(reportPath, JSON.stringify({
      ...report,
      mutants: [{ ...survivor, replacement: "next\r\nline" }],
    }), "utf8");

    const prefix = "watch%,:\r\nface";
    const oldPath = JSON.stringify(`a/${prefix}/${GOAL}`);
    const newPath = JSON.stringify(`b/${prefix}/${GOAL}`);
    const diff = [
      `diff --git ${oldPath} ${newPath}`,
      `--- ${oldPath}`,
      `+++ ${newPath}`,
      "@@ -1 +1 @@",
      "-function check(obj) { return other /* %0A",
      "+function check(obj) { return obj /* %0A",
      "",
    ].join("\n");
    const result = runCli(
      ["annotate", "--report", reportPath, "--diff", "-", "--project-prefix", prefix, "--format", "github"],
      { cwd: run.project, input: diff },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(
      result.stdout,
      `::warning file=watch%25%2C%3A%0D%0Aface/${GOAL},line=1::Tests didn't detect obj /* %250A%0A::error::text, */ has :name → next%0D%0Aline%0AMutant: ${survivor.id.slice(0, 12)}\n`,
    );
  });

  it("reads the diff from stdin when --diff - is passed and handles CRLF + no-newline markers", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });

    const diff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -4,3 +4,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "\\ No newline at end of file",
      "",
    ].join("\r\n");

    const result = runCli(["annotate", "--report", join(run.runDir, "report.json"), "--diff", "-", "--format", "json"], {
      cwd: run.project,
      input: diff,
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as AnnotationsJson;
    assert.equal(parsed.count, 1);
    assert.equal(parsed.annotations[0]?.line, 5);
  });

  it("fails closed with exit code 4 on version mismatches and corrupt input images", (t) => {
    const run = completeRun(t, {
      source: comparisons(2),
      attempts: ["tests-pass", "tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // 1. Added line text differs from input/<file>.
    const wrongAdded = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -4,3 +4,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 999;",
      "     }",
      "",
    ].join("\n");
    const r1 = runCli(
      ["annotate", "--report", reportPath, "--diff", writeDiff(run.project, wrongAdded, "wrong-added.diff"), "--format", "github"],
      { cwd: run.project },
    );
    assert.equal(r1.code, 4);
    assert.equal(r1.stdout, "");
    assert.match(r1.stderr, /version mismatch/i);

    // 2. Context line text differs / shifted line numbers.
    const shifted = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -5,3 +5,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "",
    ].join("\n");
    const r2 = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, shifted, "shifted.diff")], {
      cwd: run.project,
    });
    assert.equal(r2.code, 4);
    assert.equal(r2.stdout, "");
    assert.match(r2.stderr, /version mismatch/i);

    // 3. Valid diff, but mutant has change: null on a changed line.
    const validDiff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -4,3 +4,3 @@ module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "",
    ].join("\n");
    const validDiffPath = writeDiff(run.project, validDiff, "valid.diff");
    const originalReportText = readFileSync(reportPath, "utf8");
    const reportObj = JSON.parse(originalReportText) as { mutants: { change: unknown }[] };
    const reportNoChangePath = join(run.runDir, "report-no-change.json");
    writeFileSync(
      reportNoChangePath,
      JSON.stringify({ ...reportObj, mutants: reportObj.mutants.map((m) => ({ ...m, change: null })) }),
      "utf8",
    );
    const r3 = runCli(["annotate", "--report", reportNoChangePath, "--diff", validDiffPath], { cwd: run.project });
    assert.equal(r3.code, 4);
    assert.equal(r3.stdout, "");
    assert.match(r3.stderr, /missing source change context/i);

    // 4. Tampered input/manifest.json (manifestSha256 mismatch).
    const manifestPath = join(run.runDir, "input", "manifest.json");
    writeFileSync(manifestPath, `${readFileSync(manifestPath, "utf8")} `, "utf8");
    const r4 = runCli(["annotate", "--report", reportPath, "--diff", validDiffPath], { cwd: run.project });
    assert.equal(r4.code, 4);
    assert.equal(r4.stdout, "");
    assert.match(r4.stderr, /SHA-256 mismatch/i);

    // 5. Missing input/ directory next to report.json.
    rmSync(join(run.runDir, "input"), { recursive: true, force: true });
    const r5 = runCli(["annotate", "--report", reportPath, "--diff", validDiffPath], { cwd: run.project });
    assert.equal(r5.code, 4);
    assert.equal(r5.stdout, "");
    assert.match(r5.stderr, /cannot read input manifest/i);
  });

  it("rejects malformed diffs and invalid CLI flags with exit code 4", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    const reportPath = join(run.runDir, "report.json");

    const section = `diff --git a/${GOAL} b/${GOAL}\n`;
    const old = section + `--- a/${GOAL}\n`;
    const headers = old + `+++ b/${GOAL}\n`;
    const edit = "-old\n+        return value >= 0;\n";
    const mode = section + "old mode 100644\n";
    const modeOnly = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: run.project, input: mode + "new mode 100755\n",
    });
    assert.equal(modeOnly.code, 0, modeOnly.stderr);
    for (const input of [
      section, mode, section + "rename from old.mc\n", old, headers, headers + edit,
      headers + "@ -5 +5 @\n" + edit,
      headers + "@@ -5 +5 @@\n" + edit + "\n" + edit,
    ]) {
      const result = runCli(["annotate", "--report", reportPath, "--diff", "-"], { cwd: run.project, input });
      assert.equal(result.code, 4, input);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /invalid unified diff/);
    }

    const badHeader = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -x +y @@",
      "",
    ].join("\n");
    const r1 = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, badHeader, "bad-header.diff")], {
      cwd: run.project,
    });
    assert.equal(r1.code, 4);
    assert.equal(r1.stdout, "");
    assert.match(r1.stderr, /malformed hunk header/i);

    const badCount = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -4,3 +4,5 @@",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "",
    ].join("\n");
    const r2 = runCli(["annotate", "--report", reportPath, "--diff", writeDiff(run.project, badCount, "bad-count.diff")], {
      cwd: run.project,
    });
    assert.equal(r2.code, 4);
    assert.equal(r2.stdout, "");
    assert.match(r2.stderr, /hunk line count mismatch/i);

    const r3 = runCli(["annotate", "--report", reportPath], { cwd: run.project });
    assert.equal(r3.code, 4);
    assert.equal(r3.stdout, "");
    assert.match(r3.stderr, /--diff/);

    const r4 = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "xml"], {
      cwd: run.project,
      input: "",
    });
    assert.equal(r4.code, 4);
    assert.equal(r4.stdout, "");
    assert.match(r4.stderr, /--format.*terminal, json, github/);

    // Non-diff garbage input fails closed instead of reporting 0 annotations.
    const r5 = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "github"], {
      cwd: run.project,
      input: "this is not a unified diff\n",
    });
    assert.equal(r5.code, 4);
    assert.equal(r5.stdout, "");
    assert.match(r5.stderr, /does not contain a unified diff/i);

    // Truncated file header (missing +++ before hunk) fails closed.
    const missingPlus = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      "@@ -5 +5 @@",
      "-        return value > 0;",
      "+        return value >= 0;",
      "",
    ].join("\n");
    const r6 = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: run.project,
      input: missingPlus,
    });
    assert.equal(r6.code, 4);
    assert.equal(r6.stdout, "");
    assert.match(r6.stderr, /without both --- and \+\+\+/i);
  });

  it("handles newly added files, omitted single-line hunk counts, binary diffs, and tampered source files", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // Binary file diff mixed with a single-line omitted-count hunk (@@ -5 +5 @@).
    const mixedDiff = [
      "diff --git a/resources/icon.png b/resources/icon.png",
      "Binary files a/resources/icon.png and b/resources/icon.png differ",
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -5 +5 @@",
      "-        return value > 0;",
      "+        return value >= 0;",
      "",
    ].join("\n");
    const mixed = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: run.project,
      input: mixedDiff,
    });
    assert.equal(mixed.code, 0, mixed.stderr);
    const mixedJson = JSON.parse(mixed.stdout) as AnnotationsJson;
    assert.equal(mixedJson.count, 1);
    assert.equal(mixedJson.annotations[0]?.line, 5);

    // Newly added file (--- /dev/null, @@ -0,0 +1,N @@).
    const sourceLines = readFileSync(join(run.runDir, "input", GOAL), "utf8").replace(/\n$/, "").split("\n");
    const addedFileDiff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${GOAL}`,
      `@@ -0,0 +1,${sourceLines.length} @@`,
      ...sourceLines.map((line) => `+${line}`),
      "",
    ].join("\n");
    const added = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: run.project,
      input: addedFileDiff,
    });
    assert.equal(added.code, 0, added.stderr);
    const addedJson = JSON.parse(added.stdout) as AnnotationsJson;
    assert.equal(addedJson.count, 1);
    assert.equal(addedJson.annotations[0]?.line, 5);

    // Tampered input/<file> content with an intact manifest.json fails SHA-256 verification.
    const inputSourcePath = join(run.runDir, "input", GOAL);
    const original = readFileSync(inputSourcePath, "utf8");
    writeFileSync(inputSourcePath, original.replace("value >= 0", "value >= 1"), "utf8");
    const tampered = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: run.project,
      input: mixedDiff,
    });
    assert.equal(tampered.code, 4);
    assert.equal(tampered.stdout, "");
    assert.match(tampered.stderr, /SHA-256 mismatch/i);
  });

  it("handles unquoted paths with spaces in diff --git headers", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });

    // Rewrite the input image path to include spaces while keeping manifest hashes valid.
    const spacedPath = "source/Goal Boundary.mc";
    const originalBytes = readFileSync(join(run.runDir, "input", GOAL));
    writeFileSync(join(run.runDir, "input", spacedPath), originalBytes);
    const manifestPath = join(run.runDir, "input", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      manifestVersion: number;
      files: { path: string; sha256: string; size: number }[];
      buildSupport: unknown[];
      links: unknown[];
    };
    manifest.files = manifest.files.map((entry) => (entry.path === GOAL ? { ...entry, path: spacedPath } : entry));
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileSync(manifestPath, manifestText, "utf8");
    const reportPath = join(run.runDir, "report.json");
    const reportObj = JSON.parse(readFileSync(reportPath, "utf8")) as {
      run: { input: { manifestSha256: string } };
      mutants: { file: string }[];
    };
    const manifestSha = createHash("sha256").update(Buffer.from(manifestText, "utf8")).digest("hex");
    reportObj.run.input.manifestSha256 = manifestSha;
    reportObj.mutants = reportObj.mutants.map((m) => (m.file === GOAL ? { ...m, file: spacedPath } : m));
    writeFileSync(reportPath, `${JSON.stringify(reportObj, null, 2)}\n`, "utf8");

    // Deleted empty file with spaces (no ---/+++ headers) must still fail closed as stale.
    const deletedEmptySpaced = [
      `diff --git a/${spacedPath} b/${spacedPath}`,
      "deleted file mode 100644",
      "index e69de29..0000000",
      "",
    ].join("\n");
    const result = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: run.project,
      input: deletedEmptySpaced,
    });
    assert.equal(result.code, 4);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /deleted file/i);

    // Same deleted empty file with spaces under --no-prefix must also fail closed.
    const deletedNoPrefix = [
      `diff --git ${spacedPath} ${spacedPath}`,
      "deleted file mode 100644",
      "index e69de29..0000000",
      "",
    ].join("\n");
    const noPrefixResult = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: run.project,
      input: deletedNoPrefix,
    });
    assert.equal(noPrefixResult.code, 4);
    assert.equal(noPrefixResult.stdout, "");
    assert.match(noPrefixResult.stderr, /deleted file/i);
  });

  it("supports --project-prefix for subdirectory projects and rejects unmatched .mc files", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    const subdirDiff = [
      `diff --git a/apps/watchface/${GOAL} b/apps/watchface/${GOAL}`,
      `--- a/apps/watchface/${GOAL}`,
      `+++ b/apps/watchface/${GOAL}`,
      "@@ -5 +5 @@",
      "-        return value > 0;",
      "+        return value >= 0;",
      "",
    ].join("\n");

    // Without --project-prefix, unmatched .mc path fails closed instead of silently printing 0 annotations.
    const withoutPrefix = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: run.project,
      input: subdirDiff,
    });
    assert.equal(withoutPrefix.code, 4);
    assert.equal(withoutPrefix.stdout, "");
    assert.match(withoutPrefix.stderr, /--project-prefix/);

    // With --project-prefix, matches and outputs the repo-relative diff path.
    const withPrefix = runCli(
      ["annotate", "--report", reportPath, "--diff", "-", "--project-prefix", "././apps//watchface/", "--format", "json"],
      { cwd: run.project, input: subdirDiff },
    );
    assert.equal(withPrefix.code, 0, withPrefix.stderr);
    const parsed = JSON.parse(withPrefix.stdout) as AnnotationsJson;
    assert.equal(parsed.count, 1);
    assert.equal(parsed.annotations[0]?.file, `apps/watchface/${GOAL}`);
    assert.equal(parsed.annotations[0]?.line, 5);
  });

  it("rejects out-of-hunk git blob mismatches, stale buildSupport edits, invalid runs, and unassessed changed-line mutants", (t) => {
    const run = completeRun(t, {
      source: comparisons(2),
      attempts: ["tests-pass", "tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // 1. Out-of-hunk divergence caught by git index blob OID.
    const wrongBlobDiff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      "index 1111111..2222222 100644",
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -5 +5 @@",
      "-        return value > 0;",
      "+        return value >= 0;",
      "",
    ].join("\n");
    const r1 = runCli(["annotate", "--report", reportPath, "--diff", "-"], { cwd: run.project, input: wrongBlobDiff });
    assert.equal(r1.code, 4);
    assert.match(r1.stderr, /diff blob 2222222/);

    // 2. Stale report when monkey.jungle (in buildSupport) changed.
    const jungleDiff = [
      "diff --git a/monkey.jungle b/monkey.jungle",
      "index 1111111..3333333 100644",
      "--- a/monkey.jungle",
      "+++ b/monkey.jungle",
      "@@ -1 +1 @@",
      "-project.manifest = manifest.xml",
      "+project.manifest = other.xml",
      "",
    ].join("\n");
    const r2 = runCli(["annotate", "--report", reportPath, "--diff", "-"], { cwd: run.project, input: jungleDiff });
    assert.equal(r2.code, 4);
    assert.match(r2.stderr, /monkey\.jungle/);

    // 3. Invalid run (completeness: "invalid") is rejected.
    const invalidReportPath = join(run.runDir, "invalid-report.json");
    const reportObj = readReportJson(run.runDir);
    writeFileSync(
      invalidReportPath,
      JSON.stringify({ ...reportObj, outcome: { ...reportObj.outcome, completeness: "invalid", exitCode: 3 } }),
      "utf8",
    );
    const validDiff = [
      `diff --git a/${GOAL} b/${GOAL}`,
      `--- a/${GOAL}`,
      `+++ b/${GOAL}`,
      "@@ -5 +5 @@",
      "-        return value > 0;",
      "+        return value >= 0;",
      "",
    ].join("\n");
    const r3 = runCli(["annotate", "--report", invalidReportPath, "--diff", "-"], { cwd: run.project, input: validDiff });
    assert.equal(r3.code, 4);
    assert.match(r3.stderr, /cannot annotate an invalid run/i);

    for (const outcome of [undefined, {}, { completeness: "unknown", exitCode: 0 }, { completeness: "partial", exitCode: null }]) {
      writeFileSync(invalidReportPath, JSON.stringify({ ...reportObj, outcome }));
      const result = runCli(["annotate", "--report", invalidReportPath, "--diff", "-"], { cwd: run.project, input: validDiff });
      assert.equal(result.code, 4);
      assert.match(result.stderr, /outcome/);
    }

    for (const state of ["NotRun(limit)", "Pending", "RuntimeError", "Inconclusive"]) {
      const partial = {
        ...reportObj,
        outcome: { ...reportObj.outcome, completeness: "partial", exitCode: 2 },
        mutants: reportObj.mutants.map((m) => (m.location.line === 5 ? { ...m, state } : m)),
      };
      writeFileSync(invalidReportPath, JSON.stringify(partial));
      const result = runCli(["annotate", "--report", invalidReportPath, "--diff", "-"], { cwd: run.project, input: validDiff });
      assert.equal(result.code, 4, state);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /incomplete report/);
      assert.ok(result.stderr.includes(state));
    }
  });

  it("handles mnemonicPrefix, format-patch trailers, typechanges, stripped blank context lines, and symlinked reports", (t) => {
    const run = completeRun(t, {
      source: comparisons(1),
      attempts: ["tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // 1. mnemonicPrefix (c/ and w/) + format-patch trailer (-- \n2.50.1) + stripped blank context line.
    const mnemonicAndPatch = [
      `diff --git c/${GOAL} w/${GOAL}`,
      `--- c/${GOAL}`,
      `+++ w/${GOAL}`,
      "@@ -1,6 +1,6 @@",
      " using Toybox.Lang;",
      "",
      " module GoalBoundary {",
      "     function atLeast0(value as Lang.Number) as Lang.Boolean {",
      "-        return value > 0;",
      "+        return value >= 0;",
      "     }",
      "-- ",
      "2.50.1",
      "",
    ].join("\n");
    const r1 = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: run.project,
      input: mnemonicAndPatch,
    });
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal((JSON.parse(r1.stdout) as AnnotationsJson).count, 1);

    // 2. Git typechange (deleted symlink + newly created regular file at the same path).
    const sourceLines = readFileSync(join(run.runDir, "input", GOAL), "utf8").replace(/\n$/, "").split("\n");
    const typechange = [
      `diff --git a/${GOAL} b/${GOAL}`,
      "deleted file mode 120000",
      `--- a/${GOAL}`,
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-Other.mc",
      `diff --git a/${GOAL} b/${GOAL}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${GOAL}`,
      `@@ -0,0 +1,${sourceLines.length} @@`,
      ...sourceLines.map((line) => `+${line}`),
      "",
    ].join("\n");
    const r2 = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: run.project,
      input: typechange,
    });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal((JSON.parse(r2.stdout) as AnnotationsJson).count, 1);

    // 3. Symlinked report.json resolves its real run directory to find input/.
    const symlinkPath = join(run.project, "latest-report.json");
    symlinkSync(reportPath, symlinkPath);
    const r3 = runCli(["annotate", "--report", symlinkPath, "--diff", "-", "--format", "json"], {
      cwd: run.project,
      input: mnemonicAndPatch,
    });
    assert.equal(r3.code, 0, r3.stderr);
    assert.equal((JSON.parse(r3.stdout) as AnnotationsJson).count, 1);
  });

  it("works end-to-end against real git diff, mnemonicPrefix, format-patch, and rejects out-of-hunk drift", (t) => {
    const v1 = comparisons(2).replace("value >= 0", "value > 0");
    const v2 = comparisons(2);
    const v3 = comparisons(2).replace("value >= 1", "value > 1");

    const run = completeRun(t, {
      source: v2,
      attempts: ["tests-pass", "tests-pass", "tests-pass"],
    });
    assert.equal(run.code, 0);
    rmSync(run.sdkRoot, { recursive: true, force: true });
    const reportPath = join(run.runDir, "report.json");

    // Initialize a real git repository in a separate temp directory with the exact v1 -> v2 -> v3 history.
    const git = (args: readonly string[], cwd: string): string =>
      execFileSync("git", args, { cwd, encoding: "utf8" });

    const repo = join(run.project, "git-repo");
    mkdirSync(join(repo, "source"), { recursive: true });
    git(["init"], repo);
    git(["config", "user.email", "test@example.com"], repo);
    git(["config", "user.name", "Test"], repo);

    writeFileSync(join(repo, GOAL), v1, "utf8");
    git(["add", GOAL], repo);
    git(["commit", "-m", "v1"], repo);

    writeFileSync(join(repo, GOAL), v2, "utf8");
    git(["add", GOAL], repo);
    git(["commit", "-m", "v2"], repo);

    // 1. Standard real `git diff HEAD~1 HEAD` matches v2 report and annotates line 5.
    const stdDiff = git(["diff", "HEAD~1", "HEAD"], repo);
    const rStd = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: repo,
      input: stdDiff,
    });
    assert.equal(rStd.code, 0, rStd.stderr);
    const stdJson = JSON.parse(rStd.stdout) as AnnotationsJson;
    assert.equal(stdJson.count, 1);
    assert.equal(stdJson.annotations[0]?.line, 5);

    // 2. Real `git -c diff.mnemonicPrefix=true diff HEAD~1 HEAD`.
    const mnemDiff = git(["-c", "diff.mnemonicPrefix=true", "diff", "HEAD~1", "HEAD"], repo);
    const rMnem = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: repo,
      input: mnemDiff,
    });
    assert.equal(rMnem.code, 0, rMnem.stderr);
    assert.equal((JSON.parse(rMnem.stdout) as AnnotationsJson).count, 1);

    // 3. Real `git format-patch -1 --stdout`.
    const patch = git(["format-patch", "-1", "--stdout"], repo);
    const rPatch = runCli(["annotate", "--report", reportPath, "--diff", "-", "--format", "json"], {
      cwd: repo,
      input: patch,
    });
    assert.equal(rPatch.code, 0, rPatch.stderr);
    assert.equal((JSON.parse(rPatch.stdout) as AnnotationsJson).count, 1);

    writeFileSync(join(repo, GOAL), "// removed\n" + v2);
    git(["add", GOAL], repo);
    writeFileSync(join(repo, GOAL), v2);
    const deletion = git(["diff", "-U0"], repo);
    assert.match(deletion, /@@ -1 \+0,0 @@/);
    const preview = runCli(["annotate", "--report", reportPath, "--diff", "-"], { cwd: repo, input: deletion });
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(preview.stdout, "No surviving mutants on changed lines.\n");
    const unverifiable = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: repo, input: deletion.replace(/^index .*$/m, ""),
    });
    assert.equal(unverifiable.code, 4);
    assert.equal(unverifiable.stdout, "");

    // 4. Commit v3 modifies a later line; v2 report against v1..v3 diff is rejected via real git blob OID.
    writeFileSync(join(repo, GOAL), v3, "utf8");
    git(["add", GOAL], repo);
    git(["commit", "-m", "v3"], repo);
    const driftDiff = git(["diff", "HEAD~2", "HEAD"], repo);
    const rDrift = runCli(["annotate", "--report", reportPath, "--diff", "-"], {
      cwd: repo,
      input: driftDiff,
    });
    assert.equal(rDrift.code, 4);
    assert.equal(rDrift.stdout, "");
    assert.match(rDrift.stderr, /diff blob/i);
  });
});
