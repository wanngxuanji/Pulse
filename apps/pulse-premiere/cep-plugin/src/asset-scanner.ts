import { randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  PremiereInstalledAssetSchema,
  type PremiereInstalledAsset,
  type PremiereMogrtControl,
} from "@pulse/protocol";
import { z } from "zod";

const EOCD_SIGNATURE = 0x06054b50;
const CDH_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;
const MAX_EOCD_COMMENT_BYTES = 65_535;
const MAX_ZIP_ENTRIES = 256;
const MAX_INFLATED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_MOGRT_BYTES = 64 * 1024 * 1024;
const MAX_PRFSET_BYTES = 16 * 1024 * 1024;
const MAX_DIR_DEPTH = 16;
const MAX_CONTROL_DEPTH = 8;
const MOGRT_EXT_RE = /\.mogrt$/i;
const LUT_EXT_RE = /\.(cube|look)$/i;
const CACHE_RENAME_RETRY_LIMIT = 5;

export const PremiereAssetIndexCacheEntrySchema = z
  .object({
    mtimeMs: z.number().finite(),
    size: z.number().int().nonnegative(),
    includeMogrtControls: z.boolean().optional(),
    assets: z.array(PremiereInstalledAssetSchema),
    warnings: z.array(z.string()),
  })
  .strict();
export type PremiereAssetIndexCacheEntry = z.infer<typeof PremiereAssetIndexCacheEntrySchema>;

export const PremiereAssetIndexCacheSchema = z
  .object({
    version: z.literal(1),
    entries: z.record(z.string(), PremiereAssetIndexCacheEntrySchema),
  })
  .strict();
export type PremiereAssetIndexCache = z.infer<typeof PremiereAssetIndexCacheSchema>;

export interface LocalAssetScanOptions {
  mogrtDirs?: string[];
  lutDirs?: string[];
  presetFiles?: string[];
  includeMogrt?: boolean;
  includeLuts?: boolean;
  includePresets?: boolean;
  includeMogrtControls?: boolean;
  maxMogrtBytes?: number;
  cacheFilePath?: string | null;
  onCacheMiss?: (filePath: string) => void;
}

export interface LocalAssetScanResult {
  assets: PremiereInstalledAsset[];
  warnings: string[];
}

function isWindowsPathStyle(
  env: NodeJS.ProcessEnv,
  homeDir?: string,
  platform?: NodeJS.Platform,
): boolean {
  if (platform !== undefined) {
    return platform === "win32";
  }
  if (homeDir !== undefined) {
    if (homeDir.startsWith("/")) {
      return false;
    }
    if (homeDir.includes("\\") || /^[a-zA-Z]:/.test(homeDir)) {
      return true;
    }
  }
  if (env.APPDATA && /^[a-zA-Z]:/.test(env.APPDATA)) {
    return true;
  }
  if (env.USERPROFILE && (env.USERPROFILE.includes("\\") || /^[a-zA-Z]:/.test(env.USERPROFILE))) {
    return true;
  }
  if (env.HOME && env.HOME.startsWith("/") && !env.USERPROFILE && !env.APPDATA) {
    return false;
  }
  return process.platform === "win32";
}

export function getDefaultPremiereAssetCachePath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const resolvedHome = homeDir ?? env.USERPROFILE ?? env.HOME ?? os.homedir();
    const localAppData = env.LOCALAPPDATA ?? path.win32.join(resolvedHome, "AppData", "Local");
    return path.win32.join(localAppData, "Pulse", "cache", "premiere-assets-v1.json");
  }

  const resolvedHome = homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  if (platform === "darwin") {
    return path.posix.join(resolvedHome, "Library", "Caches", "Pulse", "premiere-assets-v1.json");
  }

  const xdgCache = env.XDG_CACHE_HOME ?? path.posix.join(resolvedHome, ".cache");
  return path.posix.join(xdgCache, "pulse", "premiere-assets-v1.json");
}

export function getDefaultPremiereAssetLocations(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform?: NodeJS.Platform,
): { mogrtDirs: string[]; lutDirs: string[]; presetFileGlobs: string[] } {
  const useWin32 = isWindowsPathStyle(env, homeDir, platform);

  if (useWin32) {
    const resolvedHome = homeDir ?? env.USERPROFILE ?? env.HOME ?? os.homedir();
    const appData = env.APPDATA ?? path.win32.join(resolvedHome, "AppData", "Roaming");
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";

    return {
      mogrtDirs: [
        path.win32.join(appData, "Adobe", "Common", "Motion Graphics Templates"),
        path.win32.join(programFiles, "Adobe", "Adobe Premiere Pro 2025", "Essential Graphics"),
      ],
      lutDirs: [
        path.win32.join(programFiles, "Adobe", "Adobe Premiere Pro 2025", "Lumetri", "LUTs"),
        path.win32.join(appData, "Adobe", "Common", "LUTs"),
      ],
      presetFileGlobs: [
        path.win32.join(
          resolvedHome,
          "Documents",
          "Adobe",
          "Premiere Pro",
          "25.0",
          "Profile-*",
          "Effect Presets and Custom Items.prfpset",
        ),
      ],
    };
  }

  const resolvedHome = homeDir ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  return {
    mogrtDirs: [
      path.posix.join(
        resolvedHome,
        "Library",
        "Application Support",
        "Adobe",
        "Common",
        "Motion Graphics Templates",
      ),
      "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/Essential Graphics",
    ],
    lutDirs: [
      "/Library/Application Support/Adobe/Common/LUTs",
      path.posix.join(resolvedHome, "Library", "Application Support", "Adobe", "Common", "LUTs"),
      "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/Lumetri/LUTs",
    ],
    presetFileGlobs: [
      path.posix.join(
        resolvedHome,
        "Documents",
        "Adobe",
        "Premiere Pro",
        "25.0",
        "Profile-*",
        "Effect Presets and Custom Items.prfpset",
      ),
    ],
  };
}

function getFallbackMogrtName(filePath: string): string {
  const base = path.basename(filePath);
  const stripped = base.replace(MOGRT_EXT_RE, "").trim();
  return stripped.length > 0 ? stripped : base;
}

function hasUnsafeZipEntryPath(entryName: string): boolean {
  if (entryName.includes("\u0000")) {
    return true;
  }
  if (entryName.startsWith("/") || entryName.startsWith("\\")) {
    return true;
  }
  if (/^[a-zA-Z]:/.test(entryName)) {
    return true;
  }
  const segments = entryName.split(/[\\/]+/);
  return segments.some((seg) => seg === "..");
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - MAX_EOCD_COMMENT_BYTES);
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === EOCD_SIGNATURE) {
      const commentLength = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLength === buf.length) {
        return pos;
      }
    }
  }
  return -1;
}

function extractLocalizedString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  if (Array.isArray(rec.strDB)) {
    for (const item of rec.strDB) {
      if (typeof item === "object" && item !== null) {
        const str = (item as Record<string, unknown>).str;
        if (typeof str === "string" && str.trim().length > 0) {
          return str.trim();
        }
      }
    }
  }
  if (typeof rec.str === "string" && rec.str.trim().length > 0) {
    return rec.str.trim();
  }
  return undefined;
}

type ControlKind = PremiereMogrtControl["controlType"];

function normalizeControlType(rawType: unknown, rawValue: unknown): ControlKind {
  if (typeof rawType === "string") {
    const lower = rawType.trim().toLowerCase();
    if (
      lower === "text" ||
      lower === "textdocument" ||
      lower === "sourcetext" ||
      lower === "string"
    ) {
      return "text";
    }
    if (
      lower === "slider" ||
      lower === "number" ||
      lower === "float" ||
      lower === "angle" ||
      lower === "percent"
    ) {
      return "slider";
    }
    if (lower === "checkbox" || lower === "bool" || lower === "boolean" || lower === "toggle") {
      return "checkbox";
    }
    if (lower === "color" || lower === "colour" || lower === "rgb" || lower === "rgba") {
      return "color";
    }
    if (
      lower === "dropdown" ||
      lower === "menu" ||
      lower === "select" ||
      lower === "enum" ||
      lower === "popup"
    ) {
      return "dropdown";
    }
    if (lower === "point" || lower === "point2d" || lower === "point3d" || lower === "position") {
      return "point";
    }
  }

  if (typeof rawValue === "object" && rawValue !== null) {
    const rec = rawValue as Record<string, unknown>;
    if (typeof rec.textEditValue === "string" || Array.isArray(rec.strDB)) {
      return "text";
    }
    if ("colorValue" in rec) {
      return "color";
    }
  }
  if (typeof rawValue === "string") {
    return "text";
  }
  if (typeof rawValue === "boolean") {
    return "checkbox";
  }
  if (typeof rawValue === "number") {
    return "slider";
  }
  return "unknown";
}

function extractDefaultValue(raw: Record<string, unknown>): unknown {
  const candidate = "defaultValue" in raw ? raw.defaultValue : raw.value;
  if (candidate === undefined) {
    return undefined;
  }
  if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
    const rec = candidate as Record<string, unknown>;
    if (typeof rec.textEditValue === "string") {
      return rec.textEditValue;
    }
    if ("colorValue" in rec) {
      return rec.colorValue;
    }
    const localized = extractLocalizedString(rec);
    if (localized !== undefined) {
      return localized;
    }
  }
  return candidate;
}

function collectMogrtControls(nodes: unknown, out: PremiereMogrtControl[], depth = 0): void {
  if (!Array.isArray(nodes) || depth > MAX_CONTROL_DEPTH) {
    return;
  }
  for (const item of nodes) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;

    const nestedChildren = rec.clientControls ?? rec.controls ?? rec.children;
    if (Array.isArray(nestedChildren)) {
      collectMogrtControls(nestedChildren, out, depth + 1);
    }

    const id =
      typeof rec.id === "string" && rec.id.trim().length > 0
        ? rec.id.trim()
        : typeof rec.uiId === "string" && rec.uiId.trim().length > 0
          ? rec.uiId.trim()
          : undefined;

    const name =
      extractLocalizedString(rec.name) ??
      extractLocalizedString(rec.label) ??
      extractLocalizedString(rec.displayName) ??
      extractLocalizedString(rec.uiName) ??
      id;

    // Skip pure container groups that have children and no leaf value/type
    const hasLeafSignal =
      "controlType" in rec || "type" in rec || "defaultValue" in rec || "value" in rec;
    if (!name || (Array.isArray(nestedChildren) && !hasLeafSignal)) {
      continue;
    }

    const rawType = rec.controlType ?? rec.type;
    const rawValue = "defaultValue" in rec ? rec.defaultValue : rec.value;
    const controlType = normalizeControlType(rawType, rawValue);
    const defaultValue = extractDefaultValue(rec);

    const control: PremiereMogrtControl = {
      ...(id ? { id } : {}),
      name,
      controlType,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
    out.push(control);
  }
}

interface InternalMogrtParseResult {
  valid: boolean;
  name: string;
  controls: PremiereMogrtControl[];
  warnings: string[];
}

async function parseMogrtArchive(
  filePath: string,
  maxMogrtBytes: number,
  preStat?: Stats,
): Promise<InternalMogrtParseResult> {
  const fallbackName = getFallbackMogrtName(filePath);
  const warnings: string[] = [];

  let stat: Stats;
  if (preStat) {
    stat = preStat;
  } else {
    try {
      stat = await fs.stat(filePath);
    } catch (err) {
      warnings.push(
        `Failed to stat .mogrt archive "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }
  }

  if (stat.size > maxMogrtBytes) {
    warnings.push(
      `Skipped oversized .mogrt archive "${filePath}" (${stat.size} bytes exceeds ${maxMogrtBytes}-byte limit)`,
    );
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  if (stat.size < 22) {
    warnings.push(`Skipped corrupt/truncated .mogrt archive "${filePath}": smaller than ZIP EOCD`);
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  let buf: Buffer;
  try {
    buf = await fs.readFile(filePath);
  } catch (err) {
    warnings.push(
      `Failed to read .mogrt archive "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  if (buf.byteLength > maxMogrtBytes) {
    warnings.push(
      `Skipped oversized .mogrt archive "${filePath}" (${buf.byteLength} bytes exceeds ${maxMogrtBytes}-byte limit)`,
    );
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    warnings.push(`Skipped corrupt .mogrt archive "${filePath}": ZIP EOCD signature not found`);
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || totalEntries > MAX_ZIP_ENTRIES) {
    warnings.push(
      `Skipped .mogrt archive "${filePath}": entry count ${totalEntries} exceeds cap of ${MAX_ZIP_ENTRIES}`,
    );
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  if (cdOffset + cdSize > eocdOffset) {
    warnings.push(
      `Skipped corrupt .mogrt archive "${filePath}": central directory bounds exceed archive`,
    );
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  let offset = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let definitionBytes: Buffer | null = null;
  let sawUnsafePath = false;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > cdEnd || buf.readUInt32LE(offset) !== CDH_SIGNATURE) {
      warnings.push(
        `Skipped corrupt .mogrt archive "${filePath}": invalid central directory entry at index ${i}`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }

    const generalPurposeBitFlag = buf.readUInt16LE(offset + 8);
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLength = buf.readUInt16LE(offset + 28);
    const extraFieldLength = buf.readUInt16LE(offset + 30);
    const fileCommentLength = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const entryEnd = offset + 46 + fileNameLength + extraFieldLength + fileCommentLength;
    if (entryEnd > cdEnd) {
      warnings.push(
        `Skipped corrupt .mogrt archive "${filePath}": truncated central directory entry at index ${i}`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }

    const entryName = buf.subarray(offset + 46, offset + 46 + fileNameLength).toString("utf8");
    offset = entryEnd;

    if (hasUnsafeZipEntryPath(entryName)) {
      sawUnsafePath = true;
      warnings.push(
        `Rejected unsafe path traversal entry "${entryName}" in .mogrt archive "${filePath}"`,
      );
      continue;
    }

    if (entryName.toLowerCase() !== "definition.json") {
      continue;
    }

    if ((generalPurposeBitFlag & 0x0001) !== 0) {
      warnings.push(
        `Skipped encrypted .mogrt archive "${filePath}": encrypted definition.json is unsupported`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }

    if (uncompressedSize > MAX_INFLATED_BYTES) {
      warnings.push(
        `Skipped oversized definition.json in .mogrt archive "${filePath}" (${uncompressedSize} bytes exceeds ${MAX_INFLATED_BYTES}-byte limit)`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE
    ) {
      warnings.push(
        `Skipped corrupt .mogrt archive "${filePath}": invalid local file header for definition.json`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }

    const lfhNameLength = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLength = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLength + lfhExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > dataEnd || dataEnd > buf.length) {
      warnings.push(
        `Skipped corrupt .mogrt archive "${filePath}": definition.json data slice out of bounds`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    if (compressionMethod === 0) {
      if (compressedSlice.byteLength > MAX_INFLATED_BYTES) {
        warnings.push(
          `Skipped oversized stored definition.json in .mogrt archive "${filePath}" (${compressedSlice.byteLength} bytes exceeds ${MAX_INFLATED_BYTES}-byte limit)`,
        );
        return { valid: false, name: fallbackName, controls: [], warnings };
      }
      definitionBytes = compressedSlice;
    } else if (compressionMethod === 8) {
      try {
        definitionBytes = inflateRawSync(compressedSlice, {
          maxOutputLength: MAX_INFLATED_BYTES,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Skipped .mogrt archive "${filePath}": failed to inflate definition.json safely (possible ZIP bomb or corrupt deflate stream: ${message})`,
        );
        return { valid: false, name: fallbackName, controls: [], warnings };
      }
    } else {
      warnings.push(
        `Skipped .mogrt archive "${filePath}": unsupported ZIP compression method ${compressionMethod}`,
      );
      return { valid: false, name: fallbackName, controls: [], warnings };
    }
  }

  if (sawUnsafePath) {
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  if (!definitionBytes) {
    warnings.push(`Skipped .mogrt archive "${filePath}": definition.json not found`);
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  let parsedJson: unknown;
  try {
    const text = definitionBytes.toString("utf8").replace(/^\uFEFF/, "");
    parsedJson = JSON.parse(text);
  } catch (err) {
    warnings.push(
      `Skipped .mogrt archive "${filePath}": invalid JSON in definition.json (${err instanceof Error ? err.message : String(err)})`,
    );
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  if (typeof parsedJson !== "object" || parsedJson === null) {
    warnings.push(`Skipped .mogrt archive "${filePath}": definition.json root must be an object`);
    return { valid: false, name: fallbackName, controls: [], warnings };
  }

  const def = parsedJson as Record<string, unknown>;
  const name =
    extractLocalizedString(def.name) ??
    extractLocalizedString(def.capsuleName) ??
    extractLocalizedString(def.displayName) ??
    fallbackName;

  const controls: PremiereMogrtControl[] = [];
  collectMogrtControls(def.clientControls ?? def.controls, controls);

  return { valid: true, name, controls, warnings };
}

export async function readMogrtManifest(
  filePath: string,
  options?: { maxMogrtBytes?: number },
): Promise<{ name: string; controls: PremiereMogrtControl[]; warnings: string[] }> {
  const maxMogrtBytes = options?.maxMogrtBytes ?? DEFAULT_MAX_MOGRT_BYTES;
  const parsed = await parseMogrtArchive(filePath, maxMogrtBytes);
  return {
    name: parsed.name,
    controls: parsed.controls,
    warnings: parsed.warnings,
  };
}

async function walkFilesRecursively(
  dirPath: string,
  predicate: (fileName: string) => boolean,
  warnings: string[],
  out: string[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_DIR_DEPTH) {
    return;
  }

  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      warnings.push(
        `Failed to scan directory "${dirPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await walkFilesRecursively(fullPath, predicate, warnings, out, depth + 1);
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(fullPath);
    }
  }
}

async function expandPresetFileGlobs(globs: string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const pattern of globs) {
    if (!pattern.includes("*")) {
      resolved.push(pattern);
      continue;
    }

    const normalized = pattern.replace(/\\/g, path.sep);
    const wildcardIndex = normalized.indexOf("*");
    const parentEnd = normalized.lastIndexOf(path.sep, wildcardIndex);
    if (parentEnd < 0) {
      continue;
    }
    const parentDir = normalized.slice(0, parentEnd);
    const remainder = normalized.slice(parentEnd + 1);
    const sepIdx = remainder.indexOf(path.sep);
    const segmentPattern = sepIdx >= 0 ? remainder.slice(0, sepIdx) : remainder;
    const tail = sepIdx >= 0 ? remainder.slice(sepIdx + 1) : "";

    const regexStr =
      "^" + segmentPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
    const segmentRe = new RegExp(regexStr, "i");

    let entries: Dirent[];
    try {
      entries = await fs.readdir(parentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!segmentRe.test(entry.name)) {
        continue;
      }
      const candidate = tail
        ? path.join(parentDir, entry.name, tail)
        : path.join(parentDir, entry.name);
      try {
        const st = await fs.stat(candidate);
        if (st.isFile()) {
          resolved.push(candidate);
        }
      } catch {
        // Ignore missing profile preset files
      }
    }
  }
  return resolved;
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
};

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(quot|apos|lt|gt|amp));/g,
    (_match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : "";
      }
      if (named !== undefined) {
        return NAMED_XML_ENTITIES[named] ?? "";
      }
      return "";
    },
  );
}

async function parsePrfpsetFile(
  filePath: string,
  stat: Stats,
): Promise<{ assets: PremiereInstalledAsset[]; warnings: string[] }> {
  const assets: PremiereInstalledAsset[] = [];
  const warnings: string[] = [];

  if (stat.size > MAX_PRFSET_BYTES) {
    warnings.push(
      `Skipped oversized .prfpset file "${filePath}" (${stat.size} bytes exceeds ${MAX_PRFSET_BYTES}-byte limit)`,
    );
    return { assets, warnings };
  }

  let xml: string;
  try {
    xml = await fs.readFile(filePath, "utf8");
  } catch (err) {
    warnings.push(
      `Failed to read .prfpset file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
    return { assets, warnings };
  }

  const seen = new Set<string>();
  const nameTagRe = /<Name\b[^>]*>([\s\S]*?)<\/Name>/gi;
  let match: RegExpExecArray | null;
  while ((match = nameTagRe.exec(xml)) !== null) {
    const decoded = decodeXmlEntities(match[1] ?? "").trim();
    if (decoded.length === 0 || seen.has(decoded)) {
      continue;
    }
    seen.add(decoded);
    assets.push({
      kind: "preset",
      name: decoded,
      category: "Presets (.prfpset · read-only)",
      path: filePath,
      source: "filesystem",
      readOnly: true,
    });
  }

  return { assets, warnings };
}

function normalizeCacheKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function classifyCacheKeyKind(key: string): "mogrt" | "lut" | "preset" {
  if (MOGRT_EXT_RE.test(key)) {
    return "mogrt";
  }
  if (LUT_EXT_RE.test(key)) {
    return "lut";
  }
  return "preset";
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function loadAssetIndexCache(
  cacheFilePath: string,
): Promise<{ cache: PremiereAssetIndexCache; needsRewrite: boolean }> {
  const emptyCache: PremiereAssetIndexCache = { version: 1, entries: {} };
  let raw: string;
  try {
    raw = await fs.readFile(cacheFilePath, "utf8");
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { cache: emptyCache, needsRewrite: false };
    }
    return { cache: emptyCache, needsRewrite: true };
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { cache: emptyCache, needsRewrite: true };
  }

  const parsed = PremiereAssetIndexCacheSchema.safeParse(json);
  if (!parsed.success) {
    return { cache: emptyCache, needsRewrite: true };
  }

  return { cache: parsed.data, needsRewrite: false };
}

async function writeAssetIndexCacheAtomically(
  cacheFilePath: string,
  cache: PremiereAssetIndexCache,
): Promise<void> {
  const dir = path.dirname(cacheFilePath);
  const tmpPath = `${cacheFilePath}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmpPath, JSON.stringify(cache), "utf8");
    for (let attempt = 0; attempt < CACHE_RENAME_RETRY_LIMIT; attempt += 1) {
      try {
        await fs.rename(tmpPath, cacheFilePath);
        return;
      } catch (err) {
        const code = getErrorCode(err);
        if ((code === "EPERM" || code === "EBUSY") && attempt < CACHE_RENAME_RETRY_LIMIT - 1) {
          await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
  } catch {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

export async function scanLocalPremiereAssets(
  options: LocalAssetScanOptions = {},
): Promise<LocalAssetScanResult> {
  const defaults = getDefaultPremiereAssetLocations();
  const includeMogrt = options.includeMogrt ?? true;
  const includeLuts = options.includeLuts ?? true;
  const includePresets = options.includePresets ?? true;
  const includeMogrtControls = options.includeMogrtControls ?? true;
  const maxMogrtBytes = options.maxMogrtBytes ?? DEFAULT_MAX_MOGRT_BYTES;
  const cacheFilePath =
    options.cacheFilePath === null
      ? null
      : (options.cacheFilePath ?? getDefaultPremiereAssetCachePath());

  let cache: PremiereAssetIndexCache = { version: 1, entries: {} };
  let cacheDirty = false;
  if (cacheFilePath !== null) {
    const loaded = await loadAssetIndexCache(cacheFilePath);
    cache = loaded.cache;
    cacheDirty = loaded.needsRewrite;
  }

  const assets: PremiereInstalledAsset[] = [];
  const warnings: string[] = [];
  const seenKeys = new Set<string>();

  if (includeMogrt) {
    const mogrtDirs = options.mogrtDirs ?? defaults.mogrtDirs;
    const mogrtFiles: string[] = [];
    for (const dir of mogrtDirs) {
      await walkFilesRecursively(dir, (name) => MOGRT_EXT_RE.test(name), warnings, mogrtFiles);
    }
    mogrtFiles.sort();

    for (const filePath of mogrtFiles) {
      const key = normalizeCacheKey(filePath);
      let st: Stats;
      try {
        st = await fs.stat(filePath);
      } catch (err) {
        warnings.push(
          `Failed to stat .mogrt archive "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      seenKeys.add(key);
      const cached = cacheFilePath !== null ? cache.entries[key] : undefined;
      if (
        cached !== undefined &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size &&
        cached.includeMogrtControls === includeMogrtControls
      ) {
        assets.push(...cached.assets);
        warnings.push(...cached.warnings);
        continue;
      }

      options.onCacheMiss?.(filePath);
      const parsed = await parseMogrtArchive(filePath, maxMogrtBytes, st);
      const fileAssets: PremiereInstalledAsset[] = parsed.valid
        ? [
            {
              kind: "mogrt",
              name: parsed.name,
              category: "Graphics Templates (.mogrt)",
              path: filePath,
              source: "filesystem",
              readOnly: false,
              ...(includeMogrtControls ? { controls: parsed.controls } : {}),
            },
          ]
        : [];

      if (parsed.warnings.length > 0) {
        warnings.push(...parsed.warnings);
      }
      assets.push(...fileAssets);

      if (cacheFilePath !== null) {
        cache.entries[key] = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          includeMogrtControls,
          assets: fileAssets,
          warnings: parsed.warnings,
        };
        cacheDirty = true;
      }
    }
  }

  if (includeLuts) {
    const lutDirs = options.lutDirs ?? defaults.lutDirs;
    const lutFiles: string[] = [];
    for (const dir of lutDirs) {
      await walkFilesRecursively(dir, (name) => LUT_EXT_RE.test(name), warnings, lutFiles);
    }
    lutFiles.sort();

    for (const filePath of lutFiles) {
      const key = normalizeCacheKey(filePath);
      let st: Stats;
      try {
        st = await fs.stat(filePath);
      } catch (err) {
        if (getErrorCode(err) !== "ENOENT") {
          warnings.push(
            `Failed to stat LUT file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }

      seenKeys.add(key);
      const cached = cacheFilePath !== null ? cache.entries[key] : undefined;
      if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        assets.push(...cached.assets);
        warnings.push(...cached.warnings);
        continue;
      }

      options.onCacheMiss?.(filePath);
      const base = path.basename(filePath);
      const name = base.replace(LUT_EXT_RE, "").trim() || base;
      const fileAssets: PremiereInstalledAsset[] = [
        {
          kind: "lut",
          name,
          category: "Lumetri LUTs",
          path: filePath,
          source: "filesystem",
          readOnly: false,
        },
      ];
      assets.push(...fileAssets);

      if (cacheFilePath !== null) {
        cache.entries[key] = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          assets: fileAssets,
          warnings: [],
        };
        cacheDirty = true;
      }
    }
  }

  if (includePresets) {
    const presetFiles =
      options.presetFiles ?? (await expandPresetFileGlobs(defaults.presetFileGlobs));
    for (const presetFile of presetFiles) {
      const key = normalizeCacheKey(presetFile);
      let st: Stats;
      try {
        st = await fs.stat(presetFile);
      } catch (err) {
        if (getErrorCode(err) !== "ENOENT") {
          warnings.push(
            `Failed to access preset file "${presetFile}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }

      seenKeys.add(key);
      const cached = cacheFilePath !== null ? cache.entries[key] : undefined;
      if (cached !== undefined && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        assets.push(...cached.assets);
        warnings.push(...cached.warnings);
        continue;
      }

      options.onCacheMiss?.(presetFile);
      const parsed = await parsePrfpsetFile(presetFile, st);
      assets.push(...parsed.assets);
      if (parsed.warnings.length > 0) {
        warnings.push(...parsed.warnings);
      }

      if (cacheFilePath !== null) {
        cache.entries[key] = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          assets: parsed.assets,
          warnings: parsed.warnings,
        };
        cacheDirty = true;
      }
    }
  }

  if (cacheFilePath !== null) {
    for (const existingKey of Object.keys(cache.entries)) {
      if (seenKeys.has(existingKey)) {
        continue;
      }
      const kind = classifyCacheKeyKind(existingKey);
      if (
        (kind === "mogrt" && includeMogrt) ||
        (kind === "lut" && includeLuts) ||
        (kind === "preset" && includePresets)
      ) {
        delete cache.entries[existingKey];
        cacheDirty = true;
      }
    }

    if (cacheDirty) {
      await writeAssetIndexCacheAtomically(cacheFilePath, cache);
    }
  }

  return { assets, warnings };
}
