import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FfmpegRunner,
  MediaProber,
  analyzeLoudness,
  compositePngOverBackground,
} from "@pulse/media-engine";
import {
  PREMIERE_METHODS,
  PremiereApplyEffectOrTransitionParamsSchema,
  PremiereApplyEffectOrTransitionResultSchema,
  PremiereBatchExecuteParamsSchema,
  PremiereBatchExecuteResultSchema,
  PremiereCaptureClipParamsSchema,
  PremiereCaptureClipResultSchema,
  PremiereCaptureFrameParamsSchema,
  PremiereCaptureFrameResultSchema,
  PremiereCheckpointSequenceParamsSchema,
  PremiereCheckpointSequenceResultSchema,
  PremiereCreateCaptionTrackParamsSchema,
  PremiereCreateCaptionTrackResultSchema,
  PremiereCreateSequenceParamsSchema,
  PremiereCreateSequenceResultSchema,
  PremiereEditClipsParamsSchema,
  PremiereEditClipsResultSchema,
  PremiereExportSequenceParamsSchema,
  PremiereExportSequenceResultSchema,
  PremiereGetEditContextParamsSchema,
  PremiereGetEditContextResultSchema,
  PremiereGetLiveContextParamsSchema,
  PremiereGetLiveContextResultSchema,
  PremiereGetProjectStateParamsSchema,
  PremiereGetProjectStateResultSchema,
  PremiereGetTimelineStateParamsSchema,
  PremiereGetTimelineStateResultSchema,
  PremiereHealthCheckParamsSchema,
  PremiereHealthCheckResultSchema,
  PremiereImportMediaParamsSchema,
  PremiereImportMediaResultSchema,
  PremiereInspectClipEffectsParamsSchema,
  PremiereInspectClipEffectsResultSchema,
  PremiereListInstalledAssetsParamsSchema,
  PremiereListInstalledAssetsResultSchema,
  PremiereManageMarkersParamsSchema,
  PremiereManageMarkersResultSchema,
  PremiereManageTracksParamsSchema,
  PremiereManageTracksResultSchema,
  PremierePlaceClipsParamsSchema,
  PremierePlaceClipsResultSchema,
  PremierePlaceMogrtParamsSchema,
  PremierePlaceMogrtResultSchema,
  PremiereRazorTimelineParamsSchema,
  PremiereRazorTimelineResultSchema,
  PremiereSetClipMotionParamsSchema,
  PremiereSetClipMotionResultSchema,
  PulseError,
  PulseErrorCodeSchema,
  type CaptureClipFilmstrip,
  type CaptureClipQaSummary,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type PermissionTier,
  type PremiereInstalledAsset,
} from "@pulse/protocol";
import { getDefaultVisionHandoffDir, writeVisionHandoffFile } from "@pulse/security";
import { z } from "zod";
import { scanLocalPremiereAssets, type LocalAssetScanOptions } from "./asset-scanner.js";
import { stitchPngFilmstrip } from "./png-filmstrip.js";

export type EvalScriptFn = (script: string) => Promise<string>;

export interface PremiereCepHostAdapterOptions {
  evalScript: EvalScriptFn;
  hostJsxPath?: string;
  hostHash?: string;
  tempDir?: string;
  visionHandoffDir?: string;
  evalTimeoutMs?: number;
  batchEvalTimeoutMs?: number;
  captureTimeoutMs?: number;
  captureClipTimeoutMs?: number;
  defaultPreviewPresetPath?: string | null;
  previewDir?: string;
  qaAnalyzer?: (filePath: string) => Promise<CaptureClipQaSummary | undefined>;
  localAssetScanOptions?: LocalAssetScanOptions;
}

const DEFAULT_EVAL_TIMEOUT_MS = 15_000;
const DEFAULT_BATCH_EVAL_TIMEOUT_MS = 75_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 30_000;
const DEFAULT_CAPTURE_CLIP_TIMEOUT_MS = 90_000;
const HOST_BUSY_ERROR_MESSAGE =
  "Premiere Pro ExtendScript host is busy awaiting a previous evalScript callback";
const MAX_PREVIEW_FILES = 20;
const MAX_PRESET_SCAN_DEPTH = 4;
const CAPTURE_POLL_INTERVAL_MS = 25;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_TRAILER = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function hasPngSignature(bytes: Buffer): boolean {
  return bytes.byteLength >= PNG_SIGNATURE.byteLength && bytes.subarray(0, 8).equals(PNG_SIGNATURE);
}

function hasPngIendTrailer(bytes: Buffer): boolean {
  return (
    bytes.byteLength >= PNG_SIGNATURE.byteLength + PNG_IEND_TRAILER.byteLength &&
    bytes.subarray(bytes.byteLength - PNG_IEND_TRAILER.byteLength).equals(PNG_IEND_TRAILER)
  );
}

function assertNoNulBytes(value: unknown, seen = new WeakSet<object>()): void {
  if (typeof value === "string") {
    if (value.includes("\u0000")) {
      throw new PulseError("ERR_INVALID_PARAMS", "Parameters must not contain NUL (\\u0000) bytes");
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoNulBytes(item, seen);
    }
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoNulBytes(k, seen);
    assertNoNulBytes(v, seen);
  }
}

function sleepAbortable(ms: number, method: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new PulseError("ERR_TIMEOUT", `Premiere Pro call "${method}" was aborted`),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new PulseError("ERR_TIMEOUT", `Premiere Pro call "${method}" was aborted`));
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function waitForCapturedPng(
  tempPath: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  let lastState: "missing" | "empty" | "incomplete" = "missing";

  while (true) {
    if (signal?.aborted) {
      throw new PulseError(
        "ERR_TIMEOUT",
        `Premiere Pro call "${PREMIERE_METHODS.CAPTURE_FRAME}" was aborted`,
      );
    }

    try {
      const bytes = await fs.readFile(tempPath);
      if (bytes.byteLength === 0) {
        lastState = "empty";
      } else if (!hasPngSignature(bytes) || !hasPngIendTrailer(bytes)) {
        lastState = "incomplete";
      } else {
        return bytes;
      }
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code === "ENOENT") {
        lastState = "missing";
      } else {
        throw new PulseError("ERR_HOST_EXECUTION", "Failed to read captured frame PNG", undefined, {
          cause: err,
        });
      }
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      if (lastState === "empty") {
        throw new PulseError("ERR_HOST_EXECUTION", "Captured frame PNG file is empty");
      }
      if (lastState === "incomplete") {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          "Captured frame PNG did not finish flushing before timeout",
        );
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to read captured frame PNG");
    }

    await sleepAbortable(
      Math.min(CAPTURE_POLL_INTERVAL_MS, remainingMs),
      PREMIERE_METHODS.CAPTURE_FRAME,
      signal,
    );
  }
}

const RawCaptureFrameHostResultSchema = z.object({
  outputPath: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  timeSec: z.number().finite().nonnegative(),
  timecode: z.string().min(1),
  sequenceName: z.string().min(1),
});

const RawCaptureClipHostResultSchema = z.object({
  exported: z.boolean(),
  outputPath: z.string().min(1),
  startSec: z.number().finite().nonnegative(),
  endSec: z.number().finite().nonnegative(),
  durationSec: z.number().finite().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sequenceName: z.string().min(1),
  warnings: z.array(z.string()).default([]),
});

function getDefaultPresetSearchDirs(): string[] {
  const dirs: string[] = [];
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    const home = os.homedir();
    dirs.push(
      path.win32.join(programFiles, "Adobe", "Adobe Premiere Pro 2025", "MediaIO", "systempresets"),
      path.win32.join(
        programFiles,
        "Adobe",
        "Adobe Media Encoder 2025",
        "MediaIO",
        "systempresets",
      ),
      path.win32.join(programFiles, "Adobe", "Adobe Premiere Pro 2024", "MediaIO", "systempresets"),
      path.win32.join(
        programFiles,
        "Adobe",
        "Adobe Media Encoder 2024",
        "MediaIO",
        "systempresets",
      ),
      path.win32.join(appData, "Adobe", "Adobe Media Encoder", "25.0", "Presets"),
      path.win32.join(home, "Documents", "Adobe", "Adobe Media Encoder", "25.0", "Presets"),
    );
  } else if (process.platform === "darwin") {
    const home = os.homedir();
    dirs.push(
      "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/MediaIO/systempresets",
      "/Applications/Adobe Media Encoder 2025/Adobe Media Encoder 2025.app/Contents/MediaIO/systempresets",
      "/Applications/Adobe Premiere Pro 2024/Adobe Premiere Pro 2024.app/Contents/MediaIO/systempresets",
      "/Applications/Adobe Media Encoder 2024/Adobe Media Encoder 2024.app/Contents/MediaIO/systempresets",
      path.join(home, "Documents", "Adobe", "Adobe Media Encoder", "25.0", "Presets"),
    );
  }
  return dirs;
}

const H264_PRESET_TOKEN_RE = /(?:^|[\\/_\s.-])(?:h\.?264|mp4|48323634)(?:$|[\\/_\s.-])/i;

function scoreH264PresetPath(relativePresetPath: string): number {
  const normalized = relativePresetPath.toLowerCase();
  if (!normalized.endsWith(".epr")) {
    return 0;
  }
  if (!H264_PRESET_TOKEN_RE.test(normalized)) {
    return 0;
  }
  let score = 100;
  if (normalized.includes("match source")) {
    score += 40;
  }
  if (normalized.includes("medium") || normalized.includes("low")) {
    score += 30;
  } else if (normalized.includes("720p") || normalized.includes("youtube")) {
    score += 20;
  } else if (normalized.includes("high")) {
    score += 10;
  }
  if (normalized.includes("4k") || normalized.includes("2160")) {
    score -= 25;
  }
  return score;
}

export async function discoverDefaultH264PresetPath(
  searchDirs: string[] = getDefaultPresetSearchDirs(),
): Promise<string | null> {
  const roots = searchDirs;
  let bestPath: string | null = null;
  let bestScore = 0;

  async function walk(root: string, dir: string, depth: number): Promise<void> {
    if (depth > MAX_PRESET_SCAN_DEPTH) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(root, fullPath, depth + 1);
      } else if (entry.isFile() && /\.epr$/i.test(entry.name)) {
        const relPath = path.relative(root, fullPath);
        const score = scoreH264PresetPath(relPath);
        if (score > bestScore) {
          bestScore = score;
          bestPath = fullPath;
        }
      }
    }
  }

  for (const root of roots) {
    await walk(root, root, 0);
  }
  return bestPath;
}

async function prunePreviewDirectory(previewDir: string, keepPath?: string): Promise<void> {
  try {
    const entries = await fs.readdir(previewDir, { withFileTypes: true });
    const resolvedKeep = keepPath ? path.resolve(keepPath) : null;
    const candidates: Array<{ fullPath: string; mtimeMs: number }> = [];

    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith("pulse_clip_") ||
        !entry.name.endsWith(".mp4")
      ) {
        continue;
      }
      const fullPath = path.resolve(previewDir, entry.name);
      try {
        const stat = await fs.stat(fullPath);
        candidates.push({ fullPath, mtimeMs: stat.mtimeMs });
      } catch {
        // Ignore files removed concurrently
      }
    }

    if (candidates.length <= MAX_PREVIEW_FILES) {
      return;
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const excess = candidates.slice(MAX_PREVIEW_FILES);
    for (const item of excess) {
      if (resolvedKeep && item.fullPath === resolvedKeep) {
        continue;
      }
      await fs.unlink(item.fullPath).catch(() => undefined);
    }
  } catch {
    // Non-fatal cleanup
  }
}

async function runDefaultClipQa(filePath: string): Promise<CaptureClipQaSummary> {
  const runner = new FfmpegRunner();
  const prober = new MediaProber(runner);

  const blackResult = await runner.runFfmpeg([
    "-i",
    filePath,
    "-vf",
    "blackdetect=d=0.1:pix_th=0.10",
    "-an",
    "-f",
    "null",
    "-",
  ]);
  const blackMatches = blackResult.stderrText.match(/black_start:/g);
  const blackFrameCount = blackMatches ? blackMatches.length : 0;

  let isClipping: boolean | null = null;
  let integratedLufs: number | null = null;
  let truePeakDbtp: number | null = null;

  try {
    const loudness = await analyzeLoudness(runner, prober, filePath);
    isClipping = loudness.isClipping;
    integratedLufs = loudness.integratedLufs;
    truePeakDbtp = loudness.truePeakDbtp;
  } catch (err) {
    if (err instanceof PulseError && err.code === "ERR_DEPENDENCY_MISSING") {
      throw err;
    }
    // Silent clip or video-only preview: leave audio loudness metrics null
  }

  return {
    hasBlackFrames: blackFrameCount > 0,
    blackFrameCount,
    isClipping,
    integratedLufs,
    truePeakDbtp,
  };
}

function computeFilmstripTimes(startSec: number, endSec: number, count: number): number[] {
  const safeCount = Math.max(1, Math.min(9, Math.floor(count)));
  const safeStart = Math.max(0, startSec);
  const safeEnd = Math.max(safeStart, endSec);
  if (safeCount === 1 || safeEnd <= safeStart) {
    return Array.from({ length: safeCount }, () => Number(safeStart.toFixed(4)));
  }
  const times: number[] = [];
  for (let i = 0; i < safeCount; i += 1) {
    const t = safeStart + ((safeEnd - safeStart) * i) / (safeCount - 1);
    times.push(Number(t.toFixed(4)));
  }
  return times;
}

const RawListInstalledEffectsHostResultSchema = z.object({
  videoEffects: z.array(z.string()).default([]),
  audioEffects: z.array(z.string()).default([]),
  videoTransitions: z.array(z.string()).default([]),
  audioTransitions: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
});

const HostEnvelopeSchema = z.union([
  z.object({
    ok: z.literal(true),
    data: z.unknown(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.string(),
    }),
  }),
]);

const TIER_RANK: Record<PermissionTier, number> = {
  read: 0,
  mutate: 1,
  destructive: 2,
};

interface MethodContract {
  paramsSchema: z.ZodTypeAny;
  resultSchema: z.ZodTypeAny;
  allowUndefinedParams?: boolean;
}

const METHOD_CONTRACTS: Record<string, MethodContract> = {
  [PREMIERE_METHODS.HEALTH_CHECK]: {
    paramsSchema: PremiereHealthCheckParamsSchema,
    resultSchema: PremiereHealthCheckResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.GET_PROJECT_STATE]: {
    paramsSchema: PremiereGetProjectStateParamsSchema,
    resultSchema: PremiereGetProjectStateResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.GET_TIMELINE_STATE]: {
    paramsSchema: PremiereGetTimelineStateParamsSchema,
    resultSchema: PremiereGetTimelineStateResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.CHECKPOINT_SEQUENCE]: {
    paramsSchema: PremiereCheckpointSequenceParamsSchema,
    resultSchema: PremiereCheckpointSequenceResultSchema,
  },
  [PREMIERE_METHODS.IMPORT_MEDIA]: {
    paramsSchema: PremiereImportMediaParamsSchema,
    resultSchema: PremiereImportMediaResultSchema,
  },
  [PREMIERE_METHODS.CREATE_SEQUENCE]: {
    paramsSchema: PremiereCreateSequenceParamsSchema,
    resultSchema: PremiereCreateSequenceResultSchema,
  },
  [PREMIERE_METHODS.MANAGE_TRACKS]: {
    paramsSchema: PremiereManageTracksParamsSchema,
    resultSchema: PremiereManageTracksResultSchema,
  },
  [PREMIERE_METHODS.PLACE_CLIPS]: {
    paramsSchema: PremierePlaceClipsParamsSchema,
    resultSchema: PremierePlaceClipsResultSchema,
  },
  [PREMIERE_METHODS.EDIT_CLIPS]: {
    paramsSchema: PremiereEditClipsParamsSchema,
    resultSchema: PremiereEditClipsResultSchema,
  },
  [PREMIERE_METHODS.RAZOR_TIMELINE]: {
    paramsSchema: PremiereRazorTimelineParamsSchema,
    resultSchema: PremiereRazorTimelineResultSchema,
  },
  [PREMIERE_METHODS.SET_CLIP_MOTION]: {
    paramsSchema: PremiereSetClipMotionParamsSchema,
    resultSchema: PremiereSetClipMotionResultSchema,
  },
  [PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION]: {
    paramsSchema: PremiereApplyEffectOrTransitionParamsSchema,
    resultSchema: PremiereApplyEffectOrTransitionResultSchema,
  },
  [PREMIERE_METHODS.MANAGE_MARKERS]: {
    paramsSchema: PremiereManageMarkersParamsSchema,
    resultSchema: PremiereManageMarkersResultSchema,
  },
  [PREMIERE_METHODS.CREATE_CAPTION_TRACK]: {
    paramsSchema: PremiereCreateCaptionTrackParamsSchema,
    resultSchema: PremiereCreateCaptionTrackResultSchema,
  },
  [PREMIERE_METHODS.CAPTURE_FRAME]: {
    paramsSchema: PremiereCaptureFrameParamsSchema,
    resultSchema: RawCaptureFrameHostResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.CAPTURE_CLIP]: {
    paramsSchema: PremiereCaptureClipParamsSchema,
    resultSchema: PremiereCaptureClipResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.EXPORT_SEQUENCE]: {
    paramsSchema: PremiereExportSequenceParamsSchema,
    resultSchema: PremiereExportSequenceResultSchema,
  },
  [PREMIERE_METHODS.LIST_INSTALLED_ASSETS]: {
    paramsSchema: PremiereListInstalledAssetsParamsSchema,
    resultSchema: PremiereListInstalledAssetsResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.INSPECT_CLIP_EFFECTS]: {
    paramsSchema: PremiereInspectClipEffectsParamsSchema,
    resultSchema: PremiereInspectClipEffectsResultSchema,
  },
  [PREMIERE_METHODS.GET_LIVE_CONTEXT]: {
    paramsSchema: PremiereGetLiveContextParamsSchema,
    resultSchema: PremiereGetLiveContextResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.GET_EDIT_CONTEXT]: {
    paramsSchema: PremiereGetEditContextParamsSchema,
    resultSchema: PremiereGetEditContextResultSchema,
    allowUndefinedParams: true,
  },
  [PREMIERE_METHODS.PLACE_MOGRT]: {
    paramsSchema: PremierePlaceMogrtParamsSchema,
    resultSchema: PremierePlaceMogrtResultSchema,
  },
  [PREMIERE_METHODS.BATCH_EXECUTE]: {
    paramsSchema: PremiereBatchExecuteParamsSchema,
    resultSchema: PremiereBatchExecuteResultSchema,
  },
};

function readActionField(params: unknown): string | undefined {
  if (typeof params === "object" && params !== null && "action" in params) {
    const action = (params as { action?: unknown }).action;
    return typeof action === "string" ? action : undefined;
  }
  return undefined;
}

/**
 * Authoritative server-side permission tier resolver for Adobe Premiere Pro RPC methods.
 */
export function resolvePremiereMethodTier(method: string, params?: unknown): PermissionTier {
  const action = readActionField(params);

  switch (method) {
    case PREMIERE_METHODS.HEALTH_CHECK:
    case PREMIERE_METHODS.GET_PROJECT_STATE:
    case PREMIERE_METHODS.GET_TIMELINE_STATE:
    case PREMIERE_METHODS.CAPTURE_FRAME:
    case PREMIERE_METHODS.CAPTURE_CLIP:
    case PREMIERE_METHODS.LIST_INSTALLED_ASSETS:
    case PREMIERE_METHODS.INSPECT_CLIP_EFFECTS:
    case PREMIERE_METHODS.GET_LIVE_CONTEXT:
    case PREMIERE_METHODS.GET_EDIT_CONTEXT:
      return "read";
    case PREMIERE_METHODS.MANAGE_MARKERS:
      return action === "list" ? "read" : "mutate";
    case PREMIERE_METHODS.MANAGE_TRACKS:
      return action === undefined || action === "add" || action === "set_state"
        ? "mutate"
        : "destructive";
    case PREMIERE_METHODS.EDIT_CLIPS:
      return action === undefined ||
        action === "trim" ||
        action === "move" ||
        action === "set_enabled"
        ? "mutate"
        : "destructive";
    case PREMIERE_METHODS.CHECKPOINT_SEQUENCE:
      return action === undefined || action === "create" ? "mutate" : "destructive";
    case PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION:
      return action === undefined || action === "apply" || action === "set"
        ? "mutate"
        : "destructive";
    case PREMIERE_METHODS.PLACE_MOGRT:
      return "mutate";
    case PREMIERE_METHODS.BATCH_EXECUTE: {
      if (typeof params === "object" && params !== null && "steps" in params) {
        const steps = (params as { steps?: unknown }).steps;
        if (Array.isArray(steps)) {
          for (const step of steps) {
            if (typeof step !== "object" || step === null) {
              continue;
            }
            const stepMethod = (step as { method?: unknown }).method;
            const stepParams = (step as { params?: unknown }).params;
            if (typeof stepMethod !== "string") {
              continue;
            }
            // Fail closed on nested batch_execute (also rejected by Zod + host) without recursing
            if (stepMethod === PREMIERE_METHODS.BATCH_EXECUTE) {
              return "destructive";
            }
            if (resolvePremiereMethodTier(stepMethod, stepParams) === "destructive") {
              return "destructive";
            }
          }
        }
      }
      return "mutate";
    }
    default:
      return "mutate";
  }
}

function encodeExtendScriptStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  method: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(
      new PulseError("ERR_TIMEOUT", `Premiere Pro call "${method}" was aborted`),
    );
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        reject(
          new PulseError(
            "ERR_TIMEOUT",
            `Premiere Pro call "${method}" timed out after ${timeoutMs}ms`,
          ),
        );
      }
    }, timeoutMs);

    const onAbort = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new PulseError("ERR_TIMEOUT", `Premiere Pro call "${method}" was aborted`));
      }
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          resolve(value);
        }
      },
      (err: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          reject(err);
        }
      },
    );
  });
}

function decodeHostResponse(raw: unknown): unknown {
  if (typeof raw !== "string") {
    throw new PulseError("ERR_HOST_EXECUTION", "Premiere Pro returned a non-string response");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new PulseError("ERR_HOST_EXECUTION", "Premiere Pro returned an empty response");
  }
  if (trimmed === "EvalScript error.") {
    throw new PulseError("ERR_HOST_EXECUTION", "EvalScript error.");
  }

  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new PulseError("ERR_HOST_EXECUTION", "Premiere Pro returned malformed JSON");
  }

  const envelope = HostEnvelopeSchema.safeParse(json);
  if (!envelope.success) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Premiere Pro returned an invalid response envelope",
      { issues: envelope.error.issues },
    );
  }

  if (!envelope.data.ok) {
    const parsedCode = PulseErrorCodeSchema.safeParse(envelope.data.error.code);
    const code = parsedCode.success ? parsedCode.data : "ERR_HOST_EXECUTION";
    throw new PulseError(code, envelope.data.error.message);
  }

  return envelope.data.data;
}

async function resolveDefaultHostJsxPath(): Promise<string> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "..", "cep", "host", "pulse-premiere-host.jsx"),
    path.resolve(currentDir, "..", "dist", "cep", "host", "pulse-premiere-host.jsx"),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return candidates[0]!;
}

/**
 * CEP ExtendScript host adapter for Adobe Premiere Pro 2025 (v25.x).
 * Bootstraps the compiled ES3 host once via `$.evalFile` guarded by SHA-256 hash
 * and enforces a non-wedging `evalScriptBusy` lock across timeouts.
 */
export class PremiereCepHostAdapter implements HostAdapter {
  private readonly evalScript: EvalScriptFn;
  private readonly configuredHostJsxPath?: string;
  private readonly configuredHostHash?: string;
  private readonly tempDir: string;
  private readonly visionHandoffDir: string;
  private readonly evalTimeoutMs: number;
  private readonly batchEvalTimeoutMs: number;
  private readonly captureTimeoutMs: number;
  private readonly captureClipTimeoutMs: number;
  private readonly defaultPreviewPresetPath?: string | null;
  private readonly previewDir: string;
  private readonly qaAnalyzer?: (filePath: string) => Promise<CaptureClipQaSummary | undefined>;
  private readonly localAssetScanOptions?: LocalAssetScanOptions;
  private evalScriptBusy = false;
  private resolvedHostMeta?: { jsxPath: string; hash: string };
  private hostMetaPromise?: Promise<{ jsxPath: string; hash: string }>;

  constructor(options: PremiereCepHostAdapterOptions) {
    this.evalScript = options.evalScript;
    this.configuredHostJsxPath = options.hostJsxPath;
    this.configuredHostHash = options.hostHash;
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.visionHandoffDir = options.visionHandoffDir ?? getDefaultVisionHandoffDir();
    this.evalTimeoutMs = options.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;
    this.batchEvalTimeoutMs =
      options.batchEvalTimeoutMs ?? Math.max(this.evalTimeoutMs, DEFAULT_BATCH_EVAL_TIMEOUT_MS);
    this.captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
    this.captureClipTimeoutMs = options.captureClipTimeoutMs ?? DEFAULT_CAPTURE_CLIP_TIMEOUT_MS;
    this.defaultPreviewPresetPath = options.defaultPreviewPresetPath;
    this.previewDir = options.previewDir ?? path.join(this.tempDir, "pulse-premiere-previews");
    this.qaAnalyzer = options.qaAnalyzer;
    this.localAssetScanOptions = options.localAssetScanOptions;
  }

  resolveMethodTier(method: string, params?: unknown): PermissionTier {
    return resolvePremiereMethodTier(method, params);
  }

  async getCapabilities(): Promise<HostCapabilities> {
    const health = await this.execute<Record<string, never>, { appVersion: string }>(
      PREMIERE_METHODS.HEALTH_CHECK,
      {},
      {
        requestId: "capabilities",
        clientId: "internal",
        tier: "read",
      },
    );

    return {
      app: "premiere",
      hostVersion: health.appVersion,
      adapterKind: "cep-es3",
      supportsAtomicUndoGroup: false,
      supportsSequenceSnapshot: true,
      canEnumerateInstalledEffects: true,
      canCaptureFrame: true,
    };
  }

  async execute<TParams, TResult>(
    method: string,
    params: TParams,
    ctx: ExecutionContext,
  ): Promise<TResult> {
    const contract = Object.prototype.hasOwnProperty.call(METHOD_CONTRACTS, method)
      ? METHOD_CONTRACTS[method]
      : undefined;
    if (!contract) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unknown Premiere Pro method: ${method}`);
    }

    const inputParams =
      params === undefined && contract.allowUndefinedParams ? {} : (params as unknown);

    assertNoNulBytes(method);
    assertNoNulBytes(inputParams);

    const requiredTier = this.resolveMethodTier(method, inputParams);
    if (TIER_RANK[ctx.tier] < TIER_RANK[requiredTier]) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Method "${method}" requires "${requiredTier}" tier (got "${ctx.tier}")`,
      );
    }

    const parsedParams = contract.paramsSchema.safeParse(inputParams);
    if (!parsedParams.success) {
      throw new PulseError("ERR_INVALID_PARAMS", `Invalid parameters for ${method}`, {
        issues: parsedParams.error.issues,
      });
    }

    if (method === PREMIERE_METHODS.CAPTURE_FRAME) {
      return (await this.executeCaptureFrame(
        parsedParams.data as z.infer<typeof PremiereCaptureFrameParamsSchema>,
        ctx,
      )) as TResult;
    }

    if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
      return (await this.executeCaptureClip(
        parsedParams.data as z.infer<typeof PremiereCaptureClipParamsSchema>,
        ctx,
      )) as TResult;
    }

    if (method === PREMIERE_METHODS.LIST_INSTALLED_ASSETS) {
      return (await this.executeListInstalledAssets(
        parsedParams.data as z.infer<typeof PremiereListInstalledAssetsParamsSchema>,
        ctx,
      )) as TResult;
    }

    const timeoutMs =
      method === PREMIERE_METHODS.BATCH_EXECUTE ? this.batchEvalTimeoutMs : this.evalTimeoutMs;
    const rawData = await this.invokeHost(method, parsedParams.data, timeoutMs, ctx.signal);
    const parsedResult = contract.resultSchema.safeParse(rawData);
    if (!parsedResult.success) {
      throw new PulseError("ERR_HOST_EXECUTION", `Invalid result payload returned by ${method}`, {
        issues: parsedResult.error.issues,
      });
    }

    return parsedResult.data as TResult;
  }

  private async getHostBootstrapMeta(): Promise<{ jsxPath: string; hash: string }> {
    if (this.resolvedHostMeta) {
      return this.resolvedHostMeta;
    }
    if (this.hostMetaPromise) {
      return this.hostMetaPromise;
    }

    this.hostMetaPromise = (async () => {
      const jsxPath = this.configuredHostJsxPath ?? (await resolveDefaultHostJsxPath());
      let hash = this.configuredHostHash;
      if (!hash) {
        try {
          const content = await fs.readFile(jsxPath, "utf8");
          const match = /__PULSE_PREMIERE_HOST_HASH\s*=\s*"([a-f0-9]{64})"/.exec(content);
          hash = match?.[1] ?? createHash("sha256").update(content, "utf8").digest("hex");
        } catch (err) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Premiere host bundle not found at ${jsxPath}`,
            undefined,
            { cause: err },
          );
        }
      }

      assertNoNulBytes(jsxPath);
      assertNoNulBytes(hash);
      this.resolvedHostMeta = { jsxPath, hash };
      return this.resolvedHostMeta;
    })();

    try {
      return await this.hostMetaPromise;
    } finally {
      this.hostMetaPromise = undefined;
    }
  }

  private async executeCaptureFrame(
    params: z.infer<typeof PremiereCaptureFrameParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<z.infer<typeof PremiereCaptureFrameResultSchema>> {
    if (params.format !== "png") {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Unsupported frame capture format "${params.format}"; only "png" is supported`,
      );
    }
    if (ctx.signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", "Host execution aborted");
    }

    const deadlineMs = Date.now() + this.captureTimeoutMs;
    await fs.mkdir(this.tempDir, { recursive: true });
    // Dot-free basename because Premiere QE exportFramePNG appends ".png" at first dot
    const outputStem = path.join(this.tempDir, `pulseframe_${randomUUID().replace(/-/g, "")}`);
    const expectedPngPath = `${outputStem}.png`;

    try {
      const remainingForEval = Math.max(1, deadlineMs - Date.now());
      const rawData = await this.invokeHost(
        PREMIERE_METHODS.CAPTURE_FRAME,
        {
          sequenceId: params.sequenceId,
          timeSec: params.timeSec,
          outputStem,
        },
        remainingForEval,
        ctx.signal,
      );

      const parsedHost = RawCaptureFrameHostResultSchema.safeParse(rawData);
      if (!parsedHost.success) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Invalid result payload returned by ${PREMIERE_METHODS.CAPTURE_FRAME}`,
          { issues: parsedHost.error.issues },
        );
      }

      const rawBytes = await waitForCapturedPng(expectedPngPath, deadlineMs, ctx.signal);
      const bytes = compositePngOverBackground(rawBytes, [0, 0, 0]);

      let finalResult: Record<string, unknown>;
      if (params.transferMode === "file") {
        const handoff = await writeVisionHandoffFile(bytes, {
          handoffDir: this.visionHandoffDir,
          extension: "png",
          sweepStale: true,
        });
        finalResult = {
          mimeType: "image/png" as const,
          framePath: handoff.framePath,
          sha256: handoff.sha256,
          width: parsedHost.data.width,
          height: parsedHost.data.height,
          timeSec: parsedHost.data.timeSec,
          timecode: parsedHost.data.timecode,
          sequenceName: parsedHost.data.sequenceName,
          byteLength: handoff.byteLength,
        };
      } else {
        finalResult = {
          mimeType: "image/png" as const,
          base64: bytes.toString("base64"),
          width: parsedHost.data.width,
          height: parsedHost.data.height,
          timeSec: parsedHost.data.timeSec,
          timecode: parsedHost.data.timecode,
          sequenceName: parsedHost.data.sequenceName,
          byteLength: bytes.byteLength,
        };
      }

      const validated = PremiereCaptureFrameResultSchema.safeParse(finalResult);
      if (!validated.success) {
        throw new PulseError("ERR_HOST_EXECUTION", "Captured frame result failed validation", {
          issues: validated.error.issues,
        });
      }

      return validated.data;
    } finally {
      await fs.unlink(expectedPngPath).catch(() => undefined);
    }
  }

  private async resolveCaptureClipPresetPath(explicitPresetPath?: string): Promise<string | null> {
    if (explicitPresetPath) {
      return explicitPresetPath;
    }
    if (this.defaultPreviewPresetPath !== undefined) {
      if (!this.defaultPreviewPresetPath) {
        return null;
      }
      try {
        await fs.access(this.defaultPreviewPresetPath);
        return this.defaultPreviewPresetPath;
      } catch {
        return null;
      }
    }
    return await discoverDefaultH264PresetPath();
  }

  private async buildFilmstrip(
    sequenceId: string | undefined,
    startSec: number,
    endSec: number,
    filmstripCount: number,
    ctx: ExecutionContext,
  ): Promise<{
    filmstrip: CaptureClipFilmstrip;
    sequenceName: string;
    width: number;
    height: number;
  }> {
    const times = computeFilmstripTimes(startSec, endSec, filmstripCount);
    const frames: Array<{ png: Buffer; timeSec: number }> = [];
    let sequenceName = "Untitled";
    let width = 1920;
    let height = 1080;

    for (const timeSec of times) {
      const captured = await this.executeCaptureFrame(
        {
          sequenceId,
          timeSec,
          format: "png",
          transferMode: "inline",
        },
        ctx,
      );
      if (!captured.base64) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          "Captured filmstrip frame response missing inline PNG data",
        );
      }
      sequenceName = captured.sequenceName;
      width = captured.width;
      height = captured.height;
      frames.push({
        png: Buffer.from(captured.base64, "base64"),
        timeSec: captured.timeSec,
      });
    }

    const stitched = stitchPngFilmstrip(frames);
    return {
      filmstrip: {
        mimeType: "image/png",
        base64: stitched.png.toString("base64"),
        width: stitched.width,
        height: stitched.height,
        times: frames.map((f) => f.timeSec),
        byteLength: stitched.png.byteLength,
      },
      sequenceName,
      width,
      height,
    };
  }

  private async resolveFallbackRange(
    params: z.infer<typeof PremiereCaptureClipParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<{ startSec: number; endSec: number }> {
    if (params.startSec !== undefined && params.endSec !== undefined) {
      return { startSec: params.startSec, endSec: params.endSec };
    }

    let playheadSec = 0;
    let seqDurationSec = 0;
    try {
      const rawTimeline = await this.invokeHost(
        PREMIERE_METHODS.GET_TIMELINE_STATE,
        {
          ...(params.sequenceId ? { sequenceId: params.sequenceId } : {}),
          includeMarkers: false,
          includeEffects: false,
        },
        this.evalTimeoutMs,
        ctx.signal,
      );
      const parsed = PremiereGetTimelineStateResultSchema.safeParse(rawTimeline);
      if (parsed.success) {
        playheadSec = parsed.data.playheadSec;
        seqDurationSec = parsed.data.sequence.durationSec;
      }
    } catch {
      // Fall back to requested defaults if timeline introspection is unavailable
    }

    const dur = Math.min(30, params.durationSec);
    let startSec: number;
    let endSec: number;
    if (params.startSec !== undefined) {
      startSec = params.startSec;
      endSec = startSec + dur;
    } else if (params.endSec !== undefined) {
      endSec = params.endSec;
      startSec = Math.max(0, endSec - dur);
    } else {
      startSec = Math.max(0, playheadSec);
      endSec = startSec + dur;
    }

    if (seqDurationSec > 0) {
      if (startSec > seqDurationSec) {
        startSec = Math.max(0, seqDurationSec - dur);
      }
      if (endSec > seqDurationSec) {
        endSec = seqDurationSec;
      }
      if (endSec <= startSec) {
        startSec = Math.max(0, seqDurationSec - dur);
        endSec = seqDurationSec;
      }
    }

    return { startSec, endSec };
  }

  private async executeCaptureClip(
    params: z.infer<typeof PremiereCaptureClipParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<z.infer<typeof PremiereCaptureClipResultSchema>> {
    if (ctx.signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", "Host execution aborted");
    }

    const warnings: string[] = [];
    const hasCustomOutputPath = Boolean(params.outputPath);
    const targetOutputPath = params.outputPath
      ? path.resolve(params.outputPath)
      : path.join(this.previewDir, `pulse_clip_${Date.now()}_${randomUUID().slice(0, 8)}.mp4`);
    await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });
    let preExistingCustomOutput = false;
    if (hasCustomOutputPath) {
      try {
        await fs.stat(targetOutputPath);
        preExistingCustomOutput = true;
      } catch {
        preExistingCustomOutput = false;
      }
    }

    const presetPath = await this.resolveCaptureClipPresetPath(params.presetPath);
    let knownWindow: { startSec: number; endSec: number } | null = null;
    let exportFailureMessage: string | null = null;

    if (!presetPath) {
      exportFailureMessage =
        "No Premiere Pro H.264 export preset (.epr) found for direct MP4 preview capture";
      warnings.push(exportFailureMessage);
    } else {
      try {
        const rawHost = await this.invokeHost(
          PREMIERE_METHODS.CAPTURE_CLIP,
          {
            sequenceId: params.sequenceId,
            startSec: params.startSec,
            endSec: params.endSec,
            durationSec: params.durationSec,
            outputPath: targetOutputPath,
            presetPath,
          },
          this.captureClipTimeoutMs,
          ctx.signal,
        );

        const parsedHost = RawCaptureClipHostResultSchema.safeParse(rawHost);
        if (!parsedHost.success) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Invalid result payload returned by ${PREMIERE_METHODS.CAPTURE_CLIP}`,
            { issues: parsedHost.error.issues },
          );
        }

        const hostData = parsedHost.data;
        knownWindow = { startSec: hostData.startSec, endSec: hostData.endSec };
        warnings.push(...hostData.warnings);

        if (!hostData.exported) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            "Premiere Pro seq.exportAsMediaDirect() returned false",
          );
        }

        let statSize = 0;
        try {
          const stat = await fs.stat(targetOutputPath);
          statSize = stat.size;
        } catch {
          statSize = 0;
        }

        if (statSize <= 0) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Captured clip MP4 file is missing or empty at ${targetOutputPath}`,
          );
        }

        await prunePreviewDirectory(this.previewDir, targetOutputPath);

        let qa: CaptureClipQaSummary | undefined;
        try {
          qa = this.qaAnalyzer
            ? await this.qaAnalyzer(targetOutputPath)
            : await runDefaultClipQa(targetOutputPath);
        } catch (qaErr) {
          if (qaErr instanceof PulseError && qaErr.code === "ERR_DEPENDENCY_MISSING") {
            warnings.push(
              `FFmpeg/FFprobe unavailable; skipped automated clip QA (${qaErr.message})`,
            );
          } else {
            const msg = qaErr instanceof Error ? qaErr.message : String(qaErr);
            warnings.push(`Clip QA skipped: ${msg}`);
          }
        }

        let filmstrip: CaptureClipFilmstrip | undefined;
        if (params.includeFilmstrip) {
          try {
            const built = await this.buildFilmstrip(
              params.sequenceId,
              hostData.startSec,
              hostData.endSec,
              params.filmstripCount,
              ctx,
            );
            filmstrip = built.filmstrip;
          } catch (fsErr) {
            const msg = fsErr instanceof Error ? fsErr.message : String(fsErr);
            warnings.push(`Optional filmstrip capture skipped: ${msg}`);
          }
        }

        const validated = PremiereCaptureClipResultSchema.safeParse({
          sequenceName: hostData.sequenceName,
          mode: "mp4",
          startSec: hostData.startSec,
          endSec: hostData.endSec,
          durationSec: hostData.durationSec,
          width: hostData.width,
          height: hostData.height,
          clipPath: targetOutputPath,
          mimeType: "video/mp4",
          byteLength: statSize,
          ...(filmstrip ? { filmstrip } : {}),
          ...(qa ? { qa } : {}),
          warnings,
        });
        if (!validated.success) {
          throw new PulseError("ERR_HOST_EXECUTION", "Captured clip result failed validation", {
            issues: validated.error.issues,
          });
        }
        return validated.data;
      } catch (err) {
        // Review Focus #1: Always remove any partial/corrupt temp .mp4 on export failure,
        // but preserve a pre-existing caller-supplied outputPath if invokeHost rejected
        // before exportAsMediaDirect could run.
        const isPreInvocationRejection =
          err instanceof PulseError &&
          (err.code === "ERR_INVALID_PARAMS" ||
            err.code === "ERR_DEPENDENCY_MISSING" ||
            (err.code === "ERR_HOST_EXECUTION" && err.message === HOST_BUSY_ERROR_MESSAGE));
        if (!(preExistingCustomOutput && isPreInvocationRejection)) {
          await fs.unlink(targetOutputPath).catch(() => undefined);
        }
        if (ctx.signal?.aborted) {
          throw err;
        }
        exportFailureMessage = err instanceof Error ? err.message : String(err);
        warnings.push(`MP4 preview export failed; ${exportFailureMessage}`);
      }
    }

    if (!params.allowFilmstripFallback) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        exportFailureMessage ?? "Failed to capture preview clip MP4",
      );
    }

    const window = knownWindow ?? (await this.resolveFallbackRange(params, ctx));
    const built = await this.buildFilmstrip(
      params.sequenceId,
      window.startSec,
      window.endSec,
      params.filmstripCount,
      ctx,
    );

    const validatedFallback = PremiereCaptureClipResultSchema.safeParse({
      sequenceName: built.sequenceName,
      mode: "filmstrip_fallback",
      startSec: window.startSec,
      endSec: window.endSec,
      durationSec: Math.max(0, window.endSec - window.startSec),
      width: built.width,
      height: built.height,
      clipPath: null,
      mimeType: "image/png",
      byteLength: built.filmstrip.byteLength,
      filmstrip: built.filmstrip,
      warnings,
    });
    if (!validatedFallback.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Filmstrip fallback capture result failed validation",
        { issues: validatedFallback.error.issues },
      );
    }
    return validatedFallback.data;
  }

  private async executeListInstalledAssets(
    params: z.infer<typeof PremiereListInstalledAssetsParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<z.infer<typeof PremiereListInstalledAssetsResultSchema>> {
    const kindFilter = params.kinds ? new Set(params.kinds) : null;
    const needQe =
      !kindFilter ||
      kindFilter.has("video_effect") ||
      kindFilter.has("audio_effect") ||
      kindFilter.has("video_transition") ||
      kindFilter.has("audio_transition");
    const needMogrt = !kindFilter || kindFilter.has("mogrt");
    const needLuts = !kindFilter || kindFilter.has("lut");
    const needPresets = !kindFilter || kindFilter.has("preset");

    const assets: PremiereInstalledAsset[] = [];
    const warnings: string[] = [];

    if (needQe) {
      const rawHost = await this.invokeHost(
        PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
        {},
        this.evalTimeoutMs,
        ctx.signal,
      );
      const parsedHost = RawListInstalledEffectsHostResultSchema.safeParse(rawHost);
      if (!parsedHost.success) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Invalid result payload returned by ${PREMIERE_METHODS.LIST_INSTALLED_ASSETS}`,
          { issues: parsedHost.error.issues },
        );
      }

      warnings.push(...parsedHost.data.warnings);

      for (const name of parsedHost.data.videoEffects) {
        if (name.trim().length > 0) {
          assets.push({
            kind: "video_effect",
            name,
            matchName: name,
            category: "Video Effects",
            source: "qe",
            readOnly: false,
          });
        }
      }
      for (const name of parsedHost.data.audioEffects) {
        if (name.trim().length > 0) {
          assets.push({
            kind: "audio_effect",
            name,
            matchName: name,
            category: "Audio Effects",
            source: "qe",
            readOnly: false,
          });
        }
      }
      for (const name of parsedHost.data.videoTransitions) {
        if (name.trim().length > 0) {
          assets.push({
            kind: "video_transition",
            name,
            matchName: name,
            category: "Video Transitions",
            source: "qe",
            readOnly: false,
          });
        }
      }
      for (const name of parsedHost.data.audioTransitions) {
        if (name.trim().length > 0) {
          assets.push({
            kind: "audio_transition",
            name,
            matchName: name,
            category: "Audio Transitions",
            source: "qe",
            readOnly: false,
          });
        }
      }
    }

    if (needMogrt || needLuts || needPresets) {
      const localScan = await scanLocalPremiereAssets({
        ...this.localAssetScanOptions,
        includeMogrt: (this.localAssetScanOptions?.includeMogrt ?? true) && needMogrt,
        includeLuts: (this.localAssetScanOptions?.includeLuts ?? true) && needLuts,
        includePresets: (this.localAssetScanOptions?.includePresets ?? true) && needPresets,
        includeMogrtControls: params.includeMogrtControls,
      });
      assets.push(...localScan.assets);
      warnings.push(...localScan.warnings);
    }

    const searchQuery = params.search?.trim().toLowerCase() ?? "";
    const filtered = assets.filter((asset) => {
      if (kindFilter && !kindFilter.has(asset.kind)) {
        return false;
      }
      if (searchQuery.length > 0) {
        const haystack = [asset.name, asset.matchName ?? "", asset.category ?? "", asset.path ?? ""]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchQuery)) {
          return false;
        }
      }
      return true;
    });

    const totalCount = filtered.length;
    const limitedAssets =
      params.maxResults !== undefined ? filtered.slice(0, params.maxResults) : filtered;

    const validated = PremiereListInstalledAssetsResultSchema.safeParse({
      assets: limitedAssets,
      totalCount,
      warnings,
    });
    if (!validated.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Installed assets result failed validation for ${PREMIERE_METHODS.LIST_INSTALLED_ASSETS}`,
        { issues: validated.error.issues },
      );
    }

    return validated.data;
  }

  private async invokeHost(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", "Host execution aborted");
    }

    // Non-wedging lock: reject immediately while a prior native PlugPlug callback is still pending
    if (this.evalScriptBusy) {
      throw new PulseError("ERR_HOST_EXECUTION", HOST_BUSY_ERROR_MESSAGE);
    }

    const { jsxPath, hash } = await this.getHostBootstrapMeta();
    if (signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", "Host execution aborted");
    }
    // Re-check synchronously after async bootstrap load to eliminate TOCTOU race
    if (this.evalScriptBusy) {
      throw new PulseError("ERR_HOST_EXECUTION", HOST_BUSY_ERROR_MESSAGE);
    }

    const payloadJson = JSON.stringify({ method, params });
    assertNoNulBytes(payloadJson);

    const script =
      `(function(){` +
      `if(typeof __PULSE_PREMIERE_HOST_HASH==="undefined"||__PULSE_PREMIERE_HOST_HASH!==${encodeExtendScriptStringLiteral(hash)}){` +
      `$.evalFile(${encodeExtendScriptStringLiteral(jsxPath)});` +
      `}` +
      `return __pulsePremiereDispatch(${encodeExtendScriptStringLiteral(payloadJson)});` +
      `})()`;

    this.evalScriptBusy = true;

    let nativePromise: Promise<string>;
    try {
      nativePromise = this.evalScript(script);
    } catch (syncErr) {
      setTimeout(() => {
        this.evalScriptBusy = false;
      }, 0);
      throw syncErr;
    }

    // Defer post-callback continuation via setTimeout(..., 0) so Node I/O never runs synchronously
    // inside the PlugPlug callback stack, and ONLY release evalScriptBusy when nativePromise settles.
    const deferredPromise = new Promise<string>((resolve, reject) => {
      nativePromise.then(
        (value) => {
          setTimeout(() => {
            this.evalScriptBusy = false;
            resolve(value);
          }, 0);
        },
        (err: unknown) => {
          setTimeout(() => {
            this.evalScriptBusy = false;
            reject(err);
          }, 0);
        },
      );
    });
    // Prevent unhandled rejection if nativePromise settles after raceTimeout already rejected
    deferredPromise.catch(() => undefined);

    const rawResponse = await raceTimeout(deferredPromise, timeoutMs, method, signal);
    return decodeHostResponse(rawResponse);
  }
}
