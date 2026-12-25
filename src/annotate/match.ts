import { STATE_ROLES } from "../run/results.ts";
import type { DiffFile } from "./diff.ts";
import type { AnnotatedReport, LoadedInputFile } from "./read-report.ts";

export type PrAnnotation = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly mutantId: string;
  readonly original: string;
  readonly replacement: string;
  readonly lineText: string;
};

export type MatchResult =
  | { readonly ok: true; readonly annotations: readonly PrAnnotation[] }
  | { readonly ok: false; readonly reason: string };

export function matchAnnotations(
  report: AnnotatedReport,
  diffFiles: readonly DiffFile[],
  inputFiles: ReadonlyMap<string, LoadedInputFile>,
  projectPrefix: string | null = null,
): MatchResult {
  const recreatedPaths = new Set<string>();
  for (const diffFile of diffFiles) {
    if ((diffFile.status === "added" || diffFile.status === "renamed") && diffFile.newPath !== null) {
      const mapped = toProjectPath(diffFile.newPath, projectPrefix);
      if (mapped !== null) recreatedPaths.add(mapped);
    }
  }

  const addedByProjectPath = new Map<string, {
    readonly outputPath: string;
    readonly inputLines: readonly string[];
    readonly added: Set<number>;
  }>();

  for (const diffFile of diffFiles) {
    const mappedOld = diffFile.oldPath === null ? null : toProjectPath(diffFile.oldPath, projectPrefix);
    const mappedNew = diffFile.newPath === null ? null : toProjectPath(diffFile.newPath, projectPrefix);

    if (
      diffFile.status === "renamed" &&
      mappedOld !== null &&
      inputFiles.has(mappedOld) &&
      (mappedNew === null || !inputFiles.has(mappedNew))
    ) {
      return {
        ok: false,
        reason: `version mismatch: report input still contains pre-rename file ${mappedOld} (renamed to ${diffFile.newPath ?? "unknown"})`,
      };
    }

    if (
      diffFile.status === "deleted" &&
      mappedOld !== null &&
      inputFiles.has(mappedOld) &&
      !recreatedPaths.has(mappedOld)
    ) {
      return {
        ok: false,
        reason: `version mismatch: report input still contains deleted file ${mappedOld}`,
      };
    }

    if (diffFile.newPath === null || mappedNew === null) continue;

    const inputFile = inputFiles.get(mappedNew);
    if (inputFile === undefined) {
      if (mappedNew.endsWith(".mc")) {
        const hint = projectPrefix === null ? " (stale report or missing --project-prefix)" : " (stale report)";
        return {
          ok: false,
          reason: `version mismatch: diff touches ${diffFile.newPath}, which is not in report input${hint}`,
        };
      }
      continue;
    }

    if (diffFile.newBlobPrefix !== null && !inputFile.gitBlobSha1.startsWith(diffFile.newBlobPrefix)) {
      return {
        ok: false,
        reason: `version mismatch at ${diffFile.newPath}: diff blob ${diffFile.newBlobPrefix} does not match report input`,
      };
    }

    if (diffFile.binary && mappedNew.endsWith(".mc")) {
      return { ok: false, reason: `cannot locate changed lines in binary diff for ${diffFile.newPath}` };
    }
    if (diffFile.binary || diffFile.hunks.length === 0) continue;

    const inputLines = inputFile.lines;
    let entry = addedByProjectPath.get(mappedNew);
    if (entry === undefined) {
      entry = { outputPath: diffFile.newPath, inputLines, added: new Set() };
      addedByProjectPath.set(mappedNew, entry);
    }

    for (const hunk of diffFile.hunks) {
      if (hunk.newCount === 0 && (diffFile.newBlobPrefix === null || hunk.newStart > inputLines.length)) {
        return {
          ok: false,
          reason: `version mismatch at ${diffFile.newPath}: cannot verify deletion at line ${hunk.newStart} without a valid target position and Git blob ID`,
        };
      }
      for (const line of hunk.lines) {
        if (line.kind !== "added" && line.kind !== "context") continue;
        if (line.newLine === null || line.newLine < 1 || line.newLine > inputLines.length) {
          return {
            ok: false,
            reason: `version mismatch at ${diffFile.newPath}:${String(line.newLine)}: line is out of bounds for report input (${inputLines.length} lines)`,
          };
        }
        const actual = inputLines[line.newLine - 1];
        if (actual !== line.text) {
          return {
            ok: false,
            reason: `version mismatch at ${diffFile.newPath}:${line.newLine}: diff ${line.kind} line does not match report input`,
          };
        }
        if (line.kind === "added") {
          entry.added.add(line.newLine);
        }
      }
    }
  }

  const annotations: PrAnnotation[] = [];
  for (const mutant of report.mutants) {
    const fileEntry = addedByProjectPath.get(mutant.file);
    const { line, column } = mutant.location;
    if (!fileEntry?.added.has(line)) continue;

    if (mutant.change === null) {
      return {
        ok: false,
        reason: `version mismatch for mutant ${mutant.id} at ${fileEntry.outputPath}:${mutant.location.line}: missing source change context`,
      };
    }
    const before = mutant.change.before.split("\n");
    const matchesInput = before.every((text, index) => {
      const input = fileEntry.inputLines[line - 1 + index];
      return text === (line + index === 1 ? input?.replace(/^\uFEFF/, "") : input);
    });
    if (
      mutant.change.line !== line ||
      before.length !== mutant.original.split("\n").length ||
      !mutant.change.before.startsWith(mutant.original, column - 1) ||
      !matchesInput
    ) {
      return {
        ok: false,
        reason: `version mismatch for mutant ${mutant.id} at ${fileEntry.outputPath}:${mutant.location.line}: mutant source line does not match diff`,
      };
    }

    if (!STATE_ROLES[mutant.state].assessed) {
      return {
        ok: false,
        reason: `incomplete report: mutant ${mutant.id} at ${fileEntry.outputPath}:${mutant.location.line} was not assessed (${mutant.state})`,
      };
    }

    if (mutant.state !== "Survived") continue;
    annotations.push({
      file: fileEntry.outputPath,
      line,
      column,
      mutantId: mutant.id,
      original: mutant.original,
      replacement: mutant.replacement,
      lineText: before[0]!,
    });
  }

  annotations.sort(compareAnnotations);
  return { ok: true, annotations };
}

function toProjectPath(diffPath: string, projectPrefix: string | null): string | null {
  if (projectPrefix === null) return diffPath;
  const prefix = `${projectPrefix}/`;
  return diffPath.startsWith(prefix) ? diffPath.slice(prefix.length) : null;
}

function compareAnnotations(a: PrAnnotation, b: PrAnnotation): number {
  const byFile = compareLex(a.file, b.file);
  if (byFile !== 0) return byFile;
  if (a.line !== b.line) return a.line - b.line;
  if (a.column !== b.column) return a.column - b.column;
  return compareLex(a.mutantId, b.mutantId);
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
