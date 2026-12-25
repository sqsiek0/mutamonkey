import type { BuildLink } from "./jungle-adapter.ts";

export type SourceRole =
  | "mutable" // active in the build and in the mutation scope
  | "test-source" // listed in tests.sources
  | "test-helper" // listed in tests.helpers
  | "out-of-scope" // active, but outside --scope
  | "config-excluded"; // listed by exclude (file, folder): stays in the input image, not parsed or mutated

export type SourceFile = {
  // Relative to the project root, with `/` as the separator. The real path: a file reached through a symbolic link has
  // the target path here, so tests.sources, tests.helpers, --scope and exclude match the file's location, not the link's.
  readonly path: string;
  readonly role: SourceRole;
  readonly reason: string;
};

export type ProjectSources = {
  readonly device: string;
  readonly jungleFile: string;
  // Sorted by path. Every file is active in the build; the role only says whether and why it is mutated.
  readonly files: readonly SourceFile[];
  // Annotations whose declarations the build skips for this profile. The file stays active; declarations with them do not.
  readonly excludeAnnotations: readonly string[];
  // Jungle files, manifest and resources: they go into the input image because the build needs them, but are never mutated.
  readonly buildSupport: readonly string[];
  // Symbolic links through which the build reaches files: the input image recreates them.
  readonly buildLinks: readonly BuildLink[];
  readonly buildDirectories: readonly string[];
  // Jungle sourcePath directory containing --out (relative to project root when inside it), or null when outside recursive entries.
  readonly outInSourcePath: string | null;
};

export const isMutable = (file: SourceFile): boolean => file.role === "mutable";
