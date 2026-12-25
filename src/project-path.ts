import { isAbsolute, posix, relative, sep } from "node:path";
import { InputError } from "./errors.ts";
import type { Exclusion } from "./invocation.ts";

// Path relative to the project root with `/` as the separator, or null when the file lies outside the root.
export function toProjectPath(root: string, absolute: string): string | null {
  const rel = relative(root, absolute);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

// A config or flag entry (file or folder relative to the project) normalized so it can be compared with file paths.
export function normalizeProjectEntry(entry: string, origin: string): string {
  const normalized = posix.normalize(entry.replaceAll("\\", "/")).replace(/\/+$/, "");
  if (isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../")) {
    throw new InputError(`${origin}: "${entry}" must be a relative path inside the project`);
  }
  return normalized === "." ? "" : normalized;
}

// Compares by segments, so `source/sub` does not cover `source/subway`. An empty entry means the whole project.
export function entryCovers(entry: string, file: string): boolean {
  return entry === "" || file === entry || file.startsWith(`${entry}/`);
}

// Whether a file or folder exclusion covers the path. One definition for source classification (before parsing) and
// the plan report. A folder covers the files under it, not a file with the same path.
export function fileExclusionCovers(exclusion: Pick<Exclusion, "target" | "value">, path: string): boolean {
  if (exclusion.target !== "file" && exclusion.target !== "folder") return false;
  const entry = normalizeProjectEntry(exclusion.value, `exclude (${exclusion.target})`);
  return exclusion.target === "file" ? path === entry : path !== entry && entryCovers(entry, path);
}
