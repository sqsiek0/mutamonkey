import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AnnotationsJson } from "../src/annotate/render.ts";
import type { MutationPlan } from "../src/plan.ts";
import type { RunReport } from "../src/report/model.ts";
import { runCli } from "./helpers/cli.ts";
import { readJson } from "./helpers/fake-run.ts";
import { findAll, hasClass, parseHtml, text } from "./helpers/html.ts";
import { GOAL } from "./helpers/sequence.ts";
import { completeRun, readText } from "./helpers/study-runs.ts";

describe("HasToFalse", () => {
  const args = ["--has-to-false", "--keep-workspaces"];

  it("keeps enclosing parentheses and replaces grouped operands, including nested checks", (t) => {
    const checks = [
      "(obj) has :name",
      "System has (:getDeviceSettings)",
      '((obj as Lang.Object) /* ) */).get("(") has ( /* ( */ (:value) )',
      "((obj) has (:inner)) has :outer",
    ];
    const source = checks.map((check, i) => `function f${i}(obj) { return !(${check}); }\n`).join("");
    const originals = [...checks, "(obj) has (:inner)"];
    const run = completeRun(t, { source, args, attempts: ["tests-pass", ...originals.map(() => "tests-pass")] });
    assert.equal(run.code, 0, run.stderr);
    const report = readJson<RunReport>(join(run.runDir, "report.json"));
    assert.deepEqual(report.mutants.map((m) => m.original).sort(), originals.sort());
    for (const mutant of report.mutants) {
      const workspace = join(run.runDir, mutant.dir, "attempts/0001/workspace");
      assert.equal(readText(join(workspace, GOAL)), source.replace(mutant.original, "false"));
    }
  });

  it("keeps false separate from adjacent keywords in the plan, workspace and report", (t) => {
    const cases = [
      ["return(obj) has :name;", "return false;"],
      ["return ok and(obj) has :name;", "return ok and false;"],
      ["return obj has (:name)and ok;", "return false and ok;"],
      ["switch (ok) { case(obj) has :name: break; }", "switch (ok) { case false: break; }"],
      ["return[1] has :size;", "return false;"],
      ["return(obj) has (:a)has :b;", "return false has :b;", "return false;"],
    ] as const;
    const wrap = (i: number, body: string) => `function f${i}(obj, ok) { ${body} }`;
    const source = cases.map(([before], i) => wrap(i, before)).join("\n") + "\n";
    const expected = cases.flatMap(([, ...after], i) => after.map((body) => wrap(i, body)));
    const run = completeRun(t, {
      source, args, attempts: ["tests-pass", "tests-pass", "tests-pass", ...expected.map(() => "tests-pass")],
    });
    assert.equal(run.code, 0, run.stderr);
    const plan = readJson<MutationPlan>(join(run.runDir, "plan.json"));
    const report = readJson<RunReport>(join(run.runDir, "report.json"));
    const checks = report.mutants.filter((m) => m.operators.includes("HasToFalse"));
    assert.deepEqual(checks.map((m) => m.change?.after).sort(), expected.sort());
    for (const mutant of checks) {
      const { edit } = plan.mutants.find((m) => m.id === mutant.id)!;
      assert.equal(mutant.replacement, edit.replacement);
      assert.equal(mutant.original, edit.original);
      assert.equal(edit.original, source.slice(edit.start, edit.end));
      const workspace = join(run.runDir, mutant.dir, "attempts/0001/workspace");
      assert.equal(readText(join(workspace, GOAL)), source.slice(0, edit.start) + edit.replacement + source.slice(edit.end));
    }
  });

  const lines = ["function check(obj) {", "    return obj", "        has", "        :name;", "}", "// end"];
  const source = lines.join("\n") + "\n";

  it("uses LF coordinates and the raw file hash while preserving the BOM and surrounding CRLF", (t) => {
    const raw = "\uFEFF" + source.replaceAll("\n", "\r\n");
    const run = completeRun(t, { source: raw, args, attempts: ["tests-pass", "tests-pass"] });
    assert.equal(run.code, 0, run.stderr);
    const plan = readJson<MutationPlan>(join(run.runDir, "plan.json"));
    assert.equal(plan.mutants.length, 1);
    const mutant = plan.mutants[0]!;
    const original = "obj\n        has\n        :name";
    const start = source.indexOf(original);
    const end = start + original.length;
    const fileSha256 = createHash("sha256").update(raw).digest("hex");
    const edit = { end, fileSha256, original, path: GOAL, replacement: "false", start };
    assert.deepEqual(mutant.edit, edit);
    assert.equal(mutant.id, createHash("sha256").update(JSON.stringify(edit)).digest("hex"));
    const workspace = join(run.runDir, "mutants", mutant.dir, "attempts/0001/workspace");
    assert.equal(readText(join(workspace, GOAL)), raw.replace(original.replaceAll("\n", "\r\n"), "false"));
    assert.match(run.stdout, /HasToFalse .*2:12  obj has :name → false  Survived:/);
  });

  it("shows each removed line once and starts context after the last one", (t) => {
    const run = completeRun(t, { source, args, attempts: ["tests-pass", "tests-pass"] });
    assert.equal(run.code, 0, run.stderr);
    const report = readJson<RunReport>(join(run.runDir, "report.json"));
    assert.deepEqual(report.mutants[0]?.change, {
      line: 2, before: lines.slice(1, 4).join("\n"), after: "    return false;",
      contextBefore: [lines[0]], contextAfter: ["}", "// end"],
    });
    const html = parseHtml(readText(join(run.runDir, "report.html")));
    const [diff] = findAll(html, (n) => hasClass(n, "diff"));
    assert.ok(diff);
    assert.deepEqual(diff.childNodes?.map(text), [
      "1  function check(obj) {", "2-     return obj", "3-         has", "4-         :name;",
      "2+     return false;", "5  }", "6  // end",
    ]);
    const summary = runCli(["report", "--run", run.runDir], { cwd: run.project });
    assert.equal(summary.code, 0, summary.stderr);
    for (const output of [run.stdout, summary.stdout]) {
      assert.match(output, /Tests to add .*\n  1\. .*2:12  obj has :name → false  \[/);
    }
  });

  it("annotates the first added line and verifies the entire change even beyond the hunk", (t) => {
    const run = completeRun(t, { source, args, attempts: ["tests-pass", "tests-pass"] });
    assert.equal(run.code, 0, run.stderr);
    const path = join(run.runDir, "report.json");
    const report = readJson<RunReport>(path);
    const mutant = report.mutants[0]!;
    const diff = [
      `diff --git a/${GOAL} b/${GOAL}`, `--- a/${GOAL}`, `+++ b/${GOAL}`,
      "@@ -2 +2 @@", "-    return other", `+${lines[1]}`, "",
    ].join("\n");
    const annotate = () => runCli(["annotate", "--report", path, "--diff", "-", "--format", "json"], {
      cwd: run.project, input: diff,
    });
    const result = annotate();
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual((JSON.parse(result.stdout) as AnnotationsJson).annotations, [{
      file: GOAL, line: 2, column: 12, mutantId: mutant.id,
      original: "obj\n        has\n        :name", replacement: "false", lineText: lines[1],
    }]);
    const terminal = runCli(["annotate", "--report", path, "--diff", "-"], { cwd: run.project, input: diff });
    assert.equal(terminal.code, 0, terminal.stderr);
    assert.equal(terminal.stdout, `${GOAL}:2 [${mutant.id}] obj has :name -> false\n`);
    const original = mutant.change!.before;
    for (const before of [lines[1], original.replace(":name", ":other"), original + " // stale"]) {
      writeFileSync(path, JSON.stringify({ ...report, mutants: [{ ...mutant, change: { ...mutant.change, before } }] }));
      const stale = annotate();
      assert.equal(stale.code, 4);
      assert.match(stale.stderr, /version mismatch/);
    }
  });
});
