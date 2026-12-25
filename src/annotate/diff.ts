export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export type DiffLine = {
  readonly kind: "context" | "added" | "deleted";
  readonly newLine: number | null;
  readonly text: string;
};

export type DiffHunk = {
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly DiffLine[];
};

export type DiffFile = {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly status: DiffFileStatus;
  readonly binary: boolean;
  readonly newBlobPrefix: string | null;
  readonly hunks: readonly DiffHunk[];
};

export type ParseDiffResult =
  | { readonly ok: true; readonly files: readonly DiffFile[] }
  | { readonly ok: false; readonly reason: string };

type MutableDiffFile = {
  gitOldPath: string | null;
  gitNewPath: string | null;
  oldPrefix: string | null;
  newPrefix: string | null;
  hasGitHeader: boolean;
  headerOldPath: string | null;
  headerNewPath: string | null;
  hasHeaderOld: boolean;
  hasHeaderNew: boolean;
  renameFrom: string | null;
  renameTo: string | null;
  copyFrom: string | null;
  copyTo: string | null;
  modeChange: "none" | "old" | "both";
  isNewFile: boolean;
  isDeletedFile: boolean;
  binary: boolean;
  inBinaryPatch: boolean;
  newBlobPrefix: string | null;
  hunks: DiffHunk[];
};

type ActiveHunk = {
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  newCursor: number;
  oldSeen: number;
  newSeen: number;
  readonly lines: DiffLine[];
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const INDEX_HEADER = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})(?: \d+)?$/;
const GIT_PREFIX_PAIRS: readonly (readonly [string, string])[] = [
  ["a/", "b/"],
  ["i/", "w/"],
  ["c/", "w/"],
  ["c/", "i/"],
  ["o/", "w/"],
  ["o/", "i/"],
  ["a/", "w/"],
  ["i/", "b/"],
];

export function parseUnifiedDiff(text: string): ParseDiffResult {
  const lines = splitDiffLines(text);
  const files: DiffFile[] = [];

  let currentFile: MutableDiffFile | null = null;
  let activeHunk: ActiveHunk | null = null;

  const finishHunk = (): string | null => {
    if (activeHunk === null) return null;
    if (activeHunk.oldSeen !== activeHunk.oldCount || activeHunk.newSeen !== activeHunk.newCount) {
      return `hunk line count mismatch: expected -${activeHunk.oldCount}/+${activeHunk.newCount}, got -${activeHunk.oldSeen}/+${activeHunk.newSeen}`;
    }
    if (currentFile === null) return "hunk without file header";
    currentFile.hunks.push({
      newStart: activeHunk.newStart,
      newCount: activeHunk.newCount,
      lines: activeHunk.lines,
    });
    activeHunk = null;
    return null;
  };

  const finishFile = (): string | null => {
    const hunkError = finishHunk();
    if (hunkError !== null) return hunkError;
    if (currentFile === null) return null;
    if (currentFile.hasHeaderOld !== currentFile.hasHeaderNew) return "expected both --- and +++ file headers";
    if (!currentFile.binary && currentFile.hasHeaderOld && currentFile.hunks.length === 0) {
      return "file headers without a hunk";
    }
    if ((currentFile.renameFrom === null) !== (currentFile.renameTo === null) ||
        (currentFile.copyFrom === null) !== (currentFile.copyTo === null) || currentFile.modeChange === "old") {
      return "incomplete Git file metadata";
    }
    const metadataOnly = currentFile.isNewFile || currentFile.isDeletedFile || currentFile.modeChange === "both" ||
      currentFile.renameTo !== null || currentFile.copyTo !== null;
    if (!currentFile.binary && currentFile.hunks.length === 0 && !metadataOnly) return "incomplete Git file section";
    files.push(finalizeFile(currentFile));
    currentFile = null;
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNumber = i + 1;

    if (activeHunk !== null) {
      const needsMore = activeHunk.oldSeen < activeHunk.oldCount || activeHunk.newSeen < activeHunk.newCount;
      if (line.startsWith("\\ ")) {
        continue;
      }
      if (needsMore) {
        if (line.startsWith(" ") || line === "") {
          activeHunk.lines.push({
            kind: "context",
            newLine: activeHunk.newCursor++,
            text: line === "" ? "" : line.slice(1),
          });
          activeHunk.oldSeen++;
          activeHunk.newSeen++;
          continue;
        }
        if (line.startsWith("+")) {
          activeHunk.lines.push({
            kind: "added",
            newLine: activeHunk.newCursor++,
            text: line.slice(1),
          });
          activeHunk.newSeen++;
          continue;
        }
        if (line.startsWith("-")) {
          activeHunk.lines.push({
            kind: "deleted",
            newLine: null,
            text: line.slice(1),
          });
          activeHunk.oldSeen++;
          continue;
        }
        return {
          ok: false,
          reason: `line ${lineNumber}: unexpected line inside hunk (expected -${activeHunk.oldCount}/+${activeHunk.newCount}, got -${activeHunk.oldSeen}/+${activeHunk.newSeen})`,
        };
      }

      // Counts are satisfied; handle another hunk, a new file header, a format-patch trailer, or reject extra lines.
      if (line === "-- ") {
        const error = finishFile();
        if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
        break;
      }
      if (line.startsWith("@@")) {
        const error = finishHunk();
        if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
      } else if (line.startsWith("diff --git ") || line.startsWith("--- ")) {
        const error = finishFile();
        if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
      } else if (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-")) {
        return {
          ok: false,
          reason: `line ${lineNumber}: hunk has extra lines beyond declared count -${activeHunk.oldCount}/+${activeHunk.newCount}`,
        };
      } else {
        const error = finishHunk();
        if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
      }
    }

    if (currentFile?.inBinaryPatch === true) {
      if (!line.startsWith("diff --git ")) continue;
    }

    if (line === "-- " && currentFile !== null && activeHunk === null) {
      const error = finishFile();
      if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
      break;
    }

    if (line.startsWith("diff --git ")) {
      const error = finishFile();
      if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
      const parsed = parseDiffGitLine(line.slice("diff --git ".length));
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      const prefixPair = detectGitPrefixPair(parsed.oldPath, parsed.newPath);
      currentFile = emptyFile();
      currentFile.hasGitHeader = true;
      currentFile.oldPrefix = prefixPair?.[0] ?? null;
      currentFile.newPrefix = prefixPair?.[1] ?? null;
      currentFile.gitOldPath = prefixPair === null ? parsed.oldPath : parsed.oldPath.slice(prefixPair[0].length);
      currentFile.gitNewPath = prefixPair === null ? parsed.newPath : parsed.newPath.slice(prefixPair[1].length);
      continue;
    }

    if (line.startsWith("--- ")) {
      if (currentFile !== null && (currentFile.hunks.length > 0 || currentFile.hasHeaderOld)) {
        const error = finishFile();
        if (error !== null) return { ok: false, reason: `line ${lineNumber}: ${error}` };
      }
      if (currentFile === null) currentFile = emptyFile();
      const strip = currentFile.hasGitHeader ? currentFile.oldPrefix : "a/";
      const parsed = parseHeaderPath(line.slice(4), strip);
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      currentFile.headerOldPath = parsed.value;
      currentFile.hasHeaderOld = true;
      continue;
    }

    if (line.startsWith("+++ ")) {
      if (currentFile === null || !currentFile.hasHeaderOld || currentFile.hasHeaderNew) {
        return { ok: false, reason: `line ${lineNumber}: unexpected +++ header` };
      }
      const strip = currentFile.hasGitHeader ? currentFile.newPrefix : "b/";
      const parsed = parseHeaderPath(line.slice(4), strip);
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      currentFile.headerNewPath = parsed.value;
      currentFile.hasHeaderNew = true;
      continue;
    }

    if (line.startsWith("@@")) {
      if (currentFile === null || !currentFile.hasHeaderOld || !currentFile.hasHeaderNew) {
        return { ok: false, reason: `line ${lineNumber}: hunk header without both --- and +++ file headers` };
      }
      const match = HUNK_HEADER.exec(line);
      if (match === null) {
        return { ok: false, reason: `line ${lineNumber}: malformed hunk header: ${line}` };
      }
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      activeHunk = {
        oldCount,
        newStart,
        newCount,
        newCursor: newStart,
        oldSeen: 0,
        newSeen: 0,
        lines: [],
      };
      continue;
    }

    if (currentFile === null) continue;

    if (line === "") continue;
    if (currentFile.hasHeaderOld || /^[+@ -]/.test(line)) {
      return { ok: false, reason: `line ${lineNumber}: unexpected content outside a hunk` };
    }

    if (line.startsWith("rename from ")) {
      const parsed = unquoteGitPath(line.slice("rename from ".length));
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      currentFile.renameFrom = parsed.value;
      continue;
    }
    if (line.startsWith("rename to ")) {
      const parsed = unquoteGitPath(line.slice("rename to ".length));
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      currentFile.renameTo = parsed.value;
      continue;
    }
    if (line.startsWith("copy from ")) {
      const parsed = unquoteGitPath(line.slice("copy from ".length));
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      currentFile.copyFrom = parsed.value;
      continue;
    }
    if (line.startsWith("copy to ")) {
      const parsed = unquoteGitPath(line.slice("copy to ".length));
      if (!parsed.ok) return { ok: false, reason: `line ${lineNumber}: ${parsed.reason}` };
      currentFile.copyTo = parsed.value;
      continue;
    }
    const indexMatch = INDEX_HEADER.exec(line);
    if (indexMatch !== null) {
      const newBlob = indexMatch[2]!;
      currentFile.newBlobPrefix = /^0+$/.test(newBlob) ? null : newBlob;
      continue;
    }
    if (line.startsWith("old mode ")) {
      currentFile.modeChange = "old";
      continue;
    }
    if (line.startsWith("new mode ") && currentFile.modeChange === "old") {
      currentFile.modeChange = "both";
      continue;
    }
    if (line.startsWith("new file mode ")) {
      currentFile.isNewFile = true;
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      currentFile.isDeletedFile = true;
      continue;
    }
    if (line === "GIT binary patch") {
      currentFile.binary = true;
      currentFile.inBinaryPatch = true;
      continue;
    }
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      currentFile.binary = true;
      applyBinaryPaths(currentFile, line);
      continue;
    }
  }

  const finalError = finishFile();
  if (finalError !== null) return { ok: false, reason: finalError };
  if (files.length === 0 && text.trim() !== "") {
    return { ok: false, reason: "input does not contain a unified diff" };
  }
  return { ok: true, files };
}

function splitDiffLines(text: string): string[] {
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized === "") return [];
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function emptyFile(): MutableDiffFile {
  return {
    gitOldPath: null,
    gitNewPath: null,
    oldPrefix: null,
    newPrefix: null,
    hasGitHeader: false,
    headerOldPath: null,
    headerNewPath: null,
    hasHeaderOld: false,
    hasHeaderNew: false,
    renameFrom: null,
    renameTo: null,
    copyFrom: null,
    copyTo: null,
    modeChange: "none",
    isNewFile: false,
    isDeletedFile: false,
    binary: false,
    inBinaryPatch: false,
    newBlobPrefix: null,
    hunks: [],
  };
}

function finalizeFile(file: MutableDiffFile): DiffFile {
  const rawOld = file.renameFrom ?? file.copyFrom ?? (file.hasHeaderOld ? file.headerOldPath : file.gitOldPath);
  const rawNew = file.renameTo ?? file.copyTo ?? (file.hasHeaderNew ? file.headerNewPath : file.gitNewPath);
  const common = {
    binary: file.binary,
    newBlobPrefix: file.newBlobPrefix,
    hunks: file.hunks,
  };

  if (file.copyFrom !== null || file.copyTo !== null) {
    return { oldPath: rawOld, newPath: rawNew, status: "added", ...common };
  }
  if (file.renameFrom !== null || file.renameTo !== null) {
    return { oldPath: rawOld, newPath: rawNew, status: "renamed", ...common };
  }
  if (file.isNewFile || (file.hasHeaderOld && file.headerOldPath === null)) {
    return { oldPath: null, newPath: rawNew, status: "added", ...common };
  }
  if (file.isDeletedFile || (file.hasHeaderNew && file.headerNewPath === null)) {
    return { oldPath: rawOld, newPath: null, status: "deleted", ...common };
  }
  if (rawOld !== null && rawNew !== null && rawOld !== rawNew) {
    return { oldPath: rawOld, newPath: rawNew, status: "renamed", ...common };
  }
  return { oldPath: rawOld, newPath: rawNew, status: "modified", ...common };
}

function applyBinaryPaths(file: MutableDiffFile, line: string): void {
  const body = line.slice("Binary files ".length, -" differ".length);
  const sep = body.indexOf(" and ");
  if (sep === -1) return;
  const left = body.slice(0, sep);
  const right = body.slice(sep + " and ".length);
  const oldStrip = file.hasGitHeader ? file.oldPrefix : "a/";
  const newStrip = file.hasGitHeader ? file.newPrefix : "b/";
  if (left === "/dev/null") {
    file.hasHeaderOld = true;
    file.headerOldPath = null;
    file.isNewFile = true;
  } else {
    const parsedLeft = parseHeaderPath(left, oldStrip);
    if (parsedLeft.ok) {
      file.hasHeaderOld = true;
      file.headerOldPath = parsedLeft.value;
    }
  }
  if (right === "/dev/null") {
    file.hasHeaderNew = true;
    file.headerNewPath = null;
    file.isDeletedFile = true;
  } else {
    const parsedRight = parseHeaderPath(right, newStrip);
    if (parsedRight.ok) {
      file.hasHeaderNew = true;
      file.headerNewPath = parsedRight.value;
    }
  }
}

function parseHeaderPath(
  raw: string,
  prefix: string | null,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.startsWith('"') ? extractQuotedPrefix(raw) : raw.split("\t")[0] ?? "";
  if (trimmed === "/dev/null") return { ok: true, value: null };
  const unquoted = unquoteGitPath(trimmed);
  if (!unquoted.ok) return unquoted;
  if (unquoted.value === "/dev/null") return { ok: true, value: null };
  return { ok: true, value: prefix === null ? unquoted.value : stripPrefix(unquoted.value, prefix) };
}

function extractQuotedPrefix(raw: string): string {
  let escaped = false;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') return raw.slice(0, i + 1);
  }
  return raw;
}

function parseDiffGitLine(
  rest: string,
): { readonly ok: true; readonly oldPath: string; readonly newPath: string } | { readonly ok: false; readonly reason: string } {
  if (!rest.includes('"')) {
    const mid = (rest.length - 1) / 2;
    if (Number.isInteger(mid) && rest[mid] === " ") {
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      // Identical paths under --no-prefix (including spaces): `<path> <path>`.
      if (left === right) {
        return { ok: true, oldPath: left, newPath: right };
      }
      // Identical paths under any git prefix pair (including spaces): `<oldPfx><path> <newPfx><path>`.
      const pair = detectGitPrefixPair(left, right);
      if (pair !== null && left.slice(pair[0].length) === right.slice(pair[1].length)) {
        return { ok: true, oldPath: left, newPath: right };
      }
    }
    for (const [oldPrefix, newPrefix] of GIT_PREFIX_PAIRS) {
      if (!rest.startsWith(oldPrefix)) continue;
      const needle = ` ${newPrefix}`;
      const splitAt = rest.indexOf(needle);
      if (splitAt !== -1 && rest.indexOf(needle, splitAt + 1) === -1) {
        return { ok: true, oldPath: rest.slice(0, splitAt), newPath: rest.slice(splitAt + 1) };
      }
    }
  }

  const first = readGitToken(rest, 0);
  if (!first.ok) return first;
  let pos = first.nextIndex;
  while (pos < rest.length && rest[pos] === " ") pos++;
  const second = readGitToken(rest, pos);
  if (!second.ok) return second;
  return { ok: true, oldPath: first.value, newPath: second.value };
}

function detectGitPrefixPair(oldPath: string, newPath: string): readonly [string, string] | null {
  for (const pair of GIT_PREFIX_PAIRS) {
    if (oldPath.startsWith(pair[0]) && newPath.startsWith(pair[1])) {
      return pair;
    }
  }
  return null;
}

function readGitToken(
  input: string,
  start: number,
): { readonly ok: true; readonly value: string; readonly nextIndex: number } | { readonly ok: false; readonly reason: string } {
  if (start >= input.length) return { ok: false, reason: "missing path in diff --git header" };
  if (input[start] === '"') {
    const quoted = extractQuotedPrefix(input.slice(start));
    const unquoted = unquoteGitPath(quoted);
    if (!unquoted.ok) return unquoted;
    return { ok: true, value: unquoted.value, nextIndex: start + quoted.length };
  }
  const space = input.indexOf(" ", start);
  if (space === -1) return { ok: true, value: input.slice(start), nextIndex: input.length };
  return { ok: true, value: input.slice(start, space), nextIndex: space };
}

function unquoteGitPath(
  raw: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  if (!raw.startsWith('"')) return { ok: true, value: raw };
  if (raw.length < 2 || !raw.endsWith('"')) return { ok: false, reason: `unterminated quoted path: ${raw}` };

  const bytes: number[] = [];
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      for (const byte of Buffer.from(ch, "utf8")) bytes.push(byte);
      continue;
    }
    i++;
    if (i >= raw.length - 1) return { ok: false, reason: `incomplete escape in quoted path: ${raw}` };
    const esc = raw[i]!;
    switch (esc) {
      case "\\":
        bytes.push(0x5c);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "a":
        bytes.push(0x07);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "v":
        bytes.push(0x0b);
        break;
      default: {
        const octal = raw.slice(i, i + 3);
        if (/^[0-7]{3}$/.test(octal)) {
          bytes.push(Number.parseInt(octal, 8));
          i += 2;
        } else {
          return { ok: false, reason: `unsupported escape \\${esc} in quoted path: ${raw}` };
        }
      }
    }
  }
  return { ok: true, value: Buffer.from(bytes).toString("utf8") };
}

function stripPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}
