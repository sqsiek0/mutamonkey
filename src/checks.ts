import {
  ANNOTATE_FORMATS,
  EXCLUSION_TARGETS,
  REPORT_FORMATS,
  type AnnotateFormat,
  type ExclusionTarget,
  type Optimization,
  type ReportFormat,
  type TypeCheckLevel,
} from "./invocation.ts";

export type Check<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

const ok = <T>(value: T): Check<T> => ({ ok: true, value });
const fail = (reason: string): Check<never> => ({ ok: false, reason });

export function checkNonEmptyString(value: unknown): Check<string> {
  if (typeof value !== "string") return fail("expected a string");
  if (value.trim() === "") return fail("string must not be empty");
  return ok(value);
}

export function checkPositiveInteger(value: unknown): Check<number> {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return fail("expected a positive integer");
  }
  return ok(value);
}

export function checkPositiveNumber(value: unknown): Check<number> {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fail("expected a number greater than zero");
  }
  return ok(value);
}

export function checkPercent(value: unknown): Check<number> {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    return fail("expected a number from 0 to 100");
  }
  return ok(value);
}

export function checkTypeCheckLevel(value: unknown): Check<TypeCheckLevel> {
  if (value === 0 || value === 1 || value === 2 || value === 3) return ok(value);
  return fail("expected 0, 1, 2 or 3");
}

export function checkOptimization(value: unknown): Check<Optimization> {
  if (value === 0 || value === 1 || value === 2 || value === 3 || value === "p" || value === "z") {
    return ok(value);
  }
  return fail('expected 0, 1, 2, 3, "p" or "z"');
}

export function checkExclusionTarget(value: unknown): Check<ExclusionTarget> {
  const target = EXCLUSION_TARGETS.find((candidate) => candidate === value);
  if (target === undefined) return fail(`expected one of: ${EXCLUSION_TARGETS.join(", ")}`);
  return ok(target);
}

export function checkReportFormat(value: unknown): Check<ReportFormat> {
  const format = REPORT_FORMATS.find((candidate) => candidate === value);
  if (format === undefined) return fail(`expected one of the formats: ${REPORT_FORMATS.join(", ")}`);
  return ok(format);
}

export function checkAnnotateFormat(value: unknown): Check<AnnotateFormat> {
  const format = ANNOTATE_FORMATS.find((candidate) => candidate === value);
  if (format === undefined) return fail(`expected one of the formats: ${ANNOTATE_FORMATS.join(", ")}`);
  return ok(format);
}

export function checkMutantId(value: unknown): Check<string> {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    return fail("expected a full mutant ID: 64 lowercase hexadecimal characters");
  }
  return ok(value);
}

// A flag value is text, so a strict pattern rejects "10abc", "0x10" and "1e2", which Number() accepts.
export function numberFromFlagText(text: string): number {
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
}

export function checkReportFormatList(value: unknown): Check<readonly ReportFormat[]> {
  if (!Array.isArray(value) || value.length === 0) return fail("expected a non-empty list of formats");
  const formats: ReportFormat[] = [];
  for (const item of value) {
    const checked = checkReportFormat(item);
    if (!checked.ok) return checked;
    if (!formats.includes(checked.value)) formats.push(checked.value);
  }
  return ok(formats);
}
