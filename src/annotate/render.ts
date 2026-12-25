import { inlineSource } from "../report/format.ts";
import type { PrAnnotation } from "./match.ts";

export const ANNOTATIONS_SCHEMA_VERSION = 1;
const NO_ANNOTATIONS = "No surviving mutants on changed lines.\n";

export type AnnotationsJson = {
  readonly annotationsSchemaVersion: typeof ANNOTATIONS_SCHEMA_VERSION;
  readonly count: number;
  readonly annotations: readonly PrAnnotation[];
};

export function renderAnnotationsTerminal(annotations: readonly PrAnnotation[]): string {
  if (annotations.length === 0) return NO_ANNOTATIONS;
  const lines = annotations.map(
    (annotation) =>
      `${annotation.file}:${annotation.line} [${annotation.mutantId}] ${inlineSource(annotation.original)} -> ${annotation.replacement}`,
  );
  return `${lines.join("\n")}\n`;
}

export function renderAnnotationsJson(annotations: readonly PrAnnotation[]): string {
  const payload: AnnotationsJson = {
    annotationsSchemaVersion: ANNOTATIONS_SCHEMA_VERSION,
    count: annotations.length,
    annotations,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function renderAnnotationsGithub(annotations: readonly PrAnnotation[]): string {
  if (annotations.length === 0) return NO_ANNOTATIONS;
  const lines = annotations.map(({ file, line, mutantId, original, replacement }) => {
    const path = escapeGithubData(file).replaceAll(":", "%3A").replaceAll(",", "%2C");
    const message = escapeGithubData(`Tests didn't detect ${original} → ${replacement}\nMutant: ${mutantId.slice(0, 12)}`);
    return `::warning file=${path},line=${line}::${message}`;
  });
  return `${lines.join("\n")}\n`;
}

function escapeGithubData(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}
