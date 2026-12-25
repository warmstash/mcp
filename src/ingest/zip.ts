import * as path from "node:path";
import * as zlib from "node:zlib";

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export interface ExtractZipOptions {
  jsonOnly?: boolean;
}

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 256;
const MAX_COMPRESSION_RATIO = 100;
const MAX_EOCD_SCAN = 65_557;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Ieee(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function assertSafeEntryName(name: string): void {
  if (name.includes("\0")) {
    throw new Error(`Unsafe ZIP entry name containing NUL byte`);
  }
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Unsafe absolute ZIP entry path: "${name}"`);
  }
  const segments = path.posix.normalize(normalized).split("/");
  if (segments.includes("..")) {
    throw new Error(`Unsafe ZIP entry path traversal (zip-slip): "${name}"`);
  }
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - MAX_EOCD_SCAN);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        return i;
      }
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory record not found");
}

/**
 * Zero-dependency hardened PKZIP extractor supporting Store (0) and Deflate (8).
 * Reads exclusively from Central Directory offsets (handles streaming data descriptors).
 */
export function extractZipEntries(buf: Buffer, options: ExtractZipOptions = {}): ZipEntry[] {
  if (buf.length < 22) {
    throw new Error("Invalid ZIP archive: buffer too small");
  }
  const eocdOffset = findEocdOffset(buf);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (centralDirOffset === 0xffffffff || totalEntries === 0xffff) {
    throw new Error("ZIP64 archives are not supported");
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds ${MAX_ZIP_ENTRIES} entry safety cap`);
  }
  if (centralDirOffset + centralDirSize > buf.length) {
    throw new Error("Invalid ZIP archive: central directory exceeds buffer bounds");
  }

  const entries: ZipEntry[] = [];
  const usedRanges: Array<[number, number]> = [];
  let cursor = centralDirOffset;
  let totalDecompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length) {
      throw new Error("Invalid ZIP archive: truncated central directory entry");
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== SIG_CENTRAL) {
      throw new Error(`Invalid ZIP archive: bad central directory signature 0x${sig.toString(16)}`);
    }

    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > buf.length) {
      throw new Error("Invalid ZIP archive: truncated entry filename");
    }
    const name = buf.subarray(nameStart, nameEnd).toString("utf8");
    cursor = nameEnd + extraLen + commentLen;

    assertSafeEntryName(name);
    if (name.endsWith("/")) {
      continue;
    }
    if (options.jsonOnly && !name.toLowerCase().endsWith(".json")) {
      continue;
    }

    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`ZIP entry "${name}" exceeds ${MAX_ENTRY_BYTES} byte safety cap`);
    }
    if (
      uncompressedSize > 1024 * 1024 &&
      uncompressedSize > Math.max(1, compressedSize) * MAX_COMPRESSION_RATIO
    ) {
      throw new Error(`ZIP entry "${name}" exceeds compression ratio safety cap`);
    }

    if (localHeaderOffset + 30 > buf.length) {
      throw new Error(`Invalid ZIP archive: local header out of bounds for "${name}"`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== SIG_LOCAL) {
      throw new Error(`Invalid ZIP archive: bad local file header signature for "${name}"`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length || dataEnd < localHeaderOffset) {
      throw new Error(`Invalid ZIP archive: compressed data out of bounds for "${name}"`);
    }
    for (const [prevStart, prevEnd] of usedRanges) {
      if (localHeaderOffset < prevEnd && dataEnd > prevStart) {
        throw new Error(`Invalid ZIP archive: overlapping entry ranges detected for "${name}"`);
      }
    }
    usedRanges.push([localHeaderOffset, dataEnd]);

    const remainingArchive = MAX_ARCHIVE_BYTES - totalDecompressed;
    const maxAllowed = Math.min(MAX_ENTRY_BYTES, remainingArchive);
    if (maxAllowed <= 0) {
      throw new Error(`ZIP archive decompressed size exceeds ${MAX_ARCHIVE_BYTES} byte safety cap`);
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (compressionMethod === 0) {
      if (rawSlice.length > maxAllowed) {
        throw new Error(`ZIP entry "${name}" exceeds ${MAX_ARCHIVE_BYTES} byte safety cap`);
      }
      data = Buffer.from(rawSlice);
    } else if (compressionMethod === 8) {
      data = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxAllowed });
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for entry "${name}"`,
      );
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`Invalid ZIP archive: uncompressed size mismatch for "${name}"`);
    }
    if (crc32Ieee(data) !== expectedCrc) {
      throw new Error(`Invalid ZIP archive: CRC-32 mismatch for "${name}"`);
    }

    totalDecompressed += data.length;
    if (totalDecompressed > MAX_ARCHIVE_BYTES) {
      throw new Error(`ZIP archive decompressed size exceeds ${MAX_ARCHIVE_BYTES} byte safety cap`);
    }
    entries.push({ name, data });
  }

  return entries;
}
