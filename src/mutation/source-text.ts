import { createHash } from "node:crypto";

const BOM = "﻿";

// File text in the coordinate system of the mutant-id-1 schema: UTF-8 without BOM, CRLF replaced by LF.
// Ranges and columns are in UTF-16 units, i.e. indexes of a JS string.
export type SourceText = {
  readonly path: string;
  // SHA-256 of the original bytes, without normalization.
  readonly sha256: string;
  readonly text: string;
};

export type Location = {
  readonly line: number;
  readonly column: number;
  readonly columnUnit: "utf-16";
};

// The file with the BOM removed, still with CRLF. The applier edits it to keep the original bytes.
type RawText = { readonly bom: boolean; readonly raw: string };

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// null when the bytes are not valid UTF-8.
export function decodeRaw(bytes: Uint8Array): RawText | null {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  return decoded.startsWith(BOM) ? { bom: true, raw: decoded.slice(BOM.length) } : { bom: false, raw: decoded };
}

export function encodeRaw({ bom, raw }: RawText): Buffer {
  return Buffer.from(bom ? BOM + raw : raw, "utf8");
}

export function readSourceText(path: string, bytes: Uint8Array): SourceText | null {
  const decoded = decodeRaw(bytes);
  if (decoded === null) return null;
  return { path, sha256: sha256(bytes), text: decoded.raw.replaceAll("\r\n", "\n") };
}

// Converts an index in the normalized text into an index in the text with CRLF.
export function rawOffset(raw: string, normalizedOffset: number): number {
  let r = 0;
  for (let n = 0; n < normalizedOffset; n++) {
    if (raw[r] === "\r" && raw[r + 1] === "\n") r++;
    r++;
  }
  return r;
}

export function locate(text: string, offset: number): Location {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return { line, column: offset - lineStart + 1, columnUnit: "utf-16" };
}
