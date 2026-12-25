import type { Stats } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { InputError } from "./errors.ts";
import { toProjectPath } from "./project-path.ts";

export type PathLink = { readonly path: string; readonly target: string };

export type JunglePath = {
  readonly real: string;
  readonly info: Stats;
  readonly links: readonly PathLink[];
  readonly directories: readonly string[];
  readonly outside: boolean;
  readonly outsideCopy: string | null;
};

export const within = (dir: string, file: string): boolean => file === dir || file.startsWith(dir === "/" ? "/" : `${dir}/`);

export function displayPath(root: string, path: string): string {
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

export function projectPath(root: string, file: string, kind = "source"): string {
  const path = toProjectPath(root, file);
  if (path === null) {
    throw new InputError(`monkey.jungle: ${kind} ${file} is outside the project directory ${root}, which is not supported`);
  }
  return path;
}

export function rejectDetour(root: string, through: string, real: string): never {
  throw new InputError(
    `monkey.jungle: the SDK compiler reads ${toProjectPath(root, real) ?? "the project root"} through ${displayPath(root, through)}, ` +
      `a path that goes outside the project directory ${root}, and the input image cannot recreate it. This is not supported.`,
  );
}

// Resolve each component from its actual parent. In particular a link is followed before the next '..' is applied.
// Remember both edges and visited directories, since the path to a file can use directories that contain no copied files.
export async function walkJunglePath(
  root: string, path: string, origin = "monkey.jungle", badDirectory?: (path: string) => never,
): Promise<JunglePath | null> {
  const walk = async (start: string, segments: readonly string[], activeLinks: readonly string[]): Promise<JunglePath | null> => {
    let current = start;
    let info = await lstat(start);
    let outside = false;
    let outsideCopy: string | null = null;
    const links: PathLink[] = [];
    const directories: string[] = [];
    for (const name of segments) {
      if (!info.isDirectory()) return badDirectory?.(current) ?? null;
      if (within(root, current) && current !== root) directories.push(current);
      if (name === ".") continue;

      // Copy external resources at the spelling used by Jungle. An alias inside the external tree
      // is traversed on disk, but its name still belongs to the copy path.
      if (outsideCopy !== null) {
        if (name === "..") {
          throw new InputError(`${origin}: "${displayPath(root, path)}" uses ".." after following a link outside the project directory. A copied directory can have a different parent.`);
        }
        outsideCopy = join(outsideCopy, name);
      }
      const next = name === ".." ? dirname(current) : join(current, name);
      info = await lstat(next);
      if (info.isSymbolicLink()) {
        if (activeLinks.includes(next) || activeLinks.length >= 40) return null;
        const target = await readlink(next);
        const targetIsAbsolute = target.startsWith("/");
        const targetPath = targetIsAbsolute ? target : `${current}/${target}`;
        const [targetStart, targetSegments] = split(targetPath);
        const destination = await walk(targetStart, targetSegments, [...activeLinks, next]);
        if (destination === null) return null;
        const link = { path: next, target: destination.real };
        if (within(root, next)) {
          if (within(root, destination.real)) links.push(link);
          else if (!outside && activeLinks.length === 0) {
            // The image flattens link targets. The original Jungle path names the copy.
            outsideCopy = next;
          }
        }
        outside ||= destination.outside;
        current = destination.real;
        info = destination.info;
      } else {
        current = await realpath(next);
      }
      outside ||= !within(root, current) && (name === ".." || within(root, next));
    }
    if (info.isDirectory() && current !== root && within(root, current)) directories.push(current);
    return { real: current, info, links, directories, outside, outsideCopy };
  };

  function split(absolute: string): [string, string[]] {
    const start = within(root, absolute) ? root : "/";
    const rest = absolute.slice(start.length);
    const segments = rest.split("/").filter((segment) => segment !== "");
    if (rest.endsWith("/")) segments.push(".");
    return [start, segments];
  }

  try {
    const [start, segments] = split(path);
    const value = await walk(start, segments, []);
    if (value !== null && start === "/") return { ...value, outside: true };
    return value;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    if (error.code === "ENOENT" || error.code === "ELOOP") return null;
    if (error.code === "ENOTDIR") return badDirectory?.(path) ?? null;
    throw new InputError(`${origin}: cannot read ${displayPath(root, path)}: ${error.message}`);
  }
}
