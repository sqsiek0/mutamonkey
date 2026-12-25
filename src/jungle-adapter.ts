import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { InputError } from "./errors.ts";
import { MANIFEST_FILE } from "./input-image.ts";
import { displayPath, projectPath, rejectDetour, walkJunglePath, within, type JunglePath, type PathLink } from "./jungle-path.ts";
import { compilerAcceptsStars, jungleLine, readEffectiveJungle, type JungleLiteral } from "./jungle-reader.ts";
import { toProjectPath } from "./project-path.ts";

const JUNGLE_FILE = "monkey.jungle";
const SOURCE_SUFFIX = ".mc";

export type JungleSources = {
  readonly root: string;
  readonly jungleFile: string;
  readonly buildFiles: readonly string[];
  readonly buildLinks: readonly BuildLink[];
  readonly buildDirectories: readonly string[];
  readonly excludeAnnotations: readonly string[];
  readonly buildSupport: readonly string[];
  readonly outInSourcePath: string | null;
};

export type BuildLink = PathLink;

export type JungleRequest = {
  readonly project: string;
  readonly device: string;
  readonly sdk: string;
  readonly out: string;
};

type ImagePaths = {
  readonly links: Map<string, string>;
  readonly directories: Set<string>;
};

export async function readJungleSources(request: JungleRequest): Promise<JungleSources> {
  const root = await realpath(request.project);
  const jungleFile = join(root, JUNGLE_FILE);
  const jungle = await walkJunglePath(root, jungleFile);
  if (jungle === null || !jungle.info.isFile()) {
    throw new InputError(`${jungleFile}: no Jungle file in the project root (expected ${JUNGLE_FILE})`);
  }

  const image: ImagePaths = { links: new Map(), directories: new Set() };
  const support = new Set<string>();
  const effective = await readEffectiveJungle(jungleFile, request.sdk, request.device, async (literal) => {
    const entry = pathEntry(root, literal);
    const path = await walkJunglePath(root, entry.absolute, entry.origin);
    if (path === null || !path.info.isFile()) {
      throw new InputError(`${entry.origin}: no application manifest at "${literal.value}"`);
    }
    support.add(keepSupport(root, entry, path, image));
    return path.real;
  });

  for (const junglePath of effective.jungles) {
    const path = junglePath === jungleFile ? jungle : await walkJunglePath(root, junglePath);
    if (path === null || !path.info.isFile()) throw new InputError(`${junglePath}: Jungle file disappeared while reading it`);
    support.add(keepSupport(root, { absolute: junglePath, fixed: false, origin: JUNGLE_FILE }, path, image));
  }

  const out = await realpath(request.out).catch(() => null);
  const expansion: SourceExpansion = {
    image, root, out, resolvedOut: out ?? await resolveOutputDir(request.out),
    outInSourcePath: null, files: new Set(), expanded: new Set(),
  };
  for (const literal of effective.sourcePath) await expandSourcePath(literal, expansion);
  for (const literal of effective.resourcePath) await expandResourcePath(literal, expansion, support);

  const buildFiles = [...expansion.files].map((file) => projectPath(root, file)).sort();
  const buildLinks = [...image.links].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, target]) => ({
    path: projectPath(root, path, "link"),
    target: target === root ? "." : projectPath(root, target, "link target"),
  }));
  const buildSupport = [...support].filter((file) => !expansion.files.has(file)).map((file) => projectPath(root, file, "build file")).sort();

  const implicitDirectories = new Set<string>();
  for (const path of [...buildFiles, ...buildSupport, ...buildLinks.map((link) => link.path)]) {
    if (path === MANIFEST_FILE || path.startsWith(`${MANIFEST_FILE}/`)) {
      throw new InputError(`${JUNGLE_FILE}: ${path} conflicts with the input image manifest`);
    }
    for (let parent = dirname(path); parent !== "." && !implicitDirectories.has(parent); parent = dirname(parent)) {
      implicitDirectories.add(parent);
    }
  }
  const buildDirectories = [...image.directories].map((dir) => projectPath(root, dir, "directory"))
    .filter((dir) => !implicitDirectories.has(dir)).sort();
  if (buildDirectories.some((dir) => dir === MANIFEST_FILE || dir.startsWith(`${MANIFEST_FILE}/`))) {
    throw new InputError(`${JUNGLE_FILE}: a build directory conflicts with the input image manifest`);
  }
  return {
    root, jungleFile: JUNGLE_FILE, buildFiles, buildLinks, buildDirectories, buildSupport,
    excludeAnnotations: effective.excludeAnnotations,
    outInSourcePath: expansion.outInSourcePath,
  };
}

async function resolveOutputDir(outPath: string): Promise<string> {
  let current = resolve(outPath);
  const trailing: string[] = [];
  for (;;) {
    const real = await realpath(current).catch(() => null);
    if (real !== null) return join(real, ...trailing.reverse());
    const parent = dirname(current);
    if (parent === current) return current;
    trailing.push(basename(current));
    current = parent;
  }
}

type PathEntry = { readonly absolute: string; readonly fixed: boolean; readonly origin: string };

function pathEntry(root: string, literal: JungleLiteral): PathEntry {
  const value = literal.value.replaceAll("\\", "/");
  const fixed = value.startsWith("/");
  return {
    absolute: fixed ? value : `${literal.source === undefined ? root : dirname(literal.source)}/${value}`,
    fixed,
    origin: literal.location === undefined ? JUNGLE_FILE : jungleLine(root, literal.location),
  };
}

function checkReplay(root: string, entry: PathEntry, path: JunglePath): void {
  if (path.outside && within(root, path.real)) rejectDetour(root, entry.absolute, path.real);
  if (entry.fixed && within(root, path.real)) {
    throw new InputError(`${entry.origin}: absolute path "${entry.absolute}" cannot be relocated to the input image`);
  }
}

function keepPath(path: JunglePath, image: ImagePaths): void {
  for (const link of path.links) image.links.set(link.path, link.target);
  for (const directory of path.directories) image.directories.add(directory);
}

type PathPattern = { readonly entry: PathEntry; readonly recursive: boolean; readonly suffix: string | null };

function pathPattern(root: string, literal: JungleLiteral): PathPattern {
  const entry = pathEntry(root, literal);
  const pattern = /\/(\*{1,2})([^*]+)$/.exec(literal.value.replaceAll("\\", "/"));
  if (!compilerAcceptsStars(literal.value)) {
    throw new InputError(`${entry.origin}: expanded pattern "${literal.value}" is not compatible with the SDK compiler`);
  }
  if (pattern === null) return { entry, recursive: true, suffix: null };
  return {
    entry: { ...entry, absolute: entry.absolute.slice(0, -pattern[0].length) || "/" },
    recursive: pattern[1] === "**",
    suffix: pattern[2] ?? "",
  };
}

async function walkEntry(pattern: PathPattern, literal: JungleLiteral, root: string): Promise<JunglePath | null> {
  const { entry, suffix } = pattern;
  const badDirectory = (path: string): never => {
    throw new InputError(`${entry.origin}: pattern directory for "${literal.value}" is not a directory: ${path}`);
  };
  const path = await walkJunglePath(root, entry.absolute, entry.origin, suffix === null ? undefined : badDirectory);
  if (suffix !== null && path !== null && !path.info.isDirectory()) badDirectory(entry.absolute);
  return path;
}

type SourceExpansion = {
  readonly image: ImagePaths;
  readonly root: string;
  readonly out: string | null;
  readonly resolvedOut: string;
  outInSourcePath: string | null;
  readonly files: Set<string>;
  readonly expanded: Set<string>;
};

async function expandSourcePath(literal: JungleLiteral, found: SourceExpansion): Promise<void> {
  if (literal.value === "") return;
  const pattern = pathPattern(found.root, literal);
  const { entry, recursive, suffix } = pattern;
  const path = await walkEntry(pattern, literal, found.root);
  if (path === null) return;
  checkReplay(found.root, entry, path);
  if (path.info.isDirectory()) {
    if (recursive && within(path.real, found.resolvedOut) && found.outInSourcePath === null) {
      found.outInSourcePath = path.real === found.root ? "." : (toProjectPath(found.root, path.real) ?? path.real);
    }
    if (recursive && path.real !== found.root && within(path.real, found.root)) rejectDetour(found.root, entry.absolute, found.root);
    if (within(found.root, path.real)) keepPath(path, found.image);
    await scanSources(path.real, entry, [], found, path.links.length > 0, recursive, suffix);
  } else if (path.info.isFile() && path.real.endsWith(SOURCE_SUFFIX)) {
    projectPath(found.root, path.real);
    keepPath(path, found.image);
    found.files.add(path.real);
  }
}

// SDK patterns filter candidate names. A matching .mc directory is itself scanned as a directory entry.
async function scanSources(
  dir: string,
  via: PathEntry,
  ancestors: readonly string[],
  found: SourceExpansion,
  aliased: boolean,
  recursive = true,
  suffix: string | null = null,
): Promise<void> {
  if (ancestors.includes(dir)) {
    throw new InputError(
      `${JUNGLE_FILE}: symbolic link ${displayPath(found.root, via.absolute)} leads to a directory that contains it. ` +
        "The SDK compiler then aborts the build with the error “Is a directory”.",
    );
  }
  if (dir === found.out) return;
  const key = `${dir}\0${aliased}`;
  if (found.expanded.has(key) && recursive && suffix === null) return;
  const nextAncestors = [...ancestors, dir];
  for (const entry of await scanDirectory(dir)) {
    const candidate = join(dir, entry.name);
    const matches = entry.name.endsWith(SOURCE_SUFFIX) && (suffix === null || entry.name.endsWith(suffix));
    if (matches && entry.isSymbolicLink()) {
      if (aliased && within(found.root, dir)) {
        throw new InputError(`${JUNGLE_FILE}: ${displayPath(found.root, candidate)} is a source link inside a directory reached through a link. The input image cannot guarantee the same source list.`);
      }
      const path = await walkJunglePath(found.root, candidate);
      if (path === null) continue;
      const through = { ...via, absolute: candidate };
      checkReplay(found.root, through, path);
      if (path.info.isDirectory()) {
        if (path.real !== found.root && within(path.real, found.root)) rejectDetour(found.root, candidate, found.root);
        if (within(found.root, path.real)) keepPath(path, found.image);
        await scanSources(path.real, through, nextAncestors, found, true);
      } else if (path.info.isFile() && path.real.endsWith(SOURCE_SUFFIX)) {
        projectPath(found.root, path.real);
        keepPath(path, found.image);
        found.files.add(path.real);
      }
    } else if (matches && entry.isFile()) {
      projectPath(found.root, candidate);
      found.files.add(candidate);
    } else if (entry.isDirectory() && (recursive || matches)) {
      if (!within(found.root, dir) && within(found.root, candidate)) rejectDetour(found.root, via.absolute, candidate);
      const matchWholeDirectory = matches && suffix !== null;
      await scanSources(candidate, via, nextAncestors, found, aliased, recursive || matches, matchWholeDirectory ? null : suffix);
    }
  }
  if (recursive && suffix === null) found.expanded.add(key);
}

async function scanDirectory(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InputError(`${JUNGLE_FILE}: the SDK compiler scans ${dir}, which cannot be read: ${reason}`);
  }
}

function keepSupport(root: string, entry: PathEntry, path: JunglePath, image: ImagePaths): string {
  checkReplay(root, entry, path);
  if (!within(root, path.real) && entry.fixed) {
    throw new InputError(`${entry.origin}: absolute path "${entry.absolute}" cannot be relocated to the input image`);
  }
  const copy = within(root, path.real) ? path.real : path.outsideCopy;
  if (copy === null) {
    throw new InputError(`${entry.origin}: build file ${displayPath(root, entry.absolute)} goes outside the project directory ${root} and cannot be copied to the input image`);
  }
  keepPath(path, image);
  return copy;
}

async function expandResourcePath(literal: JungleLiteral, found: SourceExpansion, support: Set<string>): Promise<void> {
  if (literal.value === "") return;
  const pattern = pathPattern(found.root, literal);
  const path = await walkEntry(pattern, literal, found.root);
  if (path === null || found.out !== null && within(found.out, path.real)) return;
  const copy = keepSupport(found.root, pattern.entry, path, found.image);
  if (path.info.isFile()) support.add(copy);
  if (!path.info.isDirectory()) return;
  if (copy !== found.root) found.image.directories.add(copy);
  const scan = { found, support, origin: pattern.entry.origin, completed: new Map<string, boolean>() };
  await scanResources(scan, path.real, copy, pattern.recursive, pattern.suffix);
}

type ResourceScan = {
  readonly found: SourceExpansion;
  readonly support: Set<string>;
  readonly origin: string;
  readonly completed: Map<string, boolean>;
};

async function scanResources(
  scan: ResourceScan, dir: string, copy: string, recursive: boolean, suffix: string | null,
  ancestors: readonly string[] = [],
): Promise<boolean> {
  const nextAncestors = [...ancestors, dir];
  const { found, support, origin, completed } = scan;
  const key = JSON.stringify([dir, copy, recursive, suffix]);
  const prior = completed.get(key);
  if (prior !== undefined) return prior;
  let copied = false;
  for (const entry of await scanDirectory(dir)) {
    if (entry.name === ".git") continue;
    const candidate = join(dir, entry.name);
    if (found.out !== null && within(found.out, candidate)) continue;
    const target = join(copy, entry.name);
    const matches = suffix === null || entry.name.endsWith(suffix);
    if (entry.isDirectory()) {
      if ((recursive || matches) && await scanResources(scan, candidate, target, true, matches ? null : suffix, nextAncestors)) {
        copied = true;
      }
      continue;
    }

    const matchesFile = matches && !entry.name.endsWith(SOURCE_SUFFIX);
    const scanLink = entry.isSymbolicLink() && (recursive || matches);
    if (!matchesFile && !scanLink) continue;
    const path = await walkJunglePath(found.root, candidate);
    if (path === null || found.out !== null && within(found.out, path.real)) continue;
    if (scanLink && displayPath(found.root, path.real).split("/").includes(".git")) continue;
    if (scanLink && path.info.isDirectory()) {
      if (path.outside || nextAncestors.some((ancestor) => within(path.real, ancestor))) {
        const reason = path.outside ? "leaves the project" : "points to an ancestor";
        throw new InputError(`${origin}: resource directory link "${displayPath(found.root, target)}" ${reason} and cannot be replayed safely`);
      }
      if (await scanResources(scan, path.real, path.real, true, matches ? null : suffix, nextAncestors)) {
        keepPath(path, found.image);
        copied = true;
      }
    } else if (matchesFile && path.info.isFile()) {
      support.add(dir !== copy ? target : keepSupport(found.root, { absolute: candidate, fixed: false, origin: JUNGLE_FILE }, path, found.image));
      copied = true;
    }
  }
  completed.set(key, copied);
  return copied;
}
