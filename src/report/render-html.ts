import { MUTANT_STATES } from "../run/results.ts";
import { COMPLETENESS_LABEL, formatPercent, scoreHeadline, scoreLine, seconds } from "./format.ts";
import { HTML_SCRIPT, HTML_STYLE } from "./html-style.ts";
import type { AttemptReport, LogLinks, MutantReport, RunReport } from "./model.ts";

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

// Mutant operators (`&&`, `<`, `>=`) go into text and attributes, so every report value goes through esc.
const esc = (value: string | number): string => String(value).replace(/[&<>"']/g, (char) => ESCAPES[char] as string);

const shortId = (id: string): string => id.slice(0, 12);
const anchor = (id: string): string => `m-${shortId(id)}`;

// One self-contained file: styles and script are embedded, and links lead only to files in the run directory
// (paths relative to the directory report.html is in).
export function renderHtml(report: RunReport): string {
  const body = [
    renderHeader(report),
    renderSurvived(report),
    renderDetecting(report),
    renderBaseline(report),
    renderFiles(report),
    renderMutants(report),
  ].join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mutamonkey: run report</title>
<style>${HTML_STYLE}</style>
</head>
<body>
<main>
${body}
</main>
<script>${HTML_SCRIPT}</script>
</body>
</html>
`;
}

function renderHeader(report: RunReport): string {
  const { outcome, totals, attempts, run } = report;
  const chips = MUTANT_STATES.map(
    (state) => `<span class="chip"><span class="state-${esc(state)}">${esc(state)}</span> <b>${outcome.counts[state]}</b></span>`,
  ).join("");
  const threshold = outcome.threshold === null ? "" : `<p>Threshold ${esc(formatPercent(outcome.threshold.percent))}: ${outcome.threshold.met ? "met" : "not met"}</p>`;
  const interruption =
    report.interrupt === null || !outcome.interrupted
      ? ""
      : `<p class="notice">Interrupted by signal ${esc(report.interrupt.signal)}. Mutants without a result (Pending): ${outcome.counts.Pending}. Evidence of started attempts stays in the run directory.</p>`;
  return `<header>
<h1>mutamonkey</h1>
<p class="muted">Device ${esc(run.device)}, SDK ${esc(run.sdkVersion)}, mutation catalogue ${esc(run.catalogue.version)}, tool ${esc(report.tool.version)}</p>
<p><span class="score">${esc(scoreHeadline(outcome))}</span> <span class="muted">${esc(scoreLine(outcome))}</span></p>
<p>Assessment ${esc(COMPLETENESS_LABEL[outcome.completeness])}: ${esc(outcome.reason)}</p>
${threshold}${interruption}
<div class="chips" aria-label="State counts">${chips}</div>
<p class="muted">Mutants: found ${totals.found}, excluded ${totals.excluded}, selected ${totals.selected}, started ${totals.started}, decided ${totals.decided}, not executed ${totals.notExecuted}. Attempts: ${attempts.total} (mutants ${attempts.mutants}, baseline ${attempts.baseline}, control baselines ${attempts.controlBaseline}). Location: file:line:column from 1, column in UTF-16 units.</p>
</header>`;
}

function renderSurvived(report: RunReport): string {
  if (report.survived.length === 0) return "";
  const items = report.survived.map(
    (entry) =>
      `<li><a href="#${anchor(entry.id)}"><code>${esc(entry.file)}:${entry.line}:${entry.column}</code></a> <code>${esc(entry.original)} → ${esc(entry.replacement)}</code></li>`,
  );
  return `<section id="survived"><h2>Tests to add (Survived ${report.survived.length})</h2>
<p class="muted">Files with the most undetected changes first.</p>
<ol>${items.join("")}</ol></section>`;
}

function renderDetecting(report: RunReport): string {
  if (report.detectingTests.length === 0) return "";
  const rows = report.detectingTests.map((test) => `<tr><td><code>${esc(test.name)}</code></td><td class="n">${test.mutants}</td></tr>`);
  return `<section id="detecting"><h2>Detecting tests</h2>
<table><thead><tr><th>Test</th><th class="n">Mutants detected</th></tr></thead><tbody>${rows.join("")}</tbody></table></section>`;
}

function renderBaseline(report: RunReport): string {
  const { baseline, controlBaselines } = report;
  if (baseline === null) return "";
  const tests = baseline.valid
    ? `tests (${baseline.expectedTests.length}): ${baseline.expectedTests.map((name) => `<code>${esc(name)}</code>`).join(", ")}`
    : `did not pass: ${esc(baseline.reason ?? "")}`;
  const controls = controlBaselines.map(
    (control) =>
      `<li>Control baseline <code>${esc(control.attempt)}</code> (after ${esc(control.triggeredBy.mutant)}/${esc(control.triggeredBy.attempt)}): ${
        control.passed === null ? "interrupted" : control.passed ? "passes" : "fails"
      }${control.durationMs === null ? "" : `, ${esc(seconds(control.durationMs))}`}</li>`,
  );
  return `<section id="baseline"><h2>Baseline</h2>
<p>${baseline.valid ? "Passes" : "Invalid"}, ${tests}. ${logLinks(baseline.logs)}</p>
${controls.length === 0 ? "" : `<ul>${controls.join("")}</ul>`}</section>`;
}

function renderFiles(report: RunReport): string {
  if (report.files.length === 0) return "";
  const head = MUTANT_STATES.map((state) => `<th class="n">${esc(state)}</th>`).join("");
  const rows = report.files.map((file, index) => {
    const cells = MUTANT_STATES.map((state) => `<td class="n">${file.counts[state]}</td>`).join("");
    const name = `<code>${esc(file.path)}</code>`;
    return `<tr><td>${file.mutants.length === 0 ? name : `<a href="#file-${index}">${name}</a>`}</td>${cells}</tr>`;
  });
  return `<section id="files"><h2>Files</h2>
<table><thead><tr><th>File</th>${head}</tr></thead><tbody>${rows.join("")}</tbody></table></section>`;
}

function renderMutants(report: RunReport): string {
  const filters = MUTANT_STATES.map(
    (state) => `<label><input type="checkbox" data-filter-state="${esc(state)}" checked> ${esc(state)}</label>`,
  ).join("");
  const files = report.files.map((file, index) => {
    const own = report.mutants.filter((mutant) => mutant.file === file.path);
    if (own.length === 0) return "";
    return `<details class="file" id="file-${index}" open><summary><code>${esc(file.path)}</code> <span class="muted">(${own.length})</span></summary>
${own.map(renderMutant).join("\n")}
</details>`;
  });
  return `<section id="mutants"><h2>Mutants</h2>
<div class="filter">${filters}</div>
${files.join("\n")}</section>`;
}

function renderMutant(mutant: MutantReport): string {
  const { location } = mutant;
  return `<article class="mutant" id="${anchor(mutant.id)}" data-mutant-id="${esc(mutant.id)}" data-state="${esc(mutant.state)}" data-file="${esc(mutant.file)}" data-line="${location.line}">
<header><h3><span class="state state-${esc(mutant.state)}">${esc(mutant.state)}</span> <code class="location">${esc(mutant.file)}:${location.line}:${location.column}</code></h3>
<span class="muted">${esc(mutant.operators.join(", "))} (${esc(mutant.groups.join(", "))}), <code>${esc(shortId(mutant.id))}</code>, column in UTF-16 units</span></header>
${renderDiff(mutant)}
<p class="reason">${esc(mutant.reason)}</p>
${renderDetected(mutant)}
${renderEvidence(mutant)}
</article>`;
}

function renderDiff(mutant: MutantReport): string {
  const { change } = mutant;
  if (change === null) {
    return `<pre class="diff"><span class="del">- ${esc(mutant.original)}</span><span class="ins">+ ${esc(mutant.replacement)}</span></pre>`;
  }
  const first = change.line - change.contextBefore.length;
  const removed = change.before.split("\n");
  const line = (cls: string, number: number, sign: string, text: string): string =>
    `<span class="${cls}"><span class="no">${number}</span>${sign} ${esc(text)}</span>`;
  const rows = [
    ...change.contextBefore.map((text, index) => line("ctx", first + index, " ", text)),
    ...removed.map((text, index) => line("del", change.line + index, "-", text)),
    line("ins", change.line, "+", change.after),
    ...change.contextAfter.map((text, index) => line("ctx", change.line + removed.length + index, " ", text)),
  ];
  return `<pre class="diff">${rows.join("")}</pre>`;
}

function renderDetected(mutant: MutantReport): string {
  if (mutant.failedTests.length === 0) return "";
  const items = mutant.failedTests.map((test) => {
    const detecting = mutant.detectedBy.includes(test.name);
    const messages = test.messages.length === 0 ? "" : `<pre>${esc(test.messages.join("\n"))}</pre>`;
    return `<li data-detecting="${detecting}"><code>${esc(test.name)}</code> ${esc(test.status)}${detecting ? " (detected the change)" : " (no evidence of entering the test)"}${messages}</li>`;
  });
  return `<div class="detected"><strong>Detecting tests:</strong><ul>${items.join("")}</ul></div>`;
}

function renderEvidence(mutant: MutantReport): string {
  const links = [
    mutant.transcript === null ? "" : `<li><a data-evidence="transcript" href="${esc(mutant.transcript)}">transcript</a></li>`,
    `<li><a data-evidence="mutant" href="${esc(mutant.files.mutant)}">mutant.json</a></li>`,
    mutant.files.verdict === null ? "" : `<li><a data-evidence="verdict" href="${esc(mutant.files.verdict)}">verdict.json</a></li>`,
  ].join("");
  const attempts =
    mutant.attempts.length === 0
      ? `<p class="no-attempts muted">No attempts: ${esc(mutant.reason)}</p>`
      : `<ul class="attempts">${mutant.attempts.map(renderAttempt).join("")}</ul>`;
  return `<ul class="evidence">${links}</ul>${attempts}`;
}

function renderAttempt(attempt: AttemptReport): string {
  const parts = [
    `<code>${esc(attempt.dir.split("/").slice(-2).join("/"))}</code>`,
    attempt.durationMs === null ? "" : esc(seconds(attempt.durationMs)),
    attempt.retryOf === null ? "" : `retry after ${esc(attempt.retryOf.attempt)}: ${esc(attempt.retryOf.reason)}`,
    logLinks(attempt.logs),
  ].filter((part) => part !== "");
  return `<li data-attempt="${esc(attempt.dir)}">${parts.join(", ")}</li>`;
}

function logLinks(logs: LogLinks): string {
  const named: readonly (readonly [string, string | null])[] = [
    ["compiler stdout", logs.compileStdout],
    ["compiler stderr", logs.compileStderr],
    ["test stdout", logs.testsStdout],
    ["test stderr", logs.testsStderr],
    ["simulator stdout", logs.simulatorStdout],
    ["simulator stderr", logs.simulatorStderr],
  ];
  return named.flatMap(([label, path]) => (path === null ? [] : [`<a data-evidence="log" href="${esc(path)}">${esc(label)}</a>`])).join(" ");
}
