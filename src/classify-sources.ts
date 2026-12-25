import { InputError } from "./errors.ts";
import type { Exclusion } from "./invocation.ts";
import type { JungleSources } from "./jungle-adapter.ts";
import { entryCovers, fileExclusionCovers, normalizeProjectEntry } from "./project-path.ts";
import { isMutable, type ProjectSources, type SourceFile, type SourceRole } from "./project-sources.ts";

export type ClassifyRequest = {
  readonly device: string;
  readonly testSources: readonly string[];
  readonly testHelpers: readonly string[];
  readonly scope: readonly string[] | null;
  readonly exclude: readonly Exclusion[];
};

// Assigns a role to each file. The first matching rule wins: Jungle, tests.sources, tests.helpers, --scope,
// exclude (file, folder). File exclusion happens here, before parsing: the file gets no candidates, so its syntax does
// not stop the plan, but it stays in the input image because the build needs it.
export function classifySources(jungle: JungleSources, request: ClassifyRequest): ProjectSources {
  const testSources = request.testSources.map((entry) => ({ entry, covers: normalizeProjectEntry(entry, "tests.sources") }));
  const testHelpers = request.testHelpers.map((entry) => ({ entry, covers: normalizeProjectEntry(entry, "tests.helpers") }));

  const unscoped: SourceFile[] = jungle.buildFiles.map((path) => {
    const source = testSources.find(({ covers }) => entryCovers(covers, path));
    if (source !== undefined) return file(path, "test-source", `tests.sources: "${source.entry}"`);
    const helper = testHelpers.find(({ covers }) => entryCovers(covers, path));
    if (helper !== undefined) return file(path, "test-helper", `tests.helpers: "${helper.entry}"`);
    return file(path, "mutable", "active in the build, in the mutation scope");
  });

  const scoped = request.scope === null ? unscoped : narrowToScope(unscoped, request.scope);
  if (!scoped.some(isMutable)) {
    throw new InputError(
      `${jungle.jungleFile}: profile "${request.device}" has no files to mutate. ` +
        "All active files are tests or helpers, or lie outside --scope.",
    );
  }
  const files = excludeFiles(scoped, request.exclude).toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    device: request.device,
    jungleFile: jungle.jungleFile,
    files,
    excludeAnnotations: jungle.excludeAnnotations,
    buildSupport: jungle.buildSupport,
    buildLinks: jungle.buildLinks,
    buildDirectories: jungle.buildDirectories,
    outInSourcePath: jungle.outInSourcePath,
  };
}

// Takes files covered by the first matching exclude entry out of mutation. The "no files to mutate" check runs before
// this step: excluding every file is a user decision visible in the plan, not an input error.
function excludeFiles(files: readonly SourceFile[], exclusions: readonly Exclusion[]): readonly SourceFile[] {
  return files.map((f) => {
    if (!isMutable(f)) return f;
    const index = exclusions.findIndex((exclusion) => fileExclusionCovers(exclusion, f.path));
    const matched = exclusions[index];
    return matched === undefined ? f : file(f.path, "config-excluded", `exclude[${index}] (${matched.target} "${matched.value}"): ${matched.reason}`);
  });
}

function narrowToScope(files: readonly SourceFile[], scope: readonly string[]): readonly SourceFile[] {
  const entries = scope.map((entry) => ({ entry, covers: normalizeProjectEntry(entry, "--scope") }));
  const problems = entries.flatMap(({ entry, covers }) => scopeProblem(entry, files.filter((f) => entryCovers(covers, f.path))));
  if (problems.length > 0) throw new InputError(`invalid --scope:\n${problems.map((p) => `  - ${p}`).join("\n")}`);

  return files.map((f) =>
    isMutable(f) && !entries.some(({ covers }) => entryCovers(covers, f.path))
      ? file(f.path, "out-of-scope", "outside --scope")
      : f,
  );
}

function scopeProblem(entry: string, covered: readonly SourceFile[]): string[] {
  if (covered.some(isMutable)) return [];
  if (covered.length === 0) return [`"${entry}" matches no file that is active for the selected device profile`];
  const reasons = [...new Set(covered.map((f) => f.reason))].join("; ");
  return [`"${entry}" matches only files that are not mutated (${reasons})`];
}

const file = (path: string, role: SourceRole, reason: string): SourceFile => ({ path, role, reason });
