import { decodeRaw, encodeRaw, rawOffset, sha256 } from "./source-text.ts";

export const MUTANT_ID_SCHEMA = "mutant-id-1";

// A point change to one file. This is exactly a mutant-id-1 schema record: the mutant ID is the SHA-256 of its canonical form.
export type PointEdit = {
  readonly path: string;
  readonly fileSha256: string;
  // Half-open range in UTF-16 units of the text with the BOM removed and CRLF replaced by LF.
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
};

export type EditResult = { readonly ok: true; readonly bytes: Buffer } | { readonly ok: false; readonly reason: string };

// Keys in lexicographic order, compact separators, UTF-8, no trailing newline.
export function mutantId(edit: PointEdit): string {
  const canonical = JSON.stringify({
    end: edit.end,
    fileSha256: edit.fileSha256,
    original: edit.original,
    path: edit.path,
    replacement: edit.replacement,
    start: edit.start,
  });
  return sha256(Buffer.from(canonical, "utf8"));
}

// Replaces exactly the edit range in the original bytes. The BOM, CRLF and the rest of the file stay unchanged.
// On a mismatch it returns the reason and does not search for another occurrence of the fragment.
export function applyEdit(bytes: Uint8Array, edit: PointEdit): EditResult {
  if (sha256(bytes) !== edit.fileSha256) {
    return { ok: false, reason: `file hash differs from the one recorded in the edit (${edit.fileSha256})` };
  }
  const decoded = decodeRaw(bytes);
  if (decoded === null) return { ok: false, reason: "file is not valid UTF-8" };

  const start = rawOffset(decoded.raw, edit.start);
  const end = rawOffset(decoded.raw, edit.end);
  const found = decoded.raw.slice(start, end).replaceAll("\r\n", "\n");
  if (found !== edit.original) {
    return { ok: false, reason: `range [${edit.start}, ${edit.end}) holds ${JSON.stringify(found)}, expected ${JSON.stringify(edit.original)}` };
  }
  const raw = decoded.raw.slice(0, start) + edit.replacement + decoded.raw.slice(end);
  return { ok: true, bytes: encodeRaw({ bom: decoded.bom, raw }) };
}
