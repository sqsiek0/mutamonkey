import { readFileSync } from "node:fs";
import { scorePercent } from "../src/report/format.ts";
import type { RunReport } from "../src/report/model.ts";
import { assess, MUTANT_STATES } from "../src/run/results.ts";

type DeviceScore =
  | { kind: "percent"; detected: number; evaluated: number }
  | { kind: "n/a" }
  | { kind: "unavailable"; reason: string };

function unavailable(reason: string): DeviceScore {
  return { kind: "unavailable", reason };
}

export function readDeviceScore(device: string, path: string | null): DeviceScore {
  if (path === null) return unavailable("missing report");
  let report: RunReport;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return unavailable((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing report" : "unreadable report");
  }
  if (report?.reportSchemaVersion !== 1) return unavailable("unsupported report");
  if (!report.run?.device) return unavailable("incomplete report");
  if (report.run.device !== device) return unavailable(`device mismatch (got ${report.run.device})`);

  const outcome = report.outcome;
  if (outcome?.completeness === "invalid") return unavailable("invalid run");
  if (outcome?.completeness !== "complete" || outcome.interrupted !== false || outcome.missing !== 0) {
    return unavailable("incomplete report");
  }
  // A v1 report can retain a complete outcome after a selected verdict disappears.
  if (!Array.isArray(report.mutants) || report.mutants.some(mutant => !MUTANT_STATES.includes(mutant?.state))) {
    return unavailable("incomplete report");
  }
  const observed = assess({ kind: "finished" }, report.mutants.map(mutant => mutant.state));
  if (observed.completeness !== "complete" || MUTANT_STATES.some(state => observed.counts[state] !== outcome.counts?.[state])) {
    return unavailable("incomplete report");
  }
  const score = outcome.score;
  if (score?.kind === "n/a") return observed.score.kind === "n/a" ? { kind: "n/a" } : unavailable("incomplete report");
  if (score?.kind !== "percent" || score.binding !== true) return unavailable("incomplete report");
  const { detected, evaluated } = score;
  if (!Number.isSafeInteger(detected) || !Number.isSafeInteger(evaluated) ||
      detected < 0 || evaluated <= 0 || detected > evaluated || score.percent !== (detected * 100) / evaluated) {
    return unavailable("invalid score");
  }
  if (observed.score.kind !== "percent" || observed.score.detected !== detected || observed.score.evaluated !== evaluated) {
    return unavailable("incomplete report");
  }
  return { kind: "percent", detected, evaluated };
}

export function formatDeviceScore(device: string, score: DeviceScore): string {
  switch (score.kind) {
    case "percent":
      return `${device}: ${score.detected}/${score.evaluated} (${scorePercent(score.detected, score.evaluated)})`;
    case "n/a":
      return `${device}: N/A`;
    case "unavailable":
      return `${device}: ${score.reason}`;
  }
}

if (import.meta.main) {
  const inputs = process.argv.slice(2);
  if (!inputs.length || inputs.some(input => !/^[^=]+=.+$/.test(input))) {
    console.error("Usage: node scripts/device-scores.ts DEVICE=REPORT.json ...");
    process.exitCode = 1;
  } else {
    for (const input of inputs) {
      const separator = input.indexOf("=");
      const device = input.slice(0, separator);
      console.log(formatDeviceScore(device, readDeviceScore(device, input.slice(separator + 1))));
    }
  }
}
