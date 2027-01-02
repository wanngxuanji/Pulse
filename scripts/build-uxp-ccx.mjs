#!/usr/bin/env node
/**
 * Deterministic Zero-UDT Adobe UXP `.ccx` (ZIP) Packer & Verifier.
 *
 * Pure Node.js ESM (`>= 20`) with zero external dependencies. Produces bit-for-bit
 * reproducible `.ccx` archives (lexicographical UTF-8 ordering, fixed 1980-01-01
 * 00:00:00 DOS timestamps, normalized 0o644/0o755 UNIX modes, strict symlink
 * rejection, and post-write CRC-32 + decompression self-verification).
 *
 * Also exports reusable `computeCrc32`, `createDeterministicZip`, and
 * `verifyZipArchive` helpers for `.zip` and `.mcpb` release archives.
 *
 * Usage:
 *   node scripts/build-uxp-ccx.mjs --source <uxp-bundle-dir> --out <output.ccx> [--json]
 *
 * Exit codes:
 *   0 - .ccx built and self-verified
 *   1 - validation or build error
 *   2 - invalid CLI arguments
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const FIXED_DOS_TIME = 0x0000;
export const FIXED_DOS_DATE = 0x0021;
export const REQUIRED_UXP_FILES = Object.freeze([
  "manifest.json",
  "index.html",
  "panel.css",
  "panel.js",
]);

const ZIP_LFH_SIGNATURE = 0x04034b50;
const ZIP_CDH_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_MADE_BY_UNIX = (3 << 8) | 20;
const ZIP_VERSION_NEEDED = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_MAX_UINT16 = 0xffff;
const ZIP_MAX_UINT32 = 0xffffffff;

const USAGE_TEXT = [
  "Usage: node scripts/build-uxp-ccx.mjs --source <uxp-bundle-dir> --out <output.ccx> [--json]",
  "",
  "Options:",
  "  --source <dir>   Built UXP bundle directory containing manifest.json, index.html, panel.css, panel.js",
  "  --out <path>     Destination .ccx archive path",
  "  --json           Emit machine-readable JSON output",
  "  -h, --help       Show this help message",
].join("\n");

class CliUsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

// ---------------------------------------------------------------------------
// IEEE 802.3 CRC-32 (unsigned 32-bit, zero external dependencies)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

/**
 * Computes standard IEEE 802.3 CRC-32 (unsigned 32-bit integer).
 *
 * @param {Uint8Array} buffer
 * @returns {number}
 */
export function computeCrc32(buffer) {
  if (!(buffer instanceof Uint8Array)) {
    throw new TypeError("computeCrc32 expects a Uint8Array or Buffer");
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Validates a POSIX archive entry path (non-empty, relative, no traversal, no `\\`, no NUL).
 *
 * @param {unknown} rawName
 * @returns {string}
 */
function validateArchiveEntryName(rawName) {
  if (typeof rawName !== "string" || rawName.length === 0) {
    throw new Error("Invalid archive entry name: name must be a non-empty string");
  }
  if (rawName.includes("\0")) {
    throw new Error(`Unsafe archive entry name contains NUL byte: '${rawName}'`);
  }
  if (rawName.includes("\\")) {
    throw new Error(`Unsafe archive entry name contains backslash: '${rawName}'`);
  }
  if (rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Unsafe archive entry name must be relative: '${rawName}'`);
  }

  const segments = rawName.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new Error(`Unsafe archive entry name contains invalid segment: '${rawName}'`);
    }
  }

  const nameByteLength = Buffer.byteLength(rawName, "utf8");
  if (nameByteLength > ZIP_MAX_UINT16) {
    throw new Error(`Archive entry name exceeds ZIP 65535-byte limit: '${rawName}'`);
  }

  return rawName;
}

/**
 * Normalizes POSIX file permissions to either `0o755` (executable) or `0o644`.
 *
 * @param {number | undefined} mode
 * @returns {number}
 */
function normalizeEntryMode(mode) {
  if (mode === undefined) {
    return 0o644;
  }
  if (typeof mode !== "number" || !Number.isFinite(mode)) {
    throw new TypeError(`Invalid archive entry mode: ${String(mode)}`);
  }
  return (mode & 0o111) !== 0 ? 0o755 : 0o644;
}

/**
 * Creates a deterministic, bit-for-bit reproducible ZIP archive in memory.
 *
 * @param {Array<{ name: string; data: Buffer | Uint8Array; mode?: number }>} entries
 * @returns {Buffer}
 */
export function createDeterministicZip(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError("createDeterministicZip expects an array of entries");
  }
  if (entries.length > ZIP_MAX_UINT16) {
    throw new Error(`Archive entry count ${entries.length} exceeds ZIP 16-bit limit`);
  }

  const seenNames = new Set();
  const normalizedEntries = entries.map((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      throw new TypeError(`Invalid archive entry at index ${index}`);
    }
    const name = validateArchiveEntryName(entry.name);
    if (seenNames.has(name)) {
      throw new Error(`Duplicate archive entry name: '${name}'`);
    }
    seenNames.add(name);

    if (!(entry.data instanceof Uint8Array)) {
      throw new TypeError(`Archive entry '${name}' data must be a Buffer or Uint8Array`);
    }
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    if (data.length > ZIP_MAX_UINT32) {
      throw new Error(`Archive entry '${name}' exceeds ZIP 32-bit size limit`);
    }

    const mode = normalizeEntryMode(entry.mode);
    return { name, data, mode };
  });

  normalizedEntries.sort((a, b) => compareCodeUnits(a.name, b.name));

  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let localOffset = 0;

  for (const entry of normalizedEntries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const crc32 = computeCrc32(entry.data);
    const uncompressedSize = entry.data.length;

    let compressionMethod = ZIP_METHOD_STORE;
    let payload = entry.data;
    if (uncompressedSize > 0) {
      const deflated = deflateRawSync(entry.data, { level: 9 });
      if (deflated.length < uncompressedSize) {
        compressionMethod = ZIP_METHOD_DEFLATE;
        payload = deflated;
      }
    }
    const compressedSize = payload.length;

    if (localOffset > ZIP_MAX_UINT32) {
      throw new Error("ZIP archive offset exceeds 32-bit limit");
    }

    // Local File Header (30 bytes + filename + payload)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(ZIP_LFH_SIGNATURE, 0);
    lfh.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
    lfh.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    lfh.writeUInt16LE(compressionMethod, 8);
    lfh.writeUInt16LE(FIXED_DOS_TIME, 10);
    lfh.writeUInt16LE(FIXED_DOS_DATE, 12);
    lfh.writeUInt32LE(crc32, 14);
    lfh.writeUInt32LE(compressedSize, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBytes, payload);

    // Central Directory Header (46 bytes + filename)
    const externalFileAttributes = ((0o100000 | entry.mode) << 16) >>> 0;
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(ZIP_CDH_SIGNATURE, 0);
    cdh.writeUInt16LE(ZIP_VERSION_MADE_BY_UNIX, 4);
    cdh.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
    cdh.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    cdh.writeUInt16LE(compressionMethod, 10);
    cdh.writeUInt16LE(FIXED_DOS_TIME, 12);
    cdh.writeUInt16LE(FIXED_DOS_DATE, 14);
    cdh.writeUInt32LE(crc32, 16);
    cdh.writeUInt32LE(compressedSize, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBytes.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(externalFileAttributes, 38);
    cdh.writeUInt32LE(localOffset, 42);

    centralParts.push(cdh, nameBytes);
    localOffset += lfh.length + nameBytes.length + payload.length;
  }

  const cdOffset = localOffset;
  let cdSize = 0;
  for (const part of centralParts) {
    cdSize += part.length;
  }
  if (cdOffset > ZIP_MAX_UINT32 || cdSize > ZIP_MAX_UINT32) {
    throw new Error("ZIP central directory exceeds 32-bit limit");
  }

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalizedEntries.length, 8);
  eocd.writeUInt16LE(normalizedEntries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Verifies ZIP structure (EOCD, Central Directory, Local File Headers),
 * decompresses every entry, and checks exact byte length and CRC-32 match.
 *
 * @param {Buffer | Uint8Array} zipBuffer
 * @returns {{
 *   entryCount: number;
 *   entries: Array<{
 *     name: string;
 *     uncompressedSize: number;
 *     crc32: number;
 *     mode: number;
 *     compressionMethod: number;
 *   }>;
 * }}
 */
export function verifyZipArchive(zipBuffer) {
  if (!(zipBuffer instanceof Uint8Array)) {
    throw new TypeError("verifyZipArchive expects a Buffer or Uint8Array");
  }
  const buf = Buffer.isBuffer(zipBuffer)
    ? zipBuffer
    : Buffer.from(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength);

  if (buf.length < 22) {
    throw new Error(`Invalid ZIP archive: truncated buffer (${buf.length} bytes)`);
  }

  const minEocdOffset = Math.max(0, buf.length - 22 - ZIP_MAX_UINT16);
  let eocdOffset = -1;
  for (let offset = buf.length - 22; offset >= minEocdOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End of Central Directory (EOCD) record not found");
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("Invalid ZIP archive: multi-disk archives are not supported");
  }
  if (cdOffset > eocdOffset || cdOffset + cdSize !== eocdOffset) {
    throw new Error(
      `Invalid ZIP archive: central directory bounds (${cdOffset}+${cdSize}) do not match EOCD offset (${eocdOffset})`,
    );
  }

  /** @type {Array<{ name: string; uncompressedSize: number; crc32: number; mode: number; compressionMethod: number }>} */
  const verifiedEntries = [];
  const seenNames = new Set();
  let cdCursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cdCursor + 46 > cdOffset + cdSize) {
      throw new Error(`Invalid ZIP archive: truncated Central Directory header at entry ${i}`);
    }
    if (buf.readUInt32LE(cdCursor) !== ZIP_CDH_SIGNATURE) {
      throw new Error(`Invalid ZIP archive: bad Central Directory signature at entry ${i}`);
    }

    const cdFlags = buf.readUInt16LE(cdCursor + 8);
    const cdMethod = buf.readUInt16LE(cdCursor + 10);
    const cdDosTime = buf.readUInt16LE(cdCursor + 12);
    const cdDosDate = buf.readUInt16LE(cdCursor + 14);
    const cdCrc32 = buf.readUInt32LE(cdCursor + 16);
    const cdCompressedSize = buf.readUInt32LE(cdCursor + 20);
    const cdUncompressedSize = buf.readUInt32LE(cdCursor + 24);
    const cdNameLen = buf.readUInt16LE(cdCursor + 28);
    const cdExtraLen = buf.readUInt16LE(cdCursor + 30);
    const cdCommentLen = buf.readUInt16LE(cdCursor + 32);
    const externalFileAttributes = buf.readUInt32LE(cdCursor + 38);
    const lfhOffset = buf.readUInt32LE(cdCursor + 42);

    const cdNameStart = cdCursor + 46;
    const cdNextCursor = cdNameStart + cdNameLen + cdExtraLen + cdCommentLen;
    if (cdNextCursor > cdOffset + cdSize) {
      throw new Error(`Invalid ZIP archive: Central Directory entry ${i} exceeds directory bounds`);
    }

    const rawName = buf.subarray(cdNameStart, cdNameStart + cdNameLen).toString("utf8");
    const name = validateArchiveEntryName(rawName);
    if (seenNames.has(name)) {
      throw new Error(`Invalid ZIP archive: duplicate entry '${name}'`);
    }
    seenNames.add(name);

    if ((cdFlags & 0x0001) !== 0) {
      throw new Error(`Invalid ZIP archive: encrypted entry '${name}' is not supported`);
    }
    if ((cdFlags & 0x0008) !== 0) {
      throw new Error(`Invalid ZIP archive: data descriptor flag on '${name}' is not supported`);
    }

    // Verify Local File Header consistency
    if (lfhOffset + 30 > cdOffset) {
      throw new Error(`Invalid ZIP archive: Local File Header for '${name}' is out of bounds`);
    }
    if (buf.readUInt32LE(lfhOffset) !== ZIP_LFH_SIGNATURE) {
      throw new Error(`Invalid ZIP archive: bad Local File Header signature for '${name}'`);
    }

    const lfhFlags = buf.readUInt16LE(lfhOffset + 6);
    const lfhMethod = buf.readUInt16LE(lfhOffset + 8);
    const lfhDosTime = buf.readUInt16LE(lfhOffset + 10);
    const lfhDosDate = buf.readUInt16LE(lfhOffset + 12);
    const lfhCrc32 = buf.readUInt32LE(lfhOffset + 14);
    const lfhCompressedSize = buf.readUInt32LE(lfhOffset + 18);
    const lfhUncompressedSize = buf.readUInt32LE(lfhOffset + 22);
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);

    const lfhNameStart = lfhOffset + 30;
    const dataStart = lfhNameStart + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + cdCompressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error(`Invalid ZIP archive: payload bounds for '${name}' exceed data section`);
    }

    const lfhName = buf.subarray(lfhNameStart, lfhNameStart + lfhNameLen).toString("utf8");
    if (lfhName !== name) {
      throw new Error(`Invalid ZIP archive: LFH/CD filename mismatch ('${lfhName}' !== '${name}')`);
    }
    if (
      lfhFlags !== cdFlags ||
      lfhMethod !== cdMethod ||
      lfhDosTime !== cdDosTime ||
      lfhDosDate !== cdDosDate ||
      lfhCrc32 !== cdCrc32 ||
      lfhCompressedSize !== cdCompressedSize ||
      lfhUncompressedSize !== cdUncompressedSize
    ) {
      throw new Error(`Invalid ZIP archive: LFH/CD header mismatch for '${name}'`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let uncompressed;
    if (cdMethod === ZIP_METHOD_STORE) {
      if (cdCompressedSize !== cdUncompressedSize) {
        throw new Error(
          `Invalid ZIP archive: stored entry '${name}' size mismatch (${cdCompressedSize} !== ${cdUncompressedSize})`,
        );
      }
      uncompressed = compressedSlice;
    } else if (cdMethod === ZIP_METHOD_DEFLATE) {
      try {
        uncompressed = inflateRawSync(compressedSlice);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Invalid ZIP archive: deflate decompression failed for '${name}': ${message}`,
        );
      }
    } else {
      throw new Error(
        `Invalid ZIP archive: unsupported compression method ${cdMethod} for '${name}'`,
      );
    }

    if (uncompressed.length !== cdUncompressedSize) {
      throw new Error(
        `Invalid ZIP archive: uncompressed size mismatch for '${name}' (expected ${cdUncompressedSize}, got ${uncompressed.length})`,
      );
    }

    const actualCrc32 = computeCrc32(uncompressed);
    if (actualCrc32 !== cdCrc32) {
      throw new Error(
        `Invalid ZIP archive: CRC-32 mismatch for '${name}' (expected 0x${cdCrc32.toString(16).padStart(8, "0")}, got 0x${actualCrc32.toString(16).padStart(8, "0")})`,
      );
    }

    const mode = (externalFileAttributes >>> 16) & 0o777;
    verifiedEntries.push({
      name,
      uncompressedSize: cdUncompressedSize,
      crc32: cdCrc32,
      mode,
      compressionMethod: cdMethod,
    });

    cdCursor = cdNextCursor;
  }

  if (cdCursor !== cdOffset + cdSize) {
    throw new Error(
      `Invalid ZIP archive: trailing bytes in Central Directory (${cdOffset + cdSize - cdCursor} bytes)`,
    );
  }

  return {
    entryCount: verifiedEntries.length,
    entries: verifiedEntries,
  };
}

/**
 * @param {string} candidatePath
 * @param {string} rootDir
 * @returns {boolean}
 */
function isSameOrInsideDir(candidatePath, rootDir) {
  const normCandidate =
    process.platform === "win32"
      ? path.resolve(candidatePath).toLowerCase()
      : path.resolve(candidatePath);
  const normRoot =
    process.platform === "win32" ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  if (normCandidate === normRoot) {
    return true;
  }
  const rel = path.relative(normRoot, normCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * @param {unknown} err
 * @returns {string | undefined}
 */
function getErrorCode(err) {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = /** @type {{ code?: unknown }} */ (err).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Validates and parses a UXP `manifest.json` buffer.
 *
 * @param {Buffer} manifestBytes
 * @returns {{ id: string; version: string; name: string }}
 */
function parseAndValidateUxpManifest(manifestBytes) {
  let parsed;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid UXP manifest.json: not valid JSON (${message})`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid UXP manifest.json: root value must be a JSON object");
  }

  const record = /** @type {Record<string, unknown>} */ (parsed);
  if (record.manifestVersion !== 5) {
    throw new Error(
      `Invalid UXP manifest.json: manifestVersion must be 5 (found: ${String(record.manifestVersion)})`,
    );
  }

  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (id.length === 0) {
    throw new Error("Invalid UXP manifest.json: 'id' must be a non-empty string");
  }

  const version = typeof record.version === "string" ? record.version.trim() : "";
  if (version.length === 0) {
    throw new Error("Invalid UXP manifest.json: 'version' must be a non-empty string");
  }

  const name =
    typeof record.name === "string" && record.name.trim().length > 0 ? record.name.trim() : id;

  return { id, version, name };
}

/**
 * Recursively collects regular files from a UXP bundle directory, failing closed
 * on any symbolic link, junction, or special filesystem node.
 *
 * @param {string} rootDir
 * @returns {Promise<Array<{ name: string; data: Buffer; mode: number }>>}
 */
async function collectBundleEntries(rootDir) {
  /** @type {Array<{ name: string; data: Buffer; mode: number }>} */
  const collected = [];

  /**
   * @param {string} currentDir
   * @param {string} prefix
   */
  async function walk(currentDir, prefix) {
    const names = await fs.readdir(currentDir);
    names.sort(compareCodeUnits);

    for (const entryName of names) {
      if (entryName.includes("\0") || entryName.includes("/") || entryName.includes("\\")) {
        throw new Error(`Unsafe filesystem entry name in UXP bundle: '${entryName}'`);
      }

      const absPath = path.join(currentDir, entryName);
      const relPath = prefix.length > 0 ? `${prefix}/${entryName}` : entryName;
      const entryStat = await fs.lstat(absPath);

      if (entryStat.isSymbolicLink()) {
        throw new Error(`Symlink is not permitted in UXP .ccx bundles: '${relPath}'`);
      }
      if (entryStat.isDirectory()) {
        await walk(absPath, relPath);
      } else if (entryStat.isFile()) {
        const data = await fs.readFile(absPath);
        const isExecutable =
          (process.platform !== "win32" && (entryStat.mode & 0o111) !== 0) ||
          /\.(?:sh|command)$/i.test(relPath);
        collected.push({
          name: validateArchiveEntryName(relPath),
          data,
          mode: isExecutable ? 0o755 : 0o644,
        });
      } else {
        throw new Error(`Unsupported special filesystem entry in UXP .ccx bundle: '${relPath}'`);
      }
    }
  }

  await walk(rootDir, "");
  return collected;
}

/**
 * Builds a deterministic Adobe UXP `.ccx` package from a built UXP bundle directory
 * and performs a post-write CRC-32 + decompression self-check.
 *
 * @param {{ sourceDir: string; outputCcxPath: string }} options
 * @returns {Promise<{
 *   outputCcxPath: string;
 *   sha256: string;
 *   byteLength: number;
 *   entryCount: number;
 *   entries: string[];
 *   manifest: { id: string; version: string; name: string };
 * }>}
 */
export async function buildUxpCcx(options) {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("buildUxpCcx expects an options object");
  }

  const { sourceDir, outputCcxPath } = options;
  if (typeof sourceDir !== "string" || sourceDir.trim().length === 0 || sourceDir.includes("\0")) {
    throw new Error("Invalid sourceDir: must be a non-empty path without NUL bytes");
  }
  if (
    typeof outputCcxPath !== "string" ||
    outputCcxPath.trim().length === 0 ||
    outputCcxPath.includes("\0")
  ) {
    throw new Error("Invalid outputCcxPath: must be a non-empty path without NUL bytes");
  }
  if (!/\.ccx$/i.test(outputCcxPath.trim())) {
    throw new Error(`Invalid outputCcxPath '${outputCcxPath}': must end with '.ccx'`);
  }

  const resolvedSourceDir = path.resolve(sourceDir.trim());
  const resolvedOutputPath = path.resolve(outputCcxPath.trim());

  const sourceStat = await fs.lstat(resolvedSourceDir);
  if (sourceStat.isSymbolicLink()) {
    throw new Error(`Symlink sourceDir is not permitted: '${resolvedSourceDir}'`);
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(`sourceDir is not a directory: '${resolvedSourceDir}'`);
  }

  if (isSameOrInsideDir(resolvedOutputPath, resolvedSourceDir)) {
    throw new Error(
      `outputCcxPath ('${resolvedOutputPath}') must not be inside sourceDir ('${resolvedSourceDir}')`,
    );
  }

  const realSourceDir = await fs.realpath(resolvedSourceDir);
  let ancestorDir = path.dirname(resolvedOutputPath);
  while (true) {
    try {
      const realAncestor = await fs.realpath(ancestorDir);
      if (isSameOrInsideDir(realAncestor, realSourceDir)) {
        throw new Error(
          `outputCcxPath ('${resolvedOutputPath}') resolves inside sourceDir ('${resolvedSourceDir}')`,
        );
      }
      break;
    } catch (err) {
      if (getErrorCode(err) !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(ancestorDir);
      if (parent === ancestorDir) {
        break;
      }
      ancestorDir = parent;
    }
  }

  try {
    const existingOutput = await fs.lstat(resolvedOutputPath);
    if (existingOutput.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink outputCcxPath: '${resolvedOutputPath}'`);
    }
    if (!existingOutput.isFile()) {
      throw new Error(`Refusing to overwrite non-file outputCcxPath: '${resolvedOutputPath}'`);
    }
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }

  const entries = await collectBundleEntries(resolvedSourceDir);
  const entryMap = new Map(entries.map((entry) => [entry.name, entry]));

  const missingRequired = REQUIRED_UXP_FILES.filter((file) => !entryMap.has(file));
  if (missingRequired.length > 0) {
    throw new Error(
      `UXP bundle at '${resolvedSourceDir}' is missing required files: ${missingRequired.join(", ")}`,
    );
  }

  const manifestEntry = entryMap.get("manifest.json");
  if (!manifestEntry) {
    throw new Error("UXP bundle is missing required file: manifest.json");
  }
  const manifest = parseAndValidateUxpManifest(manifestEntry.data);

  const zipBuffer = createDeterministicZip(entries);

  await fs.mkdir(path.dirname(resolvedOutputPath), { recursive: true });
  await fs.writeFile(resolvedOutputPath, zipBuffer);

  // Post-write read-back + full CRC-32 & decompression self-check
  const writtenBytes = await fs.readFile(resolvedOutputPath);
  if (!writtenBytes.equals(zipBuffer)) {
    throw new Error(
      `Post-write verification failed: written bytes differ for '${resolvedOutputPath}'`,
    );
  }
  const verified = verifyZipArchive(writtenBytes);
  const sha256 = createHash("sha256").update(writtenBytes).digest("hex");

  return {
    outputCcxPath: resolvedOutputPath,
    sha256,
    byteLength: writtenBytes.length,
    entryCount: verified.entryCount,
    entries: verified.entries.map((entry) => entry.name),
    manifest,
  };
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let sourceDir = "";
  let outputCcxPath = "";
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--source") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError("Missing value for --source");
      }
      sourceDir = value;
      i += 1;
    } else if (arg.startsWith("--source=")) {
      sourceDir = arg.slice("--source=".length);
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new CliUsageError("Missing value for --out");
      }
      outputCcxPath = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      outputCcxPath = arg.slice("--out=".length);
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option: ${arg}`);
    } else {
      throw new CliUsageError(`Unexpected positional argument: ${arg}`);
    }
  }

  if (!help) {
    if (sourceDir.trim().length === 0) {
      throw new CliUsageError("Missing required --source <uxp-bundle-dir> option");
    }
    if (outputCcxPath.trim().length === 0) {
      throw new CliUsageError("Missing required --out <output.ccx> option");
    }
  }

  return { sourceDir, outputCcxPath, json, help };
}

/**
 * CLI entrypoint.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const wantsJson = argv.includes("--json");

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n${USAGE_TEXT}\n`);
    }
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(`${USAGE_TEXT}\n`);
    return 0;
  }

  try {
    const result = await buildUxpCcx({
      sourceDir: parsed.sourceDir,
      outputCcxPath: parsed.outputCcxPath,
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Built deterministic UXP .ccx: ${result.outputCcxPath} (${result.byteLength} bytes, ${result.entryCount} entries, sha256=${result.sha256})\n`,
      );
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    return 1;
  }
}

function isDirectExecution() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) {
    return false;
  }
  const entryPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === selfPath.toLowerCase();
  }
  return entryPath === selfPath;
}

if (isDirectExecution()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
