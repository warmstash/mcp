import * as path from "node:path";
import * as zlib from "node:zlib";

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_EOCD_SCAN = 65_557;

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
export function extractZipEntries(buf: Buffer): ZipEntry[] {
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
  if (centralDirOffset + centralDirSize > buf.length) {
    throw new Error("Invalid ZIP archive: central directory exceeds buffer bounds");
  }

  const entries: ZipEntry[] = [];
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

    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`ZIP entry "${name}" exceeds ${MAX_ENTRY_BYTES} byte safety cap`);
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
    if (dataEnd > buf.length) {
      throw new Error(`Invalid ZIP archive: compressed data out of bounds for "${name}"`);
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (compressionMethod === 0) {
      if (rawSlice.length > MAX_ENTRY_BYTES) {
        throw new Error(`ZIP entry "${name}" exceeds ${MAX_ENTRY_BYTES} byte safety cap`);
      }
      data = Buffer.from(rawSlice);
    } else if (compressionMethod === 8) {
      data = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for entry "${name}"`,
      );
    }

    totalDecompressed += data.length;
    if (totalDecompressed > MAX_ARCHIVE_BYTES) {
      throw new Error(`ZIP archive decompressed size exceeds ${MAX_ARCHIVE_BYTES} byte safety cap`);
    }
    entries.push({ name, data });
  }

  return entries;
}
