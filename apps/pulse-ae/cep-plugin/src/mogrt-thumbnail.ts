import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { PulseError } from "@pulse/protocol";
import { crc32, decodePngToRgba, encodeRgbaPng, resampleRgba } from "./png-contact-sheet.js";

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;

const EOCD_FIXED_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const MAX_ZIP_COMMENT_LENGTH = 0xffff;
const CENTRAL_DIR_FIXED_SIZE = 46;
const LOCAL_HEADER_FIXED_SIZE = 30;
const DATA_DESCRIPTOR_SIGNED_SIZE = 16;
const DATA_DESCRIPTOR_UNSIGNED_SIZE = 12;

const BIT_FLAG_ENCRYPTED = 0x0001;
const BIT_FLAG_DATA_DESCRIPTOR = 0x0008;
const BIT_FLAG_UTF8 = 0x0800;
const MAX_UINT32 = 0xffffffff;

const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY_COUNT = 2048;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_THUMB_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_THUMB_DIMENSION = 4096;
const MAX_POSTER_DIMENSION = 16_384;
const MAX_POSTER_PIXELS = 64_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP64_WARNING = "MOGRT uses ZIP64 format; poster thumbnail left unchanged";
const MISSING_THUMB_WARNING =
  "No thumb.png entry found in .mogrt archive; poster thumbnail left unchanged";

export interface PatchMogrtPosterResult {
  patched: boolean;
  width: number;
  height: number;
  entryName?: string;
  warning?: string;
}

interface ParsedCentralDirEntry {
  cdIndex: number;
  name: string;
  rawNameBytes: Buffer;
  rawCdHeader: Buffer;
  commentBytes: Buffer;
  generalPurposeBitFlag: number;
  compressionMethod: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  localDataStart: number;
  localDataEnd: number;
  localFlags: number;
  rawSpanEnd: number;
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < EOCD_FIXED_SIZE) {
    return -1;
  }
  const minOffset = Math.max(0, buf.length - EOCD_FIXED_SIZE - MAX_ZIP_COMMENT_LENGTH);
  for (let i = buf.length - EOCD_FIXED_SIZE; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + EOCD_FIXED_SIZE + commentLen === buf.length) {
      return i;
    }
  }
  return -1;
}

function validateZipEntryName(rawNameBytes: Buffer, name: string): void {
  if (rawNameBytes.length === 0 || name.length === 0) {
    throw new PulseError("ERR_HOST_EXECUTION", "MOGRT archive contains an empty entry name");
  }
  if (rawNameBytes.includes(0x00)) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "MOGRT archive entry name contains forbidden NUL byte",
    );
  }
  if (name.startsWith("/") || name.startsWith("\\") || /^[A-Za-z]:/.test(name)) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `MOGRT archive contains unsafe absolute entry path: "${name}"`,
    );
  }
  const segments = name.split(/[\\/]/);
  if (segments.some((segment) => segment === "..")) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `MOGRT archive contains forbidden path traversal entry: "${name}"`,
    );
  }
}

function readPngIhdrDimensions(
  pngBytes: Buffer,
  maxDimension: number,
  label: string,
): { width: number; height: number } {
  if (!Buffer.isBuffer(pngBytes) || pngBytes.length < 33) {
    throw new PulseError("ERR_HOST_EXECUTION", `${label} buffer is too small to be a valid PNG`);
  }
  if (!pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PulseError("ERR_HOST_EXECUTION", `${label} has an invalid PNG signature`);
  }
  const ihdrLen = pngBytes.readUInt32BE(8);
  const ihdrType = pngBytes.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR" || ihdrLen !== 13) {
    throw new PulseError("ERR_HOST_EXECUTION", `${label} must begin with a 13-byte IHDR chunk`);
  }
  const storedCrc = pngBytes.readUInt32BE(29);
  const computedCrc = crc32(pngBytes.subarray(12, 29));
  if (storedCrc !== computedCrc) {
    throw new PulseError("ERR_HOST_EXECUTION", `${label} IHDR chunk has a corrupt CRC32`);
  }
  const width = pngBytes.readUInt32BE(16);
  const height = pngBytes.readUInt32BE(20);
  if (
    width === 0 ||
    height === 0 ||
    width > maxDimension ||
    height > maxDimension ||
    width * height > MAX_POSTER_PIXELS
  ) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `${label} dimensions (${width}x${height}) are invalid or exceed safety limits`,
      { width, height },
    );
  }
  return { width, height };
}

function locateThumbnailEntry(entries: ParsedCentralDirEntry[]): {
  entry: ParsedCentralDirEntry | null;
  warning?: string;
} {
  const exactMatches = entries.filter((entry) => entry.name.toLowerCase() === "thumb.png");
  if (exactMatches.length === 1) {
    return { entry: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return {
      entry: null,
      warning:
        "Multiple thumb.png entries found in .mogrt archive; poster thumbnail left unchanged",
    };
  }

  const fallbackMatches = entries.filter(
    (entry) =>
      !entry.name.includes("/") && !entry.name.includes("\\") && /^thumb.*\.png$/i.test(entry.name),
  );
  if (fallbackMatches.length === 1) {
    return { entry: fallbackMatches[0]! };
  }
  if (fallbackMatches.length > 1) {
    return {
      entry: null,
      warning:
        "Multiple root-level thumb*.png entries found in .mogrt archive; poster thumbnail left unchanged",
    };
  }
  return { entry: null, warning: MISSING_THUMB_WARNING };
}

function extractEntryBytes(zipBuf: Buffer, entry: ParsedCentralDirEntry): Buffer {
  if ((entry.generalPurposeBitFlag & BIT_FLAG_ENCRYPTED) !== 0) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `MOGRT entry "${entry.name}" is encrypted and cannot be patched`,
    );
  }
  if (entry.uncompressedSize > MAX_THUMB_INFLATE_BYTES) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `MOGRT entry "${entry.name}" exceeds thumbnail decompression limit (16 MiB)`,
    );
  }
  const compressed = zipBuf.subarray(entry.localDataStart, entry.localDataEnd);
  let output: Buffer;
  if (entry.compressionMethod === 0) {
    if (compressed.length !== entry.uncompressedSize) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `STORED MOGRT entry "${entry.name}" size mismatch`,
      );
    }
    output = compressed;
  } else if (entry.compressionMethod === 8) {
    try {
      output = inflateRawSync(compressed, { maxOutputLength: MAX_THUMB_INFLATE_BYTES });
    } catch (err) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Failed to decompress MOGRT entry "${entry.name}"`,
        undefined,
        { cause: err },
      );
    }
    if (output.length !== entry.uncompressedSize) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Decompressed MOGRT entry "${entry.name}" size does not match Central Directory`,
      );
    }
  } else {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `Unsupported compression method ${entry.compressionMethod} for MOGRT entry "${entry.name}"`,
    );
  }

  if (crc32(output) !== entry.crc) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `CRC32 mismatch while reading MOGRT entry "${entry.name}"`,
    );
  }
  return output;
}

function unpatchedResult(
  mogrtZipBuffer: Buffer,
  warning: string,
): { buffer: Buffer; result: PatchMogrtPosterResult } {
  return {
    buffer: mogrtZipBuffer,
    result: {
      patched: false,
      width: 0,
      height: 0,
      warning,
    },
  };
}

/**
 * Pure-Node `.mogrt` ZIP poster patcher. Replaces `thumb.png` (or a single
 * root-level `thumb*.png` fallback) with `posterPngBuffer` resampled to the
 * original thumbnail dimensions while copying all sibling entries verbatim and
 * rewriting Central Directory local-header offsets.
 */
export function patchMogrtPosterBuffer(
  mogrtZipBuffer: Buffer,
  posterPngBuffer: Buffer,
): { buffer: Buffer; result: PatchMogrtPosterResult } {
  if (!Buffer.isBuffer(mogrtZipBuffer) || mogrtZipBuffer.length === 0) {
    throw new PulseError("ERR_HOST_EXECUTION", "MOGRT archive buffer is empty");
  }
  if (mogrtZipBuffer.length > MAX_ZIP_BYTES) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "MOGRT archive exceeds maximum allowed size (64 MiB)",
    );
  }

  const eocdOffset = findEocdOffset(mogrtZipBuffer);
  if (eocdOffset < 0) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Invalid MOGRT archive: End of Central Directory not found",
    );
  }

  const diskNumber = mogrtZipBuffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = mogrtZipBuffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = mogrtZipBuffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = mogrtZipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = mogrtZipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = mogrtZipBuffer.readUInt32LE(eocdOffset + 16);
  const eocdCommentLen = mogrtZipBuffer.readUInt16LE(eocdOffset + 20);
  const eocdComment = mogrtZipBuffer.subarray(
    eocdOffset + EOCD_FIXED_SIZE,
    eocdOffset + EOCD_FIXED_SIZE + eocdCommentLen,
  );

  const hasZip64Locator =
    eocdOffset >= ZIP64_LOCATOR_SIZE &&
    mogrtZipBuffer.readUInt32LE(eocdOffset - ZIP64_LOCATOR_SIZE) === ZIP64_EOCD_LOCATOR_SIGNATURE;
  const hasZip64EocdSentinel =
    totalEntries === 0xffff ||
    entriesOnDisk === 0xffff ||
    cdSize === MAX_UINT32 ||
    cdOffset === MAX_UINT32;
  if (hasZip64Locator || hasZip64EocdSentinel) {
    return unpatchedResult(mogrtZipBuffer, ZIP64_WARNING);
  }

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Multi-disk MOGRT ZIP archives are not supported for poster patching",
    );
  }
  if (totalEntries > MAX_ENTRY_COUNT) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `MOGRT archive entry count (${totalEntries}) exceeds safety limit (${MAX_ENTRY_COUNT})`,
    );
  }
  if (cdOffset > eocdOffset || cdSize > eocdOffset - cdOffset) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Invalid MOGRT archive: Central Directory bounds exceed archive size",
    );
  }

  const cdEnd = cdOffset + cdSize;
  let cdPos = cdOffset;
  const entries: ParsedCentralDirEntry[] = [];

  for (let i = 0; i < totalEntries; i += 1) {
    if (cdPos + CENTRAL_DIR_FIXED_SIZE > cdEnd) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Invalid MOGRT archive: truncated Central Directory header",
      );
    }
    if (mogrtZipBuffer.readUInt32LE(cdPos) !== CENTRAL_DIR_SIGNATURE) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Invalid MOGRT archive: bad Central Directory signature",
      );
    }

    const generalPurposeBitFlag = mogrtZipBuffer.readUInt16LE(cdPos + 8);
    const compressionMethod = mogrtZipBuffer.readUInt16LE(cdPos + 10);
    const crc = mogrtZipBuffer.readUInt32LE(cdPos + 16);
    const compressedSize = mogrtZipBuffer.readUInt32LE(cdPos + 20);
    const uncompressedSize = mogrtZipBuffer.readUInt32LE(cdPos + 24);
    const fileNameLen = mogrtZipBuffer.readUInt16LE(cdPos + 28);
    const extraLen = mogrtZipBuffer.readUInt16LE(cdPos + 30);
    const commentLen = mogrtZipBuffer.readUInt16LE(cdPos + 32);
    const diskNumberStart = mogrtZipBuffer.readUInt16LE(cdPos + 34);
    const localHeaderOffset = mogrtZipBuffer.readUInt32LE(cdPos + 42);

    if (
      compressedSize === MAX_UINT32 ||
      uncompressedSize === MAX_UINT32 ||
      localHeaderOffset === MAX_UINT32 ||
      diskNumberStart === 0xffff
    ) {
      return unpatchedResult(mogrtZipBuffer, ZIP64_WARNING);
    }

    const cdHeaderEnd = cdPos + CENTRAL_DIR_FIXED_SIZE + fileNameLen + extraLen + commentLen;
    if (cdHeaderEnd > cdEnd) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Invalid MOGRT archive: truncated Central Directory entry metadata",
      );
    }
    if (compressedSize > MAX_ENTRY_BYTES || uncompressedSize > MAX_ENTRY_BYTES) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "MOGRT archive entry exceeds maximum allowed size (64 MiB)",
      );
    }

    const nameStart = cdPos + CENTRAL_DIR_FIXED_SIZE;
    const rawNameBytes = mogrtZipBuffer.subarray(nameStart, nameStart + fileNameLen);
    const name = rawNameBytes.toString("utf8");
    validateZipEntryName(rawNameBytes, name);

    const commentStart = nameStart + fileNameLen + extraLen;
    const commentBytes = mogrtZipBuffer.subarray(commentStart, cdHeaderEnd);

    if (localHeaderOffset + LOCAL_HEADER_FIXED_SIZE > cdOffset) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Invalid MOGRT archive: local header out of bounds for "${name}"`,
      );
    }
    if (mogrtZipBuffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Invalid MOGRT archive: bad local file header signature for "${name}"`,
      );
    }

    const localFlags = mogrtZipBuffer.readUInt16LE(localHeaderOffset + 6);
    const localNameLen = mogrtZipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = mogrtZipBuffer.readUInt16LE(localHeaderOffset + 28);
    const localDataStart =
      localHeaderOffset + LOCAL_HEADER_FIXED_SIZE + localNameLen + localExtraLen;
    if (localDataStart > cdOffset || compressedSize > cdOffset - localDataStart) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Invalid MOGRT archive: local payload out of bounds for "${name}"`,
      );
    }
    const localDataEnd = localDataStart + compressedSize;

    entries.push({
      cdIndex: i,
      name,
      rawNameBytes,
      rawCdHeader: mogrtZipBuffer.subarray(cdPos, cdHeaderEnd),
      commentBytes,
      generalPurposeBitFlag,
      compressionMethod,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      localDataStart,
      localDataEnd,
      localFlags,
      rawSpanEnd: localDataEnd,
    });
    cdPos = cdHeaderEnd;
  }

  if (cdPos !== cdEnd) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Invalid MOGRT archive: Central Directory length mismatch",
    );
  }

  // Sort by physical offset to resolve data descriptors and prevent overlapping-entry bombs
  const physicalEntries = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  for (let i = 0; i < physicalEntries.length; i += 1) {
    const entry = physicalEntries[i]!;
    const nextBoundary =
      i + 1 < physicalEntries.length ? physicalEntries[i + 1]!.localHeaderOffset : cdOffset;
    if (entry.localDataEnd > nextBoundary) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Invalid MOGRT archive: overlapping local entry detected at "${entry.name}"`,
      );
    }

    const usesDataDescriptor =
      (entry.generalPurposeBitFlag & BIT_FLAG_DATA_DESCRIPTOR) !== 0 ||
      (entry.localFlags & BIT_FLAG_DATA_DESCRIPTOR) !== 0;
    if (usesDataDescriptor) {
      const ddStart = entry.localDataEnd;
      if (
        ddStart + DATA_DESCRIPTOR_SIGNED_SIZE <= nextBoundary &&
        mogrtZipBuffer.readUInt32LE(ddStart) === DATA_DESCRIPTOR_SIGNATURE &&
        mogrtZipBuffer.readUInt32LE(ddStart + 4) === entry.crc &&
        mogrtZipBuffer.readUInt32LE(ddStart + 8) === entry.compressedSize &&
        mogrtZipBuffer.readUInt32LE(ddStart + 12) === entry.uncompressedSize
      ) {
        entry.rawSpanEnd = ddStart + DATA_DESCRIPTOR_SIGNED_SIZE;
      } else if (
        ddStart + DATA_DESCRIPTOR_UNSIGNED_SIZE <= nextBoundary &&
        mogrtZipBuffer.readUInt32LE(ddStart) === entry.crc &&
        mogrtZipBuffer.readUInt32LE(ddStart + 4) === entry.compressedSize &&
        mogrtZipBuffer.readUInt32LE(ddStart + 8) === entry.uncompressedSize
      ) {
        entry.rawSpanEnd = ddStart + DATA_DESCRIPTOR_UNSIGNED_SIZE;
      } else {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Invalid MOGRT archive: missing or mismatched data descriptor for "${entry.name}"`,
        );
      }
    }
  }

  const located = locateThumbnailEntry(entries);
  if (!located.entry) {
    return unpatchedResult(mogrtZipBuffer, located.warning ?? MISSING_THUMB_WARNING);
  }
  const target = located.entry;

  const existingThumbBytes = extractEntryBytes(mogrtZipBuffer, target);
  const { width: targetWidth, height: targetHeight } = readPngIhdrDimensions(
    existingThumbBytes,
    MAX_THUMB_DIMENSION,
    `MOGRT ${target.name}`,
  );

  if (!Buffer.isBuffer(posterPngBuffer) || posterPngBuffer.length > MAX_ZIP_BYTES) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Poster PNG buffer is invalid or exceeds safety limits (64 MiB)",
    );
  }
  readPngIhdrDimensions(posterPngBuffer, MAX_POSTER_DIMENSION, "Poster PNG");
  const decodedPoster = decodePngToRgba(posterPngBuffer);
  const resampledPixels = resampleRgba(decodedPoster, targetWidth, targetHeight);
  const newThumbPng = encodeRgbaPng(targetWidth, targetHeight, resampledPixels);
  const newThumbCrc = crc32(newThumbPng);

  const deflatedThumb = deflateRawSync(newThumbPng);
  const newMethod = deflatedThumb.length < newThumbPng.length ? 8 : 0;
  const newPayload = newMethod === 8 ? deflatedThumb : newThumbPng;
  const newFlags = target.generalPurposeBitFlag & BIT_FLAG_UTF8;
  const newVersionNeeded = newMethod === 8 ? 20 : 10;

  const localParts: Buffer[] = [];
  const newLocalOffsets = new Map<number, number>();
  let writeCursor = 0;

  for (const entry of physicalEntries) {
    newLocalOffsets.set(entry.cdIndex, writeCursor);
    if (entry.cdIndex === target.cdIndex) {
      const lfh = Buffer.alloc(LOCAL_HEADER_FIXED_SIZE);
      lfh.writeUInt32LE(LOCAL_FILE_HEADER_SIGNATURE, 0);
      lfh.writeUInt16LE(newVersionNeeded, 4);
      lfh.writeUInt16LE(newFlags, 6);
      lfh.writeUInt16LE(newMethod, 8);
      lfh.writeUInt16LE(target.rawCdHeader.readUInt16LE(12), 10);
      lfh.writeUInt16LE(target.rawCdHeader.readUInt16LE(14), 12);
      lfh.writeUInt32LE(newThumbCrc, 14);
      lfh.writeUInt32LE(newPayload.length, 18);
      lfh.writeUInt32LE(newThumbPng.length, 22);
      lfh.writeUInt16LE(target.rawNameBytes.length, 26);
      lfh.writeUInt16LE(0, 28);
      localParts.push(lfh, target.rawNameBytes, newPayload);
      writeCursor += lfh.length + target.rawNameBytes.length + newPayload.length;
    } else {
      const rawSpan = mogrtZipBuffer.subarray(entry.localHeaderOffset, entry.rawSpanEnd);
      localParts.push(rawSpan);
      writeCursor += rawSpan.length;
    }
  }

  const newCdOffset = writeCursor;
  const cdParts: Buffer[] = [];
  let newCdSize = 0;

  for (const entry of entries) {
    const newLocalOffset = newLocalOffsets.get(entry.cdIndex)!;
    if (entry.cdIndex === target.cdIndex) {
      const cdh = Buffer.from(target.rawCdHeader.subarray(0, CENTRAL_DIR_FIXED_SIZE));
      cdh.writeUInt16LE(newVersionNeeded, 6);
      cdh.writeUInt16LE(newFlags, 8);
      cdh.writeUInt16LE(newMethod, 10);
      cdh.writeUInt32LE(newThumbCrc, 16);
      cdh.writeUInt32LE(newPayload.length, 20);
      cdh.writeUInt32LE(newThumbPng.length, 24);
      cdh.writeUInt16LE(target.rawNameBytes.length, 28);
      cdh.writeUInt16LE(0, 30);
      cdh.writeUInt16LE(target.commentBytes.length, 32);
      cdh.writeUInt16LE(0, 34);
      cdh.writeUInt32LE(newLocalOffset, 42);
      cdParts.push(cdh, target.rawNameBytes, target.commentBytes);
      newCdSize += cdh.length + target.rawNameBytes.length + target.commentBytes.length;
    } else {
      const cdh = Buffer.from(entry.rawCdHeader);
      cdh.writeUInt32LE(newLocalOffset, 42);
      cdParts.push(cdh);
      newCdSize += cdh.length;
    }
  }

  const totalOutSize = newCdOffset + newCdSize + EOCD_FIXED_SIZE + eocdComment.length;
  if (newCdOffset >= MAX_UINT32 || newCdSize >= MAX_UINT32 || totalOutSize > MAX_UINT32) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Patched MOGRT archive exceeds 32-bit ZIP size limits",
    );
  }

  const eocd = Buffer.alloc(EOCD_FIXED_SIZE);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(newCdSize, 12);
  eocd.writeUInt32LE(newCdOffset, 16);
  eocd.writeUInt16LE(eocdComment.length, 20);

  return {
    buffer: Buffer.concat([...localParts, ...cdParts, eocd, eocdComment]),
    result: {
      patched: true,
      width: targetWidth,
      height: targetHeight,
      entryName: target.name,
    },
  };
}

/**
 * Atomically patches `thumb.png` inside an on-disk `.mogrt` archive using a
 * same-directory temporary file and rename so any failure leaves the original
 * `.mogrt` untouched.
 */
export async function patchMogrtPosterPng(
  mogrtPath: string,
  posterPngBuffer: Buffer,
): Promise<PatchMogrtPosterResult> {
  if (typeof mogrtPath !== "string" || mogrtPath.length === 0 || mogrtPath.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "mogrtPath must be a non-empty valid path");
  }

  const stat = await fs.lstat(mogrtPath);
  if (stat.isSymbolicLink()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to patch symbolic link MOGRT path: ${mogrtPath}`,
    );
  }
  if (!stat.isFile()) {
    throw new PulseError("ERR_INVALID_PARAMS", `MOGRT path is not a regular file: ${mogrtPath}`);
  }
  if (stat.size > MAX_ZIP_BYTES) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "MOGRT archive exceeds maximum allowed size (64 MiB)",
    );
  }

  const existingBuf = await fs.readFile(mogrtPath);
  if (existingBuf.length > MAX_ZIP_BYTES) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "MOGRT archive exceeds maximum allowed size (64 MiB)",
    );
  }

  const { buffer: patchedBuf, result } = patchMogrtPosterBuffer(existingBuf, posterPngBuffer);
  if (!result.patched) {
    return result;
  }

  const tmpPath = `${mogrtPath}.pulse-poster-${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  let renamed = false;
  try {
    const handle = await fs.open(tmpPath, "wx", stat.mode & 0o777);
    try {
      await handle.writeFile(patchedBuf);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, mogrtPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.unlink(tmpPath).catch(() => undefined);
    }
  }

  return result;
}
