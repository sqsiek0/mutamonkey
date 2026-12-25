import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import type { MutantReport, RunReport } from "../src/report/model.ts";
import { runCli } from "./helpers/cli.ts";
import { attr, byTag, descendants, findAll, hasClass, parseHtml, text, type Node } from "./helpers/html.ts";
import { completeRun, interruptedRun, invalidRun, type StudyRun } from "./helpers/study-runs.ts";

const reportOf = (run: StudyRun): RunReport => JSON.parse(readFileSync(join(run.runDir, "report.json"), "utf8")) as RunReport;
const documentOf = (run: StudyRun): Node => parseHtml(readFileSync(join(run.runDir, "report.html"), "utf8"));

const mutantNode = (document: Node, mutant: MutantReport): Node => {
  const nodes = findAll(document, (node) => node.nodeName === "article" && attr(node, "data-mutant-id") === mutant.id);
  assert.equal(nodes.length, 1, `one node for mutant ${mutant.id}`);
  return nodes[0] as Node;
};

const inside = (node: Node, predicate: (node: Node) => boolean): readonly Node[] => findAll(node, predicate);

// The run directory file a link points to, or null when the link leaves the directory or the file does not exist.
function target(run: StudyRun, href: string): string | null {
  const path = resolve(run.runDir, decodeURIComponent(href));
  if (relative(run.runDir, path).startsWith("..")) return null;
  return existsSync(path) && statSync(path).isFile() ? path : null;
}

describe("report.html: the path from a mutant to the file, line, change, reason and transcript", () => {
  const checkEveryMutant = (run: StudyRun): void => {
    const report = reportOf(run);
    const document = documentOf(run);
    assert.ok(report.mutants.length > 0);
    for (const mutant of report.mutants) {
      const node = mutantNode(document, mutant);
      assert.equal(attr(node, "data-file"), mutant.file);
      assert.equal(attr(node, "data-line"), String(mutant.location.line));
      assert.equal(attr(node, "data-state"), mutant.state);

      const [location] = inside(node, (n) => n.nodeName === "code" && hasClass(n, "location")) as [Node];
      assert.equal(text(location), `${mutant.file}:${mutant.location.line}:${mutant.location.column}`);

      const [diff] = inside(node, (n) => n.nodeName === "pre" && hasClass(n, "diff")) as [Node];
      const removed = inside(diff, (n) => n.nodeName === "span" && hasClass(n, "del")).map(text).join("");
      const added = inside(diff, (n) => n.nodeName === "span" && hasClass(n, "ins")).map(text).join("");
      assert.ok(removed.includes(mutant.change?.before ?? mutant.original), `removed line of mutant ${mutant.id}`);
      assert.ok(added.includes(mutant.change?.after ?? mutant.replacement), `added line of mutant ${mutant.id}`);

      const [reason] = inside(node, (n) => n.nodeName === "p" && hasClass(n, "reason")) as [Node];
      assert.equal(text(reason), mutant.reason);

      const transcripts = inside(node, (n) => n.nodeName === "a" && attr(n, "data-evidence") === "transcript");
      if (mutant.attempts.length === 0) {
        assert.equal(transcripts.length, 0);
        const none = inside(node, (n) => hasClass(n, "no-attempts"));
        assert.equal(none.length, 1);
        assert.ok(text(none[0] as Node).includes(mutant.reason));
        continue;
      }
      assert.equal(transcripts.length, 1, `transcript of mutant ${mutant.id}`);
      const path = target(run, attr(transcripts[0] as Node, "href") ?? "");
      assert.notEqual(path, null, `the transcript of mutant ${mutant.id} points to an existing run directory file`);
      assert.equal(path, join(run.runDir, mutant.transcript ?? ""));
    }
  };

  it("complete run: every mutant has a file, line, change, reason and an existing transcript (or an explicit lack of attempts)", (t) => {
    const run = completeRun(t);

    assert.equal(run.code, 0, run.stderr);
    checkEveryMutant(run);
  });

  it("interrupted run: Pending mutants with and without an attempt also lead to evidence", async (t) => {
    const run = await interruptedRun(t);

    assert.equal(run.code, 130, run.stderr);
    checkEveryMutant(run);
  });

  it("invalid run: Pending mutants without attempts have a reason and links to mutant.json and verdict.json", (t) => {
    const run = invalidRun(t);

    assert.equal(run.code, 3, run.stderr);
    checkEveryMutant(run);
  });

  it("Killed: the transcript is the test client stdout, and detecting tests are listed with their statuses", (t) => {
    const run = completeRun(t);
    const killed = reportOf(run).mutants.find((mutant) => mutant.state === "Killed") as MutantReport;
    const node = mutantNode(documentOf(run), killed);
    const [link] = inside(node, (n) => n.nodeName === "a" && attr(n, "data-evidence") === "transcript") as [Node];

    assert.match(readFileSync(target(run, attr(link, "href") ?? "") as string, "utf8"), /Executing test b2_first/);
    const detected = inside(node, (n) => n.nodeName === "li" && attr(n, "data-detecting") === "true").map(text);
    assert.equal(detected.length, killed.detectedBy.length);
    assert.ok(detected.some((line) => line.includes(killed.detectedBy[0] as string)));
  });

  it("CompileError: the transcript is the compiler log", (t) => {
    const run = completeRun(t);
    const failed = reportOf(run).mutants.find((mutant) => mutant.state === "CompileError") as MutantReport;
    const node = mutantNode(documentOf(run), failed);
    const [link] = inside(node, (n) => n.nodeName === "a" && attr(n, "data-evidence") === "transcript") as [Node];

    assert.match(attr(link, "href") ?? "", /compile\.(stderr|stdout)\.log$/);
  });
});

describe("report.html: a self-contained file", () => {
  it("loads nothing from the network or other files: script and style are embedded", (t) => {
    const run = completeRun(t);
    const raw = readFileSync(join(run.runDir, "report.html"), "utf8");
    const document = parseHtml(raw);

    assert.equal(byTag(document, "link").length, 0);
    assert.equal(byTag(document, "img").length, 0);
    assert.equal(byTag(document, "iframe").length, 0);
    assert.ok(byTag(document, "script").every((script) => attr(script, "src") === undefined));
    const urls = descendants(document).flatMap((node) => (node.attrs ?? []).filter((a) => ["href", "src", "action", "poster"].includes(a.name)).map((a) => a.value));
    assert.ok(urls.every((url) => !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url)), `absolute URLs: ${urls.filter((u) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(u)).join(", ")}`);
    assert.doesNotMatch(byTag(document, "style").map(text).join(""), /@import|url\(/);
  });

  it("every file link points to an existing run directory file, and anchors to existing elements", (t) => {
    const run = completeRun(t);
    const document = documentOf(run);
    const ids = new Set(descendants(document).flatMap((node) => attr(node, "id") ?? []));

    for (const link of byTag(document, "a")) {
      const href = attr(link, "href") ?? "";
      if (href.startsWith("#")) assert.ok(ids.has(href.slice(1)), `anchor ${href}`);
      else assert.notEqual(target(run, href), null, `link ${href}`);
    }
  });

  it("operators from code are written as text: && and < in a diff do not become tags", (t) => {
    const source = [
      "using Toybox.Lang;",
      "",
      "module GoalBoundary {",
      "    function both(a as Lang.Boolean, b as Lang.Boolean) as Lang.Boolean {",
      "        return a && b;",
      "    }",
      "    function below(a as Lang.Number, b as Lang.Number) as Lang.Boolean {",
      "        return a < b;",
      "    }",
      "}",
      "",
    ].join("\n");
    const run = completeRun(t, { source, attempts: Array.from({ length: 12 }, () => "tests-pass") });
    const raw = readFileSync(join(run.runDir, "report.html"), "utf8");
    const document = parseHtml(raw);

    const diffs = findAll(document, (node) => node.nodeName === "pre" && hasClass(node, "diff")).map(text);
    assert.ok(diffs.some((diff) => diff.includes("return a && b;")));
    assert.ok(diffs.some((diff) => diff.includes("return a < b;")));
    assert.ok(raw.includes("return a &amp;&amp; b;"));
    assert.ok(raw.includes("return a &lt; b;"));
  });

  it("report rebuilds the same report content byte for byte, HTML included", (t) => {
    const run = completeRun(t);
    const original = readFileSync(join(run.runDir, "report.html"));
    writeFileSync(join(run.runDir, "report.html"), "old");

    const result = runCli(["report", "--run", run.runDir], { cwd: run.project });

    assert.equal(result.code, 0, result.stderr);
    assert.ok(readFileSync(join(run.runDir, "report.html")).equals(original));
  });
});
