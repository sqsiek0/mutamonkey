import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { scorePercent } from "../src/report/format.ts";
import { assess, MUTANT_STATES, type Assessment, type Score, type Termination } from "../src/run/results.ts";
import { mapStates, readStates } from "./stryker-states.ts";

function matchesScore(expected: Score, recorded: Score | undefined): boolean {
  if (expected.kind === "n/a") return recorded?.kind === "n/a";
  return recorded?.kind === "percent" &&
    recorded.binding === expected.binding &&
    recorded.percent === expected.percent &&
    recorded.detected === expected.detected &&
    recorded.evaluated === expected.evaluated;
}

function renderBadge({ completeness, score }: Assessment): string {
  let value: string;
  let color: string;
  if (completeness === "invalid") {
    value = "Invalid";
    color = "#991b1b";
  } else if (completeness === "partial") {
    value = "Incomplete";
    color = "#9a3412";
  } else if (score.kind === "n/a") {
    value = "N/A";
    color = "#4b5563";
  } else {
    value = scorePercent(score.detected, score.evaluated);
    color = "#1d4ed8";
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="196" height="24" role="img" aria-labelledby="title">
  <title id="title">Mutation score: ${value}</title>
  <rect width="196" height="24" rx="4" fill="${color}"/>
  <path d="M4 0h110v24H4a4 4 0 0 1-4-4V4a4 4 0 0 1 4-4Z" fill="#30363d"/>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,sans-serif" font-size="12">
    <text x="57" y="16">Mutation score</text>
    <text x="155" y="16">${value}</text>
  </g>
</svg>
`;
}

function exportPreview(input: string, outputParent: string): string {
  const { completeness, mutants, outcome } = readStates(input);
  if (typeof outcome?.interrupted !== "boolean") throw new Error("Expected outcome.interrupted");
  let termination: Termination = { kind: "finished" };
  if (completeness === "invalid") termination = { kind: "invalid", reason: "" };
  else if (completeness === "partial" || outcome.interrupted) termination = { kind: "interrupted", reason: "" };
  const assessment = assess(termination, mutants.map(({ state }) => state));
  const { counts, missing, score } = assessment;
  if (assessment.completeness !== completeness || outcome.missing !== missing ||
      MUTANT_STATES.some(state => outcome.counts?.[state] !== counts[state]) ||
      !matchesScore(score, outcome.score)) {
    throw new Error("Report outcome does not agree with the mutant states");
  }

  const mapping = mapStates(completeness === "invalid" ? [] : mutants);
  const json = JSON.stringify({ completeness, score: score.kind === "n/a" ? { kind: "n/a" } : score, ...mapping }, null, 2);
  const badge = renderBadge(assessment);
  const dir = mkdtempSync(resolve(outputParent, "stryker-"));
  try {
    writeFileSync(join(dir, "stryker-states.json"), `${json}\n`, { flag: "wx", mode: 0o600 });
    writeFileSync(join(dir, "mutation-score.svg"), badge, { flag: "wx", mode: 0o600 });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

const [report, outputParent, ...rest] = process.argv.slice(2);
try {
  if (!report || !outputParent || rest.length) {
    throw new Error("Usage: node scripts/stryker-export.ts REPORT.json OUTPUT_PARENT");
  }
  console.log(exportPreview(readFileSync(report, "utf8"), outputParent));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
