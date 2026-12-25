import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "../errors.ts";
import type { InputManifest } from "../input-image.ts";
import { isMutable, type ProjectSources } from "../project-sources.ts";
import type { CatalogueRule } from "./catalogue.ts";
import { applyEdit, MUTANT_ID_SCHEMA, mutantId, type PointEdit } from "./edit.ts";
import { parseSource } from "./parser-adapter.ts";
import { locate, readSourceText, type Location, type SourceText } from "./source-text.ts";

const DIR_PREFIX_LENGTH = 12;

export type MutantOrigin = { readonly operator: string; readonly group: string };

export type Mutant = {
  readonly id: string;
  readonly idSchema: typeof MUTANT_ID_SCHEMA;
  // Mutant directory name: an ID prefix, lengthened only on a collision within the plan.
  readonly dir: string;
  readonly edit: PointEdit;
  readonly location: Location;
  // Rules that reported the same edit. A duplicate does not create a separate mutant.
  readonly origins: readonly MutantOrigin[];
};

type Candidate = Omit<Mutant, "dir">;

// Mutants come only from the input image, in ascending ID order. Every edit is applied on trial,
// so a source mismatch stops the plan before any attempt starts.
export async function planMutants(inputDir: string, sources: ProjectSources, manifest: InputManifest, rules: readonly CatalogueRule[]): Promise<readonly Mutant[]> {
  const candidates = new Map<string, Candidate>();
  for (const file of sources.files.filter(isMutable)) {
    const bytes = await readFile(join(inputDir, file.path));
    const source = readImageSource(file.path, bytes, manifest);
    for (const candidate of await fileCandidates(source, sources.excludeAnnotations, rules)) {
      const verified = applyEdit(bytes, candidate.edit);
      if (!verified.ok) {
        const { line, column } = candidate.location;
        throw new InputError(`${file.path}:${line}:${column}: source does not match the planned change: ${verified.reason}`);
      }
      const known = candidates.get(candidate.id);
      candidates.set(candidate.id, known === undefined ? candidate : { ...known, origins: [...known.origins, ...candidate.origins] });
    }
  }
  const sorted = [...candidates.values()].toSorted((a, b) => (a.id < b.id ? -1 : 1));
  const ids = sorted.map((candidate) => candidate.id);
  return sorted.map((candidate) => ({ ...candidate, dir: directoryName(candidate.id, ids) }));
}

function readImageSource(path: string, bytes: Buffer, manifest: InputManifest): SourceText {
  const source = readSourceText(path, bytes);
  if (source === null) throw new InputError(`${path}: file is not valid UTF-8`);
  const recorded = manifest.files.find((entry) => entry.path === path)?.sha256;
  if (recorded !== source.sha256) throw new InputError(`${path}: the copy in the input image differs from the manifest`);
  return source;
}

async function fileCandidates(source: SourceText, excludeAnnotations: readonly string[], rules: readonly CatalogueRule[]): Promise<readonly Candidate[]> {
  const parsed = await parseSource(source, excludeAnnotations);
  // (:test) declarations and declarations with a skipped annotation are excluded with their bodies, also in a mixed file;
  // the rest of the file is mutated.
  const silent = [...parsed.testDeclarations, ...parsed.excludedDeclarations];
  const outsideSilent = (site: { readonly start: number; readonly end: number }): boolean =>
    !silent.some((declaration) => declaration.start <= site.start && site.end <= declaration.end);
  const sites = [
    ...parsed.binaryOperators,
    ...parsed.booleans.map(({ literal, start, end }) => ({ operator: literal, start, end, wholeExpression: false })),
  ];
  return sites.filter(outsideSilent).flatMap((site) =>
    rules.filter((rule) => rule.original === site.operator).map((rule) => {
      const edit: PointEdit = {
        path: source.path,
        fileSha256: source.sha256,
        start: site.start,
        end: site.end,
        original: source.text.slice(site.start, site.end),
        replacement: site.wholeExpression
          ? separateWord(source.text, site.start, site.end, rule.replacement)
          : rule.replacement,
      };
      return {
        id: mutantId(edit),
        idSchema: MUTANT_ID_SCHEMA,
        edit,
        location: locate(source.text, site.start),
        origins: [{ operator: rule.operator, group: rule.group }],
      };
    }),
  );
}

function separateWord(text: string, start: number, end: number, word: string): string {
  const left = /\w/.test(text[start - 1] ?? "") ? " " : "";
  const right = /\w/.test(text[end] ?? "") ? " " : "";
  return left + word + right;
}

function directoryName(id: string, ids: readonly string[]): string {
  let length = DIR_PREFIX_LENGTH;
  while (ids.some((other) => other !== id && other.startsWith(id.slice(0, length)))) length++;
  return id.slice(0, length);
}
