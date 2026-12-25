import { crc32, inflateRawSync } from "node:zlib";

// Reads one file from a ZIP archive (the compiler debug log, a few kB). Only what that archive uses: entries stored
// or deflated, sizes and CRC-32 from the central directory (a Java writer puts them in a data descriptor after the
// data, not in the local header), no ZIP64. The entry must have the size and CRC-32 the central directory gives, so a
// corrupt archive is not read as a list. Throws on anything else; the caller reports it as an unreadable log.

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;
// Far above the few kB of a debug log's config.txt; a larger declared size is not that file.
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;

// null when the archive has no entry of that name.
export function zipEntry(archive: Buffer, name: string): Buffer | null {
  const end = endOfCentralDirectory(archive);
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (archive.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error(`no central directory header at byte ${at}`);
    const method = archive.readUInt16LE(at + 10);
    const crc = archive.readUInt32LE(at + 16);
    const compressedSize = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const localOffset = archive.readUInt32LE(at + 42);
    const entryName = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;
    if (entryName !== name) continue;
    return entryData(archive, { localOffset, method, crc, compressedSize, size }, name);
  }
  return null;
}

type Entry = { readonly localOffset: number; readonly method: number; readonly crc: number; readonly compressedSize: number; readonly size: number };

function entryData(archive: Buffer, entry: Entry, name: string): Buffer {
  const { localOffset, method, crc, compressedSize, size } = entry;
  if (archive.readUInt32LE(localOffset) !== LOCAL_HEADER) throw new Error(`${name}: no local header at byte ${localOffset}`);
  if (size > MAX_ENTRY_BYTES) throw new Error(`${name}: declared size ${size} bytes is over the ${MAX_ENTRY_BYTES} byte limit`);
  const start = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
  if (start + compressedSize > archive.length) throw new Error(`${name}: data runs past the end of the archive`);
  const data = archive.subarray(start, start + compressedSize);
  const bytes = method === STORED ? Buffer.from(data) : method === DEFLATED ? inflate(data, size, name) : null;
  if (bytes === null) throw new Error(`${name}: unsupported compression method ${method}`);
  if (bytes.length !== size) throw new Error(`${name}: ${bytes.length} bytes, the central directory gives ${size}`);
  if (crc32(bytes) !== crc) throw new Error(`${name}: CRC-32 does not match the central directory`);
  return bytes;
}

// Inflates at most one byte past the declared size, so an entry larger than declared fails the size check.
function inflate(data: Buffer, size: number, name: string): Buffer {
  try {
    return inflateRawSync(data, { maxOutputLength: size + 1 });
  } catch (error) {
    throw new Error(`${name}: cannot inflate: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The record sits at the end, before a comment of at most 65535 bytes.
function endOfCentralDirectory(archive: Buffer): number {
  for (let at = archive.length - 22; at >= Math.max(0, archive.length - 22 - 0xffff); at--) {
    if (archive.readUInt32LE(at) === END_OF_CENTRAL_DIRECTORY) return at;
  }
  throw new Error("not a ZIP archive: no end of central directory record");
}
