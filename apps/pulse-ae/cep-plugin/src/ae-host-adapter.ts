import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FfmpegRunner,
  MediaProber,
  analyzeLoudness,
  compositePngOverBackground,
  parseRationalFrameRate,
} from "@pulse/media-engine";
import {
  AE_METHODS,
  AeAddLayerParamsSchema,
  AeAddLayerResultSchema,
  AeApplyEffectParamsSchema,
  AeApplyEffectResultSchema,
  AeBatchExecuteParamsSchema,
  AeBatchExecuteResultSchema,
  AeCaptureClipParamsSchema,
  AeCaptureClipResultSchema,
  AeCaptureFrameParamsSchema,
  AeCaptureFrameResultSchema,
  AeCompDetailResultSchema,
  AeCreateCompParamsSchema,
  AeCreateCompResultSchema,
  AeEssentialGraphicsParamsSchema,
  AeEssentialGraphicsResultSchema,
  AeGetCompDetailParamsSchema,
  AeGetEditContextParamsSchema,
  AeGetEditContextResultSchema,
  AeGetLayerPropertiesParamsSchema,
  AeGetLiveContextParamsSchema,
  AeGetLiveContextResultSchema,
  AeHealthCheckResultSchema,
  AeLayerPropertiesResultSchema,
  AeLayoutParamsSchema,
  AeLayoutResultSchema,
  AeListEffectsParamsSchema,
  AeListEffectsResultSchema,
  AeListFontsParamsSchema,
  AeListFontsResultSchema,
  AeMaskAndMatteParamsSchema,
  AeMaskAndMatteResultSchema,
  AeModifyLayerParamsSchema,
  AeModifyLayerResultSchema,
  AeOverlayProbeResultSchema,
  AePrecomposeParamsSchema,
  AePrecomposeResultSchema,
  AeProjectStateSchema,
  AeRenderOverlayParamsSchema,
  AeRenderOverlayResultSchema,
  AeSampleCompParamsSchema,
  AeSampleCompResultSchema,
  AeScene3dParamsSchema,
  AeScene3dResultSchema,
  AeSetPropertyParamsSchema,
  AeSetPropertyResultSchema,
  AeShapeOpsParamsSchema,
  AeShapeOpsResultSchema,
  AeStyleTextParamsSchema,
  AeStyleTextResultSchema,
  AeTextAnimateParamsSchema,
  AeTextAnimateResultSchema,
  AeUndoLastResultSchema,
  PulseError,
  PulseErrorCodeSchema,
  type AeOverlayProbeResult,
  type CaptureClipFilmstrip,
  type CaptureClipQaSummary,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type PermissionTier,
} from "@pulse/protocol";
import { getDefaultVisionHandoffDir, writeVisionHandoffFile } from "@pulse/security";
import { z } from "zod";
import { findAerenderBinary, runAerenderClip } from "./aerender-runner.js";
import { patchMogrtPosterPng } from "./mogrt-thumbnail.js";
import { downsamplePngBuffer, stitchPngContactSheet } from "./png-contact-sheet.js";

export type EvalScriptFn = (script: string) => Promise<string>;

export interface AeCepHostAdapterOptions {
  evalScript: EvalScriptFn;
  tempDir?: string;
  visionHandoffDir?: string;
  evalTimeoutMs?: number;
  batchEvalTimeoutMs?: number;
  captureTimeoutMs?: number;
  aerenderPath?: string;
  captureClipTimeoutMs?: number;
  renderOverlayTimeoutMs?: number;
  previewDir?: string;
  aerenderRunner?: typeof runAerenderClip;
  findAerenderImpl?: typeof findAerenderBinary;
  qaAnalyzer?: (filePath: string) => Promise<CaptureClipQaSummary | undefined>;
  overlayProber?: (filePath: string) => Promise<AeOverlayProbeResult | undefined>;
  onWarning?: (message: string) => void;
}

export interface DuplicateFrameHashSummary {
  duplicateCount: number;
  distinctTimestamps: number;
  allIdentical: boolean;
}

const STALE_FRAMEBUFFER_WARNING =
  "AE returned identical frame bytes across distinct timestamps (possible static comp or stale framebuffer)";

/**
 * Checks whether distinct sample timestamps in a multi-frame capture batch
 * produced identical PNG bytes (SHA-256).
 */
export function detectDuplicateFrameHashes(
  frames: ReadonlyArray<{ timeSec: number; png: Buffer }>,
): DuplicateFrameHashSummary {
  const hashByTimestamp = new Map<number, string>();
  for (const frame of frames) {
    if (!hashByTimestamp.has(frame.timeSec)) {
      const digest = createHash("sha256").update(frame.png).digest("hex");
      hashByTimestamp.set(frame.timeSec, digest);
    }
  }
  const distinctTimestamps = hashByTimestamp.size;
  if (distinctTimestamps < 2) {
    return {
      duplicateCount: 0,
      distinctTimestamps,
      allIdentical: false,
    };
  }
  const uniqueHashes = new Set<string>(hashByTimestamp.values());
  const duplicateCount = distinctTimestamps - uniqueHashes.size;
  return {
    duplicateCount,
    distinctTimestamps,
    allIdentical: uniqueHashes.size === 1,
  };
}

const DEFAULT_EVAL_TIMEOUT_MS = 15_000;
const DEFAULT_BATCH_EVAL_TIMEOUT_MS = 75_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 30_000;
const DEFAULT_CAPTURE_CLIP_TIMEOUT_MS = 90_000;
const DEFAULT_RENDER_OVERLAY_TIMEOUT_MS = 120_000;
const OVERLAY_PROBE_TIMEOUT_MS = 30_000;
const ALPHA_PIX_FMT_RE = /^(?:yuva|rgba|argb|bgra|abgr|gbra|gbrap|ya\d|pal8)/i;
const TEMPLATE_UNAVAILABLE_RE =
  /(?:(?:output\s*module|omtemplate|template|prores|codec).{0,60}(?:not\s+found|no\s+such|cannot\s+find|unavailable|unsupported|invalid|unknown|missing)|(?:no|missing|invalid|unknown|cannot\s+find|could\s+not\s+find)\s+(?:output\s*module|omtemplate|template|prores|codec))/i;
const MAX_PREVIEW_FILES = 20;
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

function sleepAbortable(ms: number, method: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new PulseError("ERR_TIMEOUT", `After Effects call "${method}" was aborted`),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new PulseError("ERR_TIMEOUT", `After Effects call "${method}" was aborted`));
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
        `After Effects call "${AE_METHODS.CAPTURE_FRAME}" was aborted`,
      );
    }

    try {
      const bytes = await fs.readFile(tempPath);
      if (bytes.byteLength === 0) {
        lastState = "empty";
      } else if (hasPngSignature(bytes) && !hasPngIendTrailer(bytes)) {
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
      AE_METHODS.CAPTURE_FRAME,
      signal,
    );
  }
}

const EmptyObjectSchema = z.object({});

const RawCaptureFrameHostResultSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  time: z.number().finite(),
  compName: z.string(),
});

const RawProbeTemplatesHostResultSchema = z.object({
  compName: z.string().min(1),
  outputModuleTemplates: z.array(z.string()),
});

const RawPreflightRenderHostResultSchema = z.object({
  compName: z.string(),
  missingFootage: z.array(
    z.object({
      layerName: z.string(),
      itemName: z.string().optional(),
      path: z.string().optional(),
    }),
  ),
  rqCollisions: z.array(
    z.object({
      rqIndex: z.number().int().positive().optional(),
      status: z.number().nullable().optional(),
      outputModuleIndex: z.number().int().positive().optional(),
      outputPath: z.string(),
    }),
  ),
});

const RawExportMogrtHostResultSchema = z.object({
  compName: z.string().min(1),
  outputPath: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().finite().positive(),
  durationSec: z.number().finite().nonnegative(),
  exported: z.literal(true),
  templateName: z.string().optional(),
  warnings: z.array(z.string()).optional(),
});

const RawRenderPreviewClipHostResultSchema = z.object({
  compName: z.string().min(1),
  outputPath: z.string().min(1),
  outputModuleTemplate: z.string().min(1).optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  startSec: z.number().finite().nonnegative(),
  durationSec: z.number().finite().positive(),
  rendered: z.literal(true),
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
  tier: PermissionTier;
  allowUndefinedParams?: boolean;
}

const METHOD_CONTRACTS: Record<string, MethodContract> = {
  [AE_METHODS.HEALTH_CHECK]: {
    paramsSchema: EmptyObjectSchema,
    resultSchema: AeHealthCheckResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_PROJECT_STATE]: {
    paramsSchema: EmptyObjectSchema,
    resultSchema: AeProjectStateSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.LIST_EFFECTS]: {
    paramsSchema: AeListEffectsParamsSchema,
    resultSchema: AeListEffectsResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.LIST_FONTS]: {
    paramsSchema: AeListFontsParamsSchema,
    resultSchema: AeListFontsResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.SAMPLE_COMP]: {
    paramsSchema: AeSampleCompParamsSchema,
    resultSchema: AeSampleCompResultSchema,
    tier: "read",
  },
  [AE_METHODS.GET_COMP_DETAIL]: {
    paramsSchema: AeGetCompDetailParamsSchema,
    resultSchema: AeCompDetailResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_LAYER_PROPERTIES]: {
    paramsSchema: AeGetLayerPropertiesParamsSchema,
    resultSchema: AeLayerPropertiesResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_LIVE_CONTEXT]: {
    paramsSchema: AeGetLiveContextParamsSchema,
    resultSchema: AeGetLiveContextResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_EDIT_CONTEXT]: {
    paramsSchema: AeGetEditContextParamsSchema,
    resultSchema: AeGetEditContextResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.CAPTURE_CLIP]: {
    paramsSchema: AeCaptureClipParamsSchema,
    resultSchema: AeCaptureClipResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.RENDER_OVERLAY]: {
    paramsSchema: AeRenderOverlayParamsSchema,
    resultSchema: AeRenderOverlayResultSchema,
    tier: "mutate",
    allowUndefinedParams: true,
  },
  [AE_METHODS.ESSENTIAL_GRAPHICS]: {
    paramsSchema: AeEssentialGraphicsParamsSchema,
    resultSchema: AeEssentialGraphicsResultSchema,
    tier: "mutate",
    allowUndefinedParams: true,
  },
  [AE_METHODS.LAYOUT]: {
    paramsSchema: AeLayoutParamsSchema,
    resultSchema: AeLayoutResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.SHAPE_OPS]: {
    paramsSchema: AeShapeOpsParamsSchema,
    resultSchema: AeShapeOpsResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.SCENE_3D]: {
    paramsSchema: AeScene3dParamsSchema,
    resultSchema: AeScene3dResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.CREATE_COMP]: {
    paramsSchema: AeCreateCompParamsSchema,
    resultSchema: AeCreateCompResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.ADD_LAYER]: {
    paramsSchema: AeAddLayerParamsSchema,
    resultSchema: AeAddLayerResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.APPLY_EFFECT]: {
    paramsSchema: AeApplyEffectParamsSchema,
    resultSchema: AeApplyEffectResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.SET_PROPERTY]: {
    paramsSchema: AeSetPropertyParamsSchema,
    resultSchema: AeSetPropertyResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.UNDO_LAST]: {
    paramsSchema: EmptyObjectSchema,
    resultSchema: AeUndoLastResultSchema,
    tier: "mutate",
    allowUndefinedParams: true,
  },
  [AE_METHODS.CAPTURE_FRAME]: {
    paramsSchema: AeCaptureFrameParamsSchema,
    resultSchema: RawCaptureFrameHostResultSchema,
    tier: "read",
    allowUndefinedParams: true,
  },
  [AE_METHODS.MODIFY_LAYER]: {
    paramsSchema: AeModifyLayerParamsSchema,
    resultSchema: AeModifyLayerResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.PRECOMPOSE]: {
    paramsSchema: AePrecomposeParamsSchema,
    resultSchema: AePrecomposeResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.STYLE_TEXT]: {
    paramsSchema: AeStyleTextParamsSchema,
    resultSchema: AeStyleTextResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.TEXT_ANIMATE]: {
    paramsSchema: AeTextAnimateParamsSchema,
    resultSchema: AeTextAnimateResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.MASK_AND_MATTE]: {
    paramsSchema: AeMaskAndMatteParamsSchema,
    resultSchema: AeMaskAndMatteResultSchema,
    tier: "mutate",
  },
  [AE_METHODS.BATCH_EXECUTE]: {
    paramsSchema: AeBatchExecuteParamsSchema,
    resultSchema: AeBatchExecuteResultSchema,
    tier: "mutate",
  },
};

function readOwnField(params: unknown, field: string): unknown {
  if (
    typeof params === "object" &&
    params !== null &&
    Object.prototype.hasOwnProperty.call(params, field)
  ) {
    return (params as Record<string, unknown>)[field];
  }
  return undefined;
}

const SAFE_MODIFY_LAYER_ACTIONS = new Set<unknown>(["update", "reorder", "duplicate"]);
const SAFE_APPLY_EFFECT_ACTIONS = new Set<unknown>(["add", "set", "enable", "disable"]);

/**
 * Returns the canonical server-side permission tier for an After Effects RPC method.
 * Fails closed to `"destructive"` for destructive actions, non-allowlisted / dynamic
 * `$stepId`-referenced actions on `modify_layer` or `apply_effect`, and any
 * `batch_execute` containing destructive or nested-batch steps.
 * Unknown methods default conservatively to `"mutate"`.
 */
export function resolveAeMethodTier(method: string, params?: unknown): PermissionTier {
  if (method === AE_METHODS.ESSENTIAL_GRAPHICS) {
    const rawAction = readOwnField(params, "action");
    if (rawAction === undefined || rawAction === "list") {
      return "read";
    }
    return "mutate";
  }

  if (method === AE_METHODS.LAYOUT) {
    const rawAction = readOwnField(params, "action");
    if (rawAction === "get_bounds") {
      return "read";
    }
    return "mutate";
  }

  if (method === AE_METHODS.SCENE_3D) {
    const rawAction = readOwnField(params, "action");
    if (rawAction === "inspect_scene") {
      return "read";
    }
    return "mutate";
  }

  if (method === AE_METHODS.MODIFY_LAYER) {
    const rawAction = readOwnField(params, "action");
    const rawDelete = readOwnField(params, "delete");
    if (rawDelete !== undefined && rawDelete !== false) {
      return "destructive";
    }
    if (rawAction !== undefined && !SAFE_MODIFY_LAYER_ACTIONS.has(rawAction)) {
      return "destructive";
    }
    return "mutate";
  }

  if (method === AE_METHODS.APPLY_EFFECT) {
    const rawAction = readOwnField(params, "action");
    if (rawAction !== undefined && !SAFE_APPLY_EFFECT_ACTIONS.has(rawAction)) {
      return "destructive";
    }
    return "mutate";
  }

  if (method === AE_METHODS.BATCH_EXECUTE) {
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
          // Fail closed on nested batch_execute without recursing
          if (stepMethod === AE_METHODS.BATCH_EXECUTE) {
            return "destructive";
          }
          if (resolveAeMethodTier(stepMethod, stepParams) === "destructive") {
            return "destructive";
          }
        }
      }
    }
    return "mutate";
  }

  return Object.prototype.hasOwnProperty.call(METHOD_CONTRACTS, method)
    ? METHOD_CONTRACTS[method]!.tier
    : "mutate";
}

/**
 * Encodes a string as a safe ES3 JavaScript string literal, including escaping
 * U+2028 and U+2029 line separators that break ExtendScript parsing.
 */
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
      new PulseError("ERR_TIMEOUT", `After Effects call "${method}" was aborted`),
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
            `After Effects call "${method}" timed out after ${timeoutMs}ms`,
          ),
        );
      }
    }, timeoutMs);

    const onAbort = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new PulseError("ERR_TIMEOUT", `After Effects call "${method}" was aborted`));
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
    throw new PulseError("ERR_HOST_EXECUTION", "After Effects returned a non-string response");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new PulseError("ERR_HOST_EXECUTION", "After Effects returned an empty response");
  }
  if (trimmed === "EvalScript error.") {
    throw new PulseError("ERR_HOST_EXECUTION", "EvalScript error.");
  }

  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new PulseError("ERR_HOST_EXECUTION", "After Effects returned malformed JSON");
  }

  const envelope = HostEnvelopeSchema.safeParse(json);
  if (!envelope.success) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "After Effects returned an invalid response envelope",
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

async function prunePreviewDirectory(previewDir: string, keepPath?: string): Promise<void> {
  try {
    const entries = await fs.readdir(previewDir, { withFileTypes: true });
    const resolvedKeep = keepPath ? path.resolve(keepPath) : null;
    const candidates: Array<{ fullPath: string; mtimeMs: number }> = [];

    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith("pulse_ae_clip_") ||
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
    // Silent or video-only preview: leave audio loudness fields null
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

/**
 * Returns true if an FFprobe `pix_fmt` identifier carries an alpha channel.
 */
export function isAlphaPixelFormat(pixFmt: string | null | undefined): boolean {
  if (typeof pixFmt !== "string" || pixFmt.trim().length === 0) {
    return false;
  }
  return ALPHA_PIX_FMT_RE.test(pixFmt.trim());
}

/**
 * Selects the best After Effects Output Module template name for the requested
 * alpha overlay video format, preferring locale-probed template names when available.
 */
export function selectOverlayOutputModuleTemplate(
  format: "prores4444_alpha" | "png_alpha",
  availableTemplates: readonly string[],
  explicitTemplate?: string,
): string {
  const trimmedExplicit = explicitTemplate?.trim();
  if (trimmedExplicit && trimmedExplicit.length > 0) {
    return trimmedExplicit;
  }

  const patterns =
    format === "prores4444_alpha"
      ? [/prores.*4444.*alpha/i, /4444.*alpha/i, /high quality with alpha/i, /lossless with alpha/i]
      : [/png.*alpha/i, /lossless with alpha/i, /high quality with alpha/i];

  for (const pattern of patterns) {
    const matched = availableTemplates.find((tpl) => pattern.test(tpl));
    if (matched !== undefined) {
      return matched;
    }
  }

  return format === "prores4444_alpha" ? "High Quality with Alpha" : "Lossless with Alpha";
}

interface OverlayFfprobeJson {
  streams?: Array<{
    codec_name?: string;
    pix_fmt?: string;
    width?: number;
    height?: number;
    avg_frame_rate?: string;
    r_frame_rate?: string;
  }>;
  format?: {
    duration?: string | number;
  };
}

/**
 * Probes a rendered overlay video file with `ffprobe` (`shell: false`, `file,pipe` whitelist)
 * to verify alpha pixel format, codec, dimensions, frame rate, and duration.
 */
export async function runDefaultOverlayProbe(
  filePath: string,
  runner: FfmpegRunner = new FfmpegRunner(),
  signal?: AbortSignal,
  timeoutMs: number = OVERLAY_PROBE_TIMEOUT_MS,
): Promise<AeOverlayProbeResult> {
  const ffprobeResult = await runner.runFfprobe(
    [
      "-protocol_whitelist",
      "file,pipe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      filePath,
    ],
    { timeoutMs, signal },
  );

  let parsed: OverlayFfprobeJson;
  try {
    parsed = JSON.parse(ffprobeResult.stdoutText) as OverlayFfprobeJson;
  } catch (err) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "ffprobe returned malformed JSON output during overlay verification",
      { path: filePath },
      { cause: err },
    );
  }

  const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : undefined;
  const pixFmt =
    typeof stream?.pix_fmt === "string" && stream.pix_fmt.trim().length > 0
      ? stream.pix_fmt.trim()
      : null;
  const codecName =
    typeof stream?.codec_name === "string" && stream.codec_name.trim().length > 0
      ? stream.codec_name.trim()
      : null;
  const width =
    typeof stream?.width === "number" && Number.isSafeInteger(stream.width) && stream.width > 0
      ? stream.width
      : null;
  const height =
    typeof stream?.height === "number" && Number.isSafeInteger(stream.height) && stream.height > 0
      ? stream.height
      : null;
  const parsedRate =
    parseRationalFrameRate(stream?.avg_frame_rate) ?? parseRationalFrameRate(stream?.r_frame_rate);
  const fps = parsedRate !== null ? parsedRate.fps : null;
  const rawDuration = parsed.format?.duration;
  const numericDuration =
    rawDuration !== undefined && rawDuration !== null && String(rawDuration).trim().length > 0
      ? Number(rawDuration)
      : Number.NaN;
  const durationSec =
    Number.isFinite(numericDuration) && numericDuration >= 0 ? numericDuration : null;

  return AeOverlayProbeResultSchema.parse({
    verifiedAlpha: isAlphaPixelFormat(pixFmt),
    pixFmt,
    codecName,
    width,
    height,
    fps,
    durationSec,
  });
}

function sanitizeOverlayFileStem(name: string): string {
  let noControl = "";
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    noControl += code < 32 ? "_" : name[i]!;
  }
  const cleaned = noControl
    .replace(/[<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_.-]+|[_.-]+$/g, "");
  return (cleaned.length > 0 ? cleaned : "overlay").slice(0, 64);
}

function fallbackSafeCompTemplateName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\\/\0]/g, "_")
    .replace(/\.\./g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned : "Template";
}

function normalizeForPathContainment(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyWithinDirectory(parentDir: string, candidatePath: string): boolean {
  const normParent = normalizeForPathContainment(parentDir);
  const normCandidate = normalizeForPathContainment(candidatePath);
  const rel = path.relative(normParent, normCandidate);
  if (rel.length === 0 || rel === "." || rel === "..") {
    return false;
  }
  if (
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

async function resolveNearestRealPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const realCurrent = await fs.realpath(current);
      return tailSegments.length > 0
        ? path.join(realCurrent, ...tailSegments.reverse())
        : realCurrent;
    } catch (err) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tailSegments.push(path.basename(current));
      current = parent;
    }
  }
}

async function assertPathStrictlyInsideDir(
  outputDir: string,
  candidateOutputPath: string,
): Promise<void> {
  if (!isStrictlyWithinDirectory(outputDir, candidateOutputPath)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "outputPath must be strictly contained within outputDir",
      { outputDir, outputPath: candidateOutputPath },
    );
  }

  const [realParent, realCandidate] = await Promise.all([
    resolveNearestRealPath(outputDir),
    resolveNearestRealPath(candidateOutputPath),
  ]);

  if (!isStrictlyWithinDirectory(realParent, realCandidate)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "outputPath resolves outside outputDir via symbolic link or path traversal",
      { outputDir, outputPath: candidateOutputPath },
    );
  }
}

function isTemplateOrCodecUnavailableError(err: unknown): boolean {
  if (err instanceof PulseError) {
    if (
      err.code === "ERR_TIMEOUT" ||
      err.code === "ERR_DEPENDENCY_MISSING" ||
      err.code === "ERR_INVALID_PARAMS" ||
      err.code === "ERR_PERMISSION_DENIED"
    ) {
      return false;
    }
    const detailStderr =
      err.details && typeof err.details === "object" && "stderr" in err.details
        ? String((err.details as { stderr?: unknown }).stderr ?? "")
        : "";
    return TEMPLATE_UNAVAILABLE_RE.test(`${err.message}\n${detailStderr}`);
  }
  if (err instanceof Error) {
    return TEMPLATE_UNAVAILABLE_RE.test(err.message);
  }
  return false;
}

interface ExistingFileFingerprint {
  size: number;
  mtimeMs: number;
}

async function cleanupPartialOutput(
  targetPath: string,
  preExisting: ExistingFileFingerprint | null,
  err: unknown,
): Promise<void> {
  const isPreInvocationRejection =
    err instanceof PulseError &&
    (err.code === "ERR_DEPENDENCY_MISSING" || err.code === "ERR_INVALID_PARAMS");
  if (isPreInvocationRejection) {
    return;
  }

  if (preExisting === null) {
    await fs.unlink(targetPath).catch(() => undefined);
    return;
  }

  try {
    const current = await fs.stat(targetPath);
    if (current.size !== preExisting.size || current.mtimeMs !== preExisting.mtimeMs) {
      await fs.unlink(targetPath).catch(() => undefined);
    }
  } catch {
    // Already removed or inaccessible
  }
}

/**
 * CEP ExtendScript host adapter for Adobe After Effects 2025 (v25.x).
 * Validates all parameters and responses against `@pulse/protocol` schemas.
 */
export class AeCepHostAdapter implements HostAdapter {
  private readonly evalScript: EvalScriptFn;
  private readonly tempDir: string;
  private readonly visionHandoffDir: string;
  private readonly evalTimeoutMs: number;
  private readonly batchEvalTimeoutMs: number;
  private readonly captureTimeoutMs: number;
  private readonly aerenderPath: string | undefined;
  private readonly captureClipTimeoutMs: number;
  private readonly renderOverlayTimeoutMs: number;
  private readonly previewDir: string;
  private readonly aerenderRunner: typeof runAerenderClip;
  private readonly findAerenderImpl: typeof findAerenderBinary;
  private readonly qaAnalyzer:
    ((filePath: string) => Promise<CaptureClipQaSummary | undefined>) | undefined;
  private readonly overlayProber:
    ((filePath: string) => Promise<AeOverlayProbeResult | undefined>) | undefined;
  private readonly onWarning: ((message: string) => void) | undefined;

  constructor(options: AeCepHostAdapterOptions) {
    this.evalScript = options.evalScript;
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.visionHandoffDir = options.visionHandoffDir ?? getDefaultVisionHandoffDir();
    this.evalTimeoutMs = options.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;
    this.batchEvalTimeoutMs =
      options.batchEvalTimeoutMs ?? Math.max(this.evalTimeoutMs, DEFAULT_BATCH_EVAL_TIMEOUT_MS);
    this.captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
    this.aerenderPath = options.aerenderPath;
    this.captureClipTimeoutMs = options.captureClipTimeoutMs ?? DEFAULT_CAPTURE_CLIP_TIMEOUT_MS;
    this.renderOverlayTimeoutMs =
      options.renderOverlayTimeoutMs ?? DEFAULT_RENDER_OVERLAY_TIMEOUT_MS;
    this.previewDir = options.previewDir ?? path.join(this.tempDir, "pulse-ae-previews");
    this.aerenderRunner = options.aerenderRunner ?? runAerenderClip;
    this.findAerenderImpl = options.findAerenderImpl ?? findAerenderBinary;
    this.qaAnalyzer = options.qaAnalyzer;
    this.overlayProber = options.overlayProber;
    this.onWarning = options.onWarning;
  }

  async getCapabilities(): Promise<HostCapabilities> {
    const health = await this.execute<Record<string, never>, { appVersion: string }>(
      AE_METHODS.HEALTH_CHECK,
      {},
      {
        requestId: "capabilities",
        clientId: "internal",
        tier: "read",
      },
    );

    return {
      app: "after-effects",
      hostVersion: health.appVersion,
      adapterKind: "cep-es3",
      supportsAtomicUndoGroup: true,
      supportsSequenceSnapshot: false,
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
      throw new PulseError("ERR_INVALID_PARAMS", `Unknown After Effects method: ${method}`);
    }

    const inputParams =
      params === undefined && contract.allowUndefinedParams ? {} : (params as unknown);
    const requiredTier = resolveAeMethodTier(method, inputParams);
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

    if (method === AE_METHODS.CAPTURE_FRAME) {
      return (await this.executeCaptureFrame(
        parsedParams.data as z.infer<typeof AeCaptureFrameParamsSchema>,
        ctx,
      )) as TResult;
    }

    if (method === AE_METHODS.CAPTURE_CLIP) {
      return (await this.executeCaptureClip(
        parsedParams.data as z.infer<typeof AeCaptureClipParamsSchema>,
        ctx,
      )) as TResult;
    }

    if (method === AE_METHODS.RENDER_OVERLAY) {
      return (await this.executeRenderOverlay(
        parsedParams.data as z.infer<typeof AeRenderOverlayParamsSchema>,
        ctx,
      )) as TResult;
    }

    const timeoutMs =
      method === AE_METHODS.BATCH_EXECUTE ? this.batchEvalTimeoutMs : this.evalTimeoutMs;
    const rawData = await this.invokeHost(method, parsedParams.data, timeoutMs, ctx.signal);
    const parsedResult = contract.resultSchema.safeParse(rawData);
    if (!parsedResult.success) {
      throw new PulseError("ERR_HOST_EXECUTION", `Invalid result payload returned by ${method}`, {
        issues: parsedResult.error.issues,
      });
    }

    return parsedResult.data as TResult;
  }

  private async captureSingleFrameBytes(
    compId: number | undefined,
    compName: string | undefined,
    time: number | undefined,
    scale: number,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<{
    bytes: Buffer;
    width: number;
    height: number;
    time: number;
    compName: string;
  }> {
    const tempPath = path.join(this.tempDir, `pulse-ae-frame-${Date.now()}-${randomUUID()}.png`);
    try {
      const remainingForEval = Math.max(1, deadlineMs - Date.now());
      const rawData = await this.invokeHost(
        AE_METHODS.CAPTURE_FRAME,
        {
          compId,
          compName,
          time,
          scale,
          outputPath: tempPath,
        },
        remainingForEval,
        signal,
      );

      const parsedHost = RawCaptureFrameHostResultSchema.safeParse(rawData);
      if (!parsedHost.success) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Invalid result payload returned by ${AE_METHODS.CAPTURE_FRAME}`,
          { issues: parsedHost.error.issues },
        );
      }

      const rawBytes = await waitForCapturedPng(tempPath, deadlineMs, signal);
      const compositedBytes = hasPngSignature(rawBytes)
        ? compositePngOverBackground(rawBytes, [0, 0, 0])
        : rawBytes;
      let finalBytes = compositedBytes;
      let finalWidth = parsedHost.data.width;
      let finalHeight = parsedHost.data.height;
      if (hasPngSignature(compositedBytes) && scale > 0 && scale < 1) {
        const downsampled = downsamplePngBuffer(compositedBytes, scale);
        if (downsampled.png !== compositedBytes) {
          finalBytes = downsampled.png;
          finalWidth = downsampled.width;
          finalHeight = downsampled.height;
        }
      }

      return {
        bytes: finalBytes,
        width: finalWidth,
        height: finalHeight,
        time: parsedHost.data.time,
        compName: parsedHost.data.compName,
      };
    } finally {
      await fs.unlink(tempPath).catch(() => undefined);
    }
  }

  private async executeCaptureFrame(
    params: z.infer<typeof AeCaptureFrameParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<z.infer<typeof AeCaptureFrameResultSchema>> {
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

    if (params.times && params.times.length > 0) {
      const capturedFrames: Array<{ png: Buffer; timeSec: number }> = [];
      const capturedTimes: number[] = [];
      let compName = "";

      for (const sampleTime of params.times) {
        const frame = await this.captureSingleFrameBytes(
          params.compId,
          params.compName,
          sampleTime,
          params.scale,
          deadlineMs,
          ctx.signal,
        );
        capturedFrames.push({ png: frame.bytes, timeSec: frame.time });
        capturedTimes.push(frame.time);
        compName = frame.compName;
      }

      const dupSummary = detectDuplicateFrameHashes(capturedFrames);
      if (dupSummary.distinctTimestamps >= 2 && dupSummary.duplicateCount > 0) {
        this.onWarning?.(STALE_FRAMEBUFFER_WARNING);
      }

      const sheetPng = stitchPngContactSheet(capturedFrames, {
        columns: params.columns,
      });
      const sheetWidth = sheetPng.readUInt32BE(16);
      const sheetHeight = sheetPng.readUInt32BE(20);

      let sheetResult: Record<string, unknown>;
      if (params.transferMode === "file") {
        const handoff = await writeVisionHandoffFile(sheetPng, {
          handoffDir: this.visionHandoffDir,
          extension: "png",
          sweepStale: true,
        });
        sheetResult = {
          mimeType: "image/png" as const,
          framePath: handoff.framePath,
          sha256: handoff.sha256,
          width: sheetWidth,
          height: sheetHeight,
          time: capturedTimes[0]!,
          times: capturedTimes,
          isContactSheet: true,
          compName,
          byteLength: handoff.byteLength,
        };
      } else {
        sheetResult = {
          mimeType: "image/png" as const,
          base64: sheetPng.toString("base64"),
          width: sheetWidth,
          height: sheetHeight,
          time: capturedTimes[0]!,
          times: capturedTimes,
          isContactSheet: true,
          compName,
          byteLength: sheetPng.byteLength,
        };
      }

      const validated = AeCaptureFrameResultSchema.safeParse(sheetResult);
      if (!validated.success) {
        throw new PulseError("ERR_HOST_EXECUTION", "Contact sheet result failed validation", {
          issues: validated.error.issues,
        });
      }
      return validated.data;
    }

    const single = await this.captureSingleFrameBytes(
      params.compId,
      params.compName,
      params.time,
      params.scale,
      deadlineMs,
      ctx.signal,
    );

    let finalResult: Record<string, unknown>;
    if (params.transferMode === "file") {
      const handoff = await writeVisionHandoffFile(single.bytes, {
        handoffDir: this.visionHandoffDir,
        extension: "png",
        sweepStale: true,
      });
      finalResult = {
        mimeType: "image/png" as const,
        framePath: handoff.framePath,
        sha256: handoff.sha256,
        width: single.width,
        height: single.height,
        time: single.time,
        compName: single.compName,
        byteLength: handoff.byteLength,
      };
    } else {
      finalResult = {
        mimeType: "image/png" as const,
        base64: single.bytes.toString("base64"),
        width: single.width,
        height: single.height,
        time: single.time,
        compName: single.compName,
        byteLength: single.bytes.byteLength,
      };
    }

    const validated = AeCaptureFrameResultSchema.safeParse(finalResult);
    if (!validated.success) {
      throw new PulseError("ERR_HOST_EXECUTION", "Captured frame result failed validation", {
        issues: validated.error.issues,
      });
    }

    return validated.data;
  }

  private async captureClipFilmstrip(
    compId: number | undefined,
    compName: string | undefined,
    startSec: number,
    endSec: number,
    filmstripCount: number,
    ctx: ExecutionContext,
    warningsOut?: string[],
  ): Promise<CaptureClipFilmstrip> {
    const sampleTimes = computeFilmstripTimes(startSec, endSec, filmstripCount);
    const deadlineMs = Date.now() + this.captureTimeoutMs;
    await fs.mkdir(this.tempDir, { recursive: true });

    const capturedFrames: Array<{ png: Buffer; timeSec: number }> = [];
    const capturedTimes: number[] = [];

    for (const sampleTime of sampleTimes) {
      const frame = await this.captureSingleFrameBytes(
        compId,
        compName,
        sampleTime,
        0.5,
        deadlineMs,
        ctx.signal,
      );
      capturedFrames.push({ png: frame.bytes, timeSec: frame.time });
      capturedTimes.push(frame.time);
    }

    const dupSummary = detectDuplicateFrameHashes(capturedFrames);
    if (dupSummary.distinctTimestamps >= 2 && dupSummary.duplicateCount > 0) {
      warningsOut?.push(STALE_FRAMEBUFFER_WARNING);
      this.onWarning?.(STALE_FRAMEBUFFER_WARNING);
    }

    const sheetPng = stitchPngContactSheet(capturedFrames);
    const sheetWidth = sheetPng.readUInt32BE(16);
    const sheetHeight = sheetPng.readUInt32BE(20);

    return {
      mimeType: "image/png",
      base64: sheetPng.toString("base64"),
      width: sheetWidth,
      height: sheetHeight,
      times: capturedTimes,
      byteLength: sheetPng.byteLength,
    };
  }

  private async runRenderPreflight(
    compId: number | undefined,
    compName: string | undefined,
    outputPath: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    let rawPreflight: unknown;
    try {
      rawPreflight = await this.invokeHost(
        AE_METHODS.RENDER_OVERLAY,
        {
          mode: "preflight_render",
          ...(compId !== undefined ? { compId } : {}),
          ...(compName !== undefined ? { compName } : {}),
          outputPath,
        },
        timeoutMs,
        signal,
      );
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (
        err instanceof PulseError &&
        err.code === "ERR_INVALID_PARAMS" &&
        /Unsupported ae\.render_overlay host mode/i.test(err.message)
      ) {
        return;
      }
      throw err;
    }

    const parsed = RawPreflightRenderHostResultSchema.safeParse(rawPreflight);
    if (!parsed.success) {
      return;
    }

    if (parsed.data.rqCollisions.length > 0) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Render Queue already contains a non-DONE item targeting outputPath "${outputPath}"; clear or rename the colliding Render Queue item before rendering`,
        { rqCollisions: parsed.data.rqCollisions },
      );
    }

    if (parsed.data.missingFootage.length > 0) {
      const names = parsed.data.missingFootage
        .map((item) => item.layerName || item.itemName || item.path || "unknown")
        .join(", ");
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Composition references missing footage (${names}); relink or disable missing footage layers before rendering`,
        { missingFootage: parsed.data.missingFootage },
      );
    }
  }

  private async finalizeCapturedMp4(opts: {
    comp: { id: number; name: string; width: number; height: number };
    params: z.infer<typeof AeCaptureClipParamsSchema>;
    targetOutputPath: string;
    startSec: number;
    endSec: number;
    durationSec: number;
    usedSoftwareFallback: boolean;
    warnings: string[];
    ctx: ExecutionContext;
  }): Promise<z.infer<typeof AeCaptureClipResultSchema>> {
    const {
      comp,
      params,
      targetOutputPath,
      startSec,
      endSec,
      durationSec,
      usedSoftwareFallback,
      warnings,
      ctx,
    } = opts;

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
        warnings.push(`FFmpeg/FFprobe unavailable; skipped automated clip QA (${qaErr.message})`);
      } else {
        const msg = qaErr instanceof Error ? qaErr.message : String(qaErr);
        warnings.push(`Clip QA skipped: ${msg}`);
      }
    }

    let filmstrip: CaptureClipFilmstrip | undefined;
    if (params.includeFilmstrip) {
      try {
        filmstrip = await this.captureClipFilmstrip(
          params.compId ?? comp.id,
          params.compName,
          startSec,
          endSec,
          params.filmstripCount,
          ctx,
        );
      } catch (fsErr) {
        const msg = fsErr instanceof Error ? fsErr.message : String(fsErr);
        warnings.push(`Optional filmstrip capture skipped: ${msg}`);
      }
    }

    const validated = AeCaptureClipResultSchema.safeParse({
      compName: comp.name,
      mode: "mp4",
      startSec,
      endSec,
      durationSec,
      width: comp.width,
      height: comp.height,
      clipPath: targetOutputPath,
      mimeType: "video/mp4",
      byteLength: statSize,
      usedSoftwareFallback,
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
  }

  private async executeCaptureClip(
    params: z.infer<typeof AeCaptureClipParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<z.infer<typeof AeCaptureClipResultSchema>> {
    if (ctx.signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", "Host execution aborted");
    }

    const rawLive = await this.invokeHost(
      AE_METHODS.GET_LIVE_CONTEXT,
      {
        ...(params.compId !== undefined ? { compId: params.compId } : {}),
        ...(params.compName !== undefined ? { compName: params.compName } : {}),
      },
      this.evalTimeoutMs,
      ctx.signal,
    );
    const parsedLive = AeGetLiveContextResultSchema.safeParse(rawLive);
    if (!parsedLive.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Invalid result payload returned by ${AE_METHODS.GET_LIVE_CONTEXT}`,
        { issues: parsedLive.error.issues },
      );
    }

    const live = parsedLive.data;
    if (!live.hasActiveComp || !live.comp) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "No active After Effects composition available for clip capture",
      );
    }

    const comp = live.comp;
    const projectPath = live.projectPath ?? null;
    const playheadSec = live.playheadSec ?? 0;

    const requestedDur = Math.min(30, params.durationSec);
    let startSec: number;
    let endSec: number;
    if (params.startSec !== undefined && params.endSec !== undefined) {
      startSec = params.startSec;
      endSec = params.endSec;
    } else if (params.startSec !== undefined) {
      startSec = params.startSec;
      endSec = startSec + requestedDur;
    } else if (params.endSec !== undefined) {
      endSec = params.endSec;
      startSec = Math.max(0, endSec - requestedDur);
    } else {
      startSec = Math.max(0, playheadSec);
      endSec = startSec + requestedDur;
    }

    if (comp.duration > 0) {
      if (startSec > comp.duration) {
        startSec = Math.max(0, comp.duration - requestedDur);
      }
      if (endSec > comp.duration) {
        endSec = comp.duration;
      }
      if (endSec <= startSec) {
        startSec = Math.max(0, comp.duration - requestedDur);
        endSec = comp.duration;
      }
    }

    const durationSec = Math.max(0, Number((endSec - startSec).toFixed(4)));
    const fps = comp.frameRate > 0 ? comp.frameRate : 30;
    const maxFrame = comp.duration > 0 ? Math.max(0, Math.floor(comp.duration * fps) - 1) : 0;
    const startFrame = Math.min(maxFrame, Math.max(0, Math.floor(startSec * fps)));
    const rawEndFrame = Math.max(startFrame, Math.ceil(endSec * fps) - 1);
    const endFrame = Math.min(maxFrame, Math.max(startFrame, rawEndFrame));

    const targetOutputPath = params.outputPath
      ? path.resolve(params.outputPath)
      : path.join(this.previewDir, `pulse_ae_clip_${Date.now()}_${randomUUID().slice(0, 8)}.mp4`);

    const warnings: string[] = [];
    let renderFailureMessage: string | null = null;
    let usedSoftwareFallback = false;

    const needsInHostPreview = !projectPath || live.projectDirty === true;
    if (needsInHostPreview) {
      const previewReason = !projectPath
        ? "project is unsaved (projectPath is null)"
        : "project has unsaved changes (projectDirty is true)";
      let preExisting: ExistingFileFingerprint | null = null;
      try {
        const existingStat = await fs.stat(targetOutputPath);
        if (existingStat.isFile()) {
          preExisting = { size: existingStat.size, mtimeMs: existingStat.mtimeMs };
        }
      } catch {
        preExisting = null;
      }

      try {
        await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });
        const rawPreview = await this.invokeHost(
          AE_METHODS.RENDER_OVERLAY,
          {
            mode: "render_preview_clip",
            compId: params.compId ?? comp.id,
            ...(params.compName !== undefined ? { compName: params.compName } : {}),
            startSec,
            durationSec,
            outputPath: targetOutputPath,
          },
          this.captureClipTimeoutMs,
          ctx.signal,
        );
        const parsedPreview = RawRenderPreviewClipHostResultSchema.safeParse(rawPreview);
        if (!parsedPreview.success) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Invalid result payload returned by ${AE_METHODS.RENDER_OVERLAY} (render_preview_clip)`,
            { issues: parsedPreview.error.issues },
          );
        }

        const renderedPath = path.resolve(parsedPreview.data.outputPath);
        let effectiveOutputPath = targetOutputPath;
        if (renderedPath !== targetOutputPath) {
          try {
            const renderedStat = await fs.stat(renderedPath);
            if (renderedStat.size > 0) {
              effectiveOutputPath = renderedPath;
            }
          } catch {
            // Fall back to targetOutputPath check in finalizeCapturedMp4
          }
        }

        warnings.push(`Used in-host Render Queue preview because After Effects ${previewReason}`);

        return await this.finalizeCapturedMp4({
          comp,
          params,
          targetOutputPath: effectiveOutputPath,
          startSec,
          endSec,
          durationSec,
          usedSoftwareFallback: false,
          warnings,
          ctx,
        });
      } catch (err) {
        await cleanupPartialOutput(targetOutputPath, preExisting, err);
        if (ctx.signal?.aborted) {
          throw err;
        }
        const failMsg = err instanceof Error ? err.message : String(err);
        renderFailureMessage = `In-host Render Queue preview failed while After Effects ${previewReason}; ${failMsg}`;
        warnings.push(renderFailureMessage);
      }
    } else {
      const aerenderBinary = await this.findAerenderImpl(this.aerenderPath);
      if (!aerenderBinary) {
        renderFailureMessage = "After Effects aerender binary not found on disk";
        warnings.push(renderFailureMessage);
      } else {
        await this.runRenderPreflight(
          params.compId ?? comp.id,
          params.compName,
          targetOutputPath,
          this.evalTimeoutMs,
          ctx.signal,
        );
        await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });
        let preExisting: ExistingFileFingerprint | null = null;
        try {
          const existingStat = await fs.stat(targetOutputPath);
          if (existingStat.isFile()) {
            preExisting = { size: existingStat.size, mtimeMs: existingStat.mtimeMs };
          }
        } catch {
          preExisting = null;
        }
        try {
          const runResult = await this.aerenderRunner({
            aerenderPath: aerenderBinary,
            projectPath,
            compName: comp.name,
            startFrame,
            endFrame,
            outputPath: targetOutputPath,
            preferSoftwareFallback: params.preferSoftwareFallback,
            timeoutMs: this.captureClipTimeoutMs,
            signal: ctx.signal,
          });
          usedSoftwareFallback = runResult.usedSoftwareFallback;
          warnings.push(...runResult.warnings);

          return await this.finalizeCapturedMp4({
            comp,
            params,
            targetOutputPath,
            startSec,
            endSec,
            durationSec,
            usedSoftwareFallback,
            warnings,
            ctx,
          });
        } catch (err) {
          // Review Focus #2: Always delete any partial/newly written temp file on failure,
          // while preserving an unmodified pre-existing caller-supplied outputPath
          // (including pre-spawn failures such as temp .aep copy errors or ENOENT).
          await cleanupPartialOutput(targetOutputPath, preExisting, err);
          if (ctx.signal?.aborted) {
            throw err;
          }
          renderFailureMessage = err instanceof Error ? err.message : String(err);
          warnings.push(`aerender preview render failed; ${renderFailureMessage}`);
        }
      }
    }

    if (!params.allowFilmstripFallback) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        renderFailureMessage ?? "Failed to capture After Effects clip MP4",
      );
    }

    const fallbackFilmstrip = await this.captureClipFilmstrip(
      params.compId ?? comp.id,
      params.compName,
      startSec,
      endSec,
      params.filmstripCount,
      ctx,
      warnings,
    );

    const validatedFallback = AeCaptureClipResultSchema.safeParse({
      compName: comp.name,
      mode: "filmstrip_fallback",
      startSec,
      endSec,
      durationSec,
      width: comp.width,
      height: comp.height,
      clipPath: null,
      mimeType: "image/png",
      byteLength: fallbackFilmstrip.byteLength,
      usedSoftwareFallback,
      filmstrip: fallbackFilmstrip,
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

  private async executeRenderOverlay(
    params: z.infer<typeof AeRenderOverlayParamsSchema>,
    ctx: ExecutionContext,
  ): Promise<z.infer<typeof AeRenderOverlayResultSchema>> {
    if (ctx.signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", "Host execution aborted");
    }

    const expectedExt = params.format === "mogrt" ? ".mogrt" : ".mov";
    if (params.outputDir !== undefined && !path.isAbsolute(params.outputDir)) {
      throw new PulseError("ERR_INVALID_PARAMS", "outputDir must be an absolute path");
    }
    if (params.outputPath !== undefined) {
      if (!path.isAbsolute(params.outputPath)) {
        throw new PulseError("ERR_INVALID_PARAMS", "outputPath must be an absolute path");
      }
      if (path.extname(params.outputPath).toLowerCase() !== expectedExt) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `outputPath must end with "${expectedExt}" for format "${params.format}"`,
        );
      }
      if (params.outputDir !== undefined) {
        await assertPathStrictlyInsideDir(params.outputDir, params.outputPath);
      }
    }

    const deadlineMs = Date.now() + this.renderOverlayTimeoutMs;
    const getRemainingBudgetMs = (capMs: number): number => {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        throw new PulseError(
          "ERR_TIMEOUT",
          `After Effects overlay render exceeded ${this.renderOverlayTimeoutMs}ms budget`,
        );
      }
      return Math.min(capMs, remaining);
    };

    const rawLive = await this.invokeHost(
      AE_METHODS.GET_LIVE_CONTEXT,
      {
        ...(params.compId !== undefined ? { compId: params.compId } : {}),
        ...(params.compName !== undefined ? { compName: params.compName } : {}),
      },
      getRemainingBudgetMs(this.evalTimeoutMs),
      ctx.signal,
    );
    const parsedLive = AeGetLiveContextResultSchema.safeParse(rawLive);
    if (!parsedLive.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Invalid result payload returned by ${AE_METHODS.GET_LIVE_CONTEXT}`,
        { issues: parsedLive.error.issues },
      );
    }

    const live = parsedLive.data;
    if (!live.hasActiveComp || !live.comp) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "No active After Effects composition available for overlay render",
      );
    }

    const comp = live.comp;
    const projectPath = live.projectPath ?? null;
    if (params.format === "mogrt" && !projectPath) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "After Effects project is unsaved (projectPath is null); save the .aep project first before exporting a Motion Graphics Template (.mogrt)",
      );
    }
    const fps = comp.frameRate > 0 ? comp.frameRate : 30;
    const warnings: string[] = [];

    const hasWorkArea =
      live.workAreaStartSec !== null &&
      live.workAreaDurationSec !== null &&
      live.workAreaDurationSec > 0;
    const defaultStart = hasWorkArea ? live.workAreaStartSec! : 0;
    const defaultEnd = hasWorkArea
      ? live.workAreaStartSec! + live.workAreaDurationSec!
      : comp.duration;

    let startSec: number;
    let endSec: number;
    if (params.startSec !== undefined && params.endSec !== undefined) {
      startSec = params.startSec;
      endSec = params.endSec;
    } else if (params.startSec !== undefined) {
      startSec = params.startSec;
      endSec = comp.duration > 0 ? comp.duration : Math.max(startSec, defaultEnd);
    } else if (params.endSec !== undefined) {
      startSec = 0;
      endSec = params.endSec;
    } else {
      startSec = defaultStart;
      endSec = defaultEnd;
    }

    if (comp.duration > 0) {
      startSec = Math.max(0, Math.min(comp.duration, startSec));
      endSec = Math.max(0, Math.min(comp.duration, endSec));
      if (endSec <= startSec) {
        startSec = Math.max(0, Math.min(startSec, comp.duration - 1 / fps));
        endSec = comp.duration;
      }
    } else {
      startSec = 0;
      endSec = 0;
    }

    const durationSec = Math.max(0, Number((endSec - startSec).toFixed(4)));
    const maxFrame = comp.duration > 0 ? Math.max(0, Math.floor(comp.duration * fps) - 1) : 0;
    const startFrame = Math.min(maxFrame, Math.max(0, Math.floor(startSec * fps)));
    const rawEndFrame = Math.max(startFrame, Math.ceil(endSec * fps) - 1);
    const endFrame = Math.min(maxFrame, Math.max(startFrame, rawEndFrame));

    let targetOutputPath: string;
    if (params.outputPath !== undefined) {
      targetOutputPath = path.resolve(params.outputPath);
    } else {
      let durableDir: string;
      if (params.outputDir !== undefined) {
        durableDir = path.resolve(params.outputDir);
      } else if (projectPath !== null) {
        durableDir = path.join(path.dirname(projectPath), "Pulse_Renders");
      } else {
        durableDir = path.join(os.homedir(), "Pulse_Renders");
        warnings.push(
          "After Effects project is unsaved (projectPath is null); saving overlay to user home Pulse_Renders directory",
        );
      }
      const stem = sanitizeOverlayFileStem(comp.name);
      targetOutputPath =
        params.format === "mogrt" && params.templateName !== undefined
          ? path.join(durableDir, `${params.templateName}.mogrt`)
          : path.join(
              durableDir,
              `${stem}_${Date.now()}_${randomUUID().slice(0, 8)}${expectedExt}`,
            );
    }

    let effectiveCheckPath = targetOutputPath;
    if (params.format === "mogrt") {
      let effectiveTemplateName: string;
      if (params.templateName !== undefined) {
        effectiveTemplateName = params.templateName;
      } else {
        const rawBase = path
          .basename(targetOutputPath)
          .replace(/\.mogrt$/i, "")
          .trim();
        effectiveTemplateName =
          rawBase.length === 0 || rawBase.toLowerCase() === "untitled"
            ? fallbackSafeCompTemplateName(comp.name)
            : rawBase;
      }
      effectiveCheckPath = path.join(
        path.dirname(targetOutputPath),
        `${effectiveTemplateName}.mogrt`,
      );
    }
    if (params.outputDir !== undefined && effectiveCheckPath !== targetOutputPath) {
      await assertPathStrictlyInsideDir(params.outputDir, effectiveCheckPath);
    }

    let preExisting: ExistingFileFingerprint | null = null;
    try {
      const existingLstat = await fs.lstat(effectiveCheckPath);
      if (existingLstat.isSymbolicLink()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `outputPath must not be a symbolic link: ${effectiveCheckPath}`,
        );
      }
      if (existingLstat.isDirectory()) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `outputPath points to an existing directory: ${effectiveCheckPath}`,
        );
      }
      preExisting = { size: existingLstat.size, mtimeMs: existingLstat.mtimeMs };
    } catch (err) {
      if (err instanceof PulseError) {
        throw err;
      }
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== "ENOENT") {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Failed to inspect outputPath: ${effectiveCheckPath}`,
          undefined,
          { cause: err },
        );
      }
    }

    if (preExisting !== null && !params.overwrite) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Output file already exists and overwrite is false: ${effectiveCheckPath}`,
      );
    }

    if (params.format === "mogrt") {
      if (params.startSec !== undefined || params.endSec !== undefined) {
        warnings.push(
          "format 'mogrt' exports the full composition duration; startSec/endSec trim bounds are ignored",
        );
      }
      await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });
      let posterPngBuffer: Buffer | null = null;
      let posterPatched: boolean | undefined;
      if (params.posterTimeSec !== undefined) {
        let posterCaptureTime = params.posterTimeSec;
        if (comp.duration > 0 && posterCaptureTime > comp.duration) {
          posterCaptureTime = Math.max(0, comp.duration - 1 / Math.max(fps, 1));
          warnings.push(
            `posterTimeSec (${params.posterTimeSec}s) exceeds composition duration (${comp.duration}s); clamped to ${posterCaptureTime.toFixed(4)}s`,
          );
        } else if (comp.duration === 0 && posterCaptureTime > 0) {
          posterCaptureTime = 0;
          warnings.push(
            `posterTimeSec (${params.posterTimeSec}s) exceeds zero composition duration; clamped to 0s`,
          );
        }
        try {
          await fs.mkdir(this.tempDir, { recursive: true });
          const captured = await this.captureSingleFrameBytes(
            params.compId ?? comp.id,
            params.compName,
            posterCaptureTime,
            1,
            Date.now() + getRemainingBudgetMs(this.captureTimeoutMs),
            ctx.signal,
          );
          posterPngBuffer = captured.bytes;
        } catch (captureErr) {
          if (ctx.signal?.aborted) {
            throw captureErr;
          }
          posterPatched = false;
          const msg = captureErr instanceof Error ? captureErr.message : String(captureErr);
          warnings.push(
            `Poster frame capture at ${posterCaptureTime}s failed; .mogrt exported with default thumbnail (${msg})`,
          );
        }
      }

      let shouldCleanup = true;
      const cleanupPath = effectiveCheckPath;
      try {
        const mogrtStartedAtMs = Date.now();
        const rawExport = await this.invokeHost(
          AE_METHODS.RENDER_OVERLAY,
          {
            mode: "export_mogrt",
            ...(params.compId !== undefined ? { compId: params.compId } : {}),
            ...(params.compName !== undefined ? { compName: params.compName } : {}),
            outputPath: targetOutputPath,
            overwrite: params.overwrite,
            ...(params.templateName !== undefined ? { templateName: params.templateName } : {}),
            ...(params.essentialProperties !== undefined
              ? { essentialProperties: params.essentialProperties }
              : {}),
          },
          getRemainingBudgetMs(this.renderOverlayTimeoutMs),
          ctx.signal,
        );
        const parsedExport = RawExportMogrtHostResultSchema.safeParse(rawExport);
        if (!parsedExport.success) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Invalid result payload returned by ${AE_METHODS.RENDER_OVERLAY} (export_mogrt)`,
            { issues: parsedExport.error.issues },
          );
        }

        const actualOutputPath = path.resolve(parsedExport.data.outputPath);
        if (
          normalizeForPathContainment(actualOutputPath) !==
          normalizeForPathContainment(effectiveCheckPath)
        ) {
          shouldCleanup = false;
        }
        if (params.outputDir !== undefined) {
          await assertPathStrictlyInsideDir(params.outputDir, actualOutputPath);
        }

        let statSize = 0;
        let statMtimeMs = 0;
        try {
          const stat = await fs.stat(actualOutputPath);
          statSize = stat.size;
          statMtimeMs = stat.mtimeMs;
        } catch {
          statSize = 0;
        }
        if (statSize <= 0) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Exported MOGRT file is missing or empty at ${actualOutputPath}`,
          );
        }
        if (preExisting !== null && statMtimeMs < mogrtStartedAtMs - 2000) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Exported MOGRT file was not updated (stale mtime) at ${actualOutputPath}`,
          );
        }

        if (parsedExport.data.warnings && parsedExport.data.warnings.length > 0) {
          warnings.push(...parsedExport.data.warnings);
        }

        if (params.posterTimeSec !== undefined && posterPngBuffer !== null) {
          try {
            const patchResult = await patchMogrtPosterPng(actualOutputPath, posterPngBuffer);
            posterPatched = patchResult.patched;
            if (patchResult.warning) {
              warnings.push(patchResult.warning);
            }
            if (patchResult.patched) {
              const patchedStat = await fs.stat(actualOutputPath);
              statSize = patchedStat.size;
            }
          } catch (patchErr) {
            posterPatched = false;
            const msg = patchErr instanceof Error ? patchErr.message : String(patchErr);
            warnings.push(`Poster thumbnail patching failed; keeping original .mogrt (${msg})`);
          }
        }

        const mogrtDuration = Math.max(0, Number(parsedExport.data.durationSec.toFixed(4)));
        const validatedMogrt = AeRenderOverlayResultSchema.safeParse({
          compName: parsedExport.data.compName,
          format: "mogrt",
          outputPath: actualOutputPath,
          mimeType: "application/octet-stream",
          byteLength: statSize,
          width: parsedExport.data.width,
          height: parsedExport.data.height,
          fps: parsedExport.data.fps,
          startSec: 0,
          endSec: mogrtDuration,
          durationSec: mogrtDuration,
          outputModuleTemplate: null,
          usedFallbackFormat: false,
          usedSoftwareFallback: false,
          alphaVerified: null,
          ...(parsedExport.data.templateName !== undefined
            ? { templateName: parsedExport.data.templateName }
            : {}),
          ...(posterPatched !== undefined ? { posterPatched } : {}),
          warnings,
        });
        if (!validatedMogrt.success) {
          throw new PulseError("ERR_HOST_EXECUTION", "MOGRT overlay result failed validation", {
            issues: validatedMogrt.error.issues,
          });
        }
        return validatedMogrt.data;
      } catch (err) {
        if (shouldCleanup) {
          await cleanupPartialOutput(cleanupPath, preExisting, err);
        }
        throw err;
      }
    }

    // Video overlay path: prores4444_alpha | png_alpha
    if (!projectPath) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "After Effects project is unsaved (projectPath is null); save the .aep project first to render video overlays via aerender",
      );
    }

    const aerenderBinary = await this.findAerenderImpl(this.aerenderPath);
    if (!aerenderBinary) {
      throw new PulseError(
        "ERR_DEPENDENCY_MISSING",
        "After Effects aerender binary not found on disk",
      );
    }

    await this.runRenderPreflight(
      params.compId ?? comp.id,
      params.compName,
      targetOutputPath,
      getRemainingBudgetMs(this.evalTimeoutMs),
      ctx.signal,
    );

    let availableTemplates: string[] = [];
    if (!params.outputModuleTemplate) {
      try {
        const rawProbe = await this.invokeHost(
          AE_METHODS.RENDER_OVERLAY,
          {
            mode: "probe_templates",
            ...(params.compId !== undefined ? { compId: params.compId } : {}),
            ...(params.compName !== undefined ? { compName: params.compName } : {}),
          },
          getRemainingBudgetMs(this.evalTimeoutMs),
          ctx.signal,
        );
        const parsedProbe = RawProbeTemplatesHostResultSchema.safeParse(rawProbe);
        if (parsedProbe.success) {
          availableTemplates = parsedProbe.data.outputModuleTemplates;
        } else {
          warnings.push(
            "Output module template probe returned an unexpected payload; using default template",
          );
        }
      } catch (probeErr) {
        if (ctx.signal?.aborted) {
          throw probeErr;
        }
        const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        warnings.push(
          `Could not probe After Effects output module templates; using default template (${msg})`,
        );
      }
    }

    let selectedTemplate = selectOverlayOutputModuleTemplate(
      params.format,
      availableTemplates,
      params.outputModuleTemplate,
    );
    let effectiveFormat: "prores4444_alpha" | "png_alpha" = params.format;
    let usedFallbackFormat = false;
    let usedSoftwareFallback = false;

    await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });

    const runOverlayAttempt = async (templateName: string) =>
      this.aerenderRunner({
        aerenderPath: aerenderBinary,
        projectPath,
        compName: comp.name,
        startFrame,
        endFrame,
        outputPath: targetOutputPath,
        outputModuleTemplate: templateName,
        preferSoftwareFallback: params.preferSoftwareFallback,
        timeoutMs: getRemainingBudgetMs(this.renderOverlayTimeoutMs),
        signal: ctx.signal,
      });

    try {
      let runResult;
      try {
        runResult = await runOverlayAttempt(selectedTemplate);
      } catch (firstErr) {
        if (
          !ctx.signal?.aborted &&
          params.format === "prores4444_alpha" &&
          !params.outputModuleTemplate &&
          isTemplateOrCodecUnavailableError(firstErr)
        ) {
          const fallbackTemplate = selectOverlayOutputModuleTemplate(
            "png_alpha",
            availableTemplates,
          );
          if (fallbackTemplate !== selectedTemplate) {
            await cleanupPartialOutput(targetOutputPath, preExisting, firstErr);
            const primaryTemplate = selectedTemplate;
            const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
            runResult = await runOverlayAttempt(fallbackTemplate);
            selectedTemplate = fallbackTemplate;
            effectiveFormat = "png_alpha";
            usedFallbackFormat = true;
            warnings.push(
              `Primary ProRes 4444 alpha template "${primaryTemplate}" failed (${firstMsg}); fell back to PNG alpha template "${fallbackTemplate}"`,
            );
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }

      usedSoftwareFallback = runResult.usedSoftwareFallback;
      warnings.push(...runResult.warnings);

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
          `Rendered overlay video file is missing or empty at ${targetOutputPath}`,
        );
      }

      let probe: AeOverlayProbeResult | undefined;
      let alphaVerified: boolean | null = null;
      if (params.verifyAlpha) {
        try {
          probe = this.overlayProber
            ? await this.overlayProber(targetOutputPath)
            : await runDefaultOverlayProbe(
                targetOutputPath,
                undefined,
                ctx.signal,
                getRemainingBudgetMs(OVERLAY_PROBE_TIMEOUT_MS),
              );
          if (probe) {
            alphaVerified = probe.verifiedAlpha;
            if (!probe.verifiedAlpha) {
              warnings.push(
                `Rendered overlay pixel format "${probe.pixFmt ?? "unknown"}" does not carry an alpha channel; verify the selected After Effects output module template enables RGB + Alpha`,
              );
            }
            if (
              (probe.width !== null && probe.width !== comp.width) ||
              (probe.height !== null && probe.height !== comp.height)
            ) {
              warnings.push(
                `Rendered overlay dimensions (${probe.width ?? "?"}x${probe.height ?? "?"}) do not match composition dimensions (${comp.width}x${comp.height})`,
              );
            }
            if (probe.fps !== null && Math.abs(probe.fps - fps) > 0.01) {
              warnings.push(
                `Rendered overlay frame rate (${probe.fps.toFixed(3)} fps) differs from composition frame rate (${fps} fps)`,
              );
            }
          }
        } catch (probeErr) {
          alphaVerified = null;
          if (probeErr instanceof PulseError && probeErr.code === "ERR_DEPENDENCY_MISSING") {
            warnings.push(
              `ffprobe unavailable; skipped overlay alpha channel verification (${probeErr.message})`,
            );
          } else {
            const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
            warnings.push(`Overlay alpha verification skipped: ${msg}`);
          }
        }
      }

      const validatedVideo = AeRenderOverlayResultSchema.safeParse({
        compName: comp.name,
        format: effectiveFormat,
        outputPath: targetOutputPath,
        mimeType: "video/quicktime",
        byteLength: statSize,
        width: comp.width,
        height: comp.height,
        fps,
        startSec,
        endSec,
        durationSec,
        outputModuleTemplate: selectedTemplate,
        usedFallbackFormat,
        usedSoftwareFallback,
        alphaVerified,
        ...(probe ? { probe } : {}),
        warnings,
      });
      if (!validatedVideo.success) {
        throw new PulseError("ERR_HOST_EXECUTION", "Rendered overlay result failed validation", {
          issues: validatedVideo.error.issues,
        });
      }
      return validatedVideo.data;
    } catch (err) {
      await cleanupPartialOutput(targetOutputPath, preExisting, err);
      throw err;
    }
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
    const payloadJson = JSON.stringify({ method, params });
    const script = `__pulseAeDispatch(${encodeExtendScriptStringLiteral(payloadJson)})`;
    const rawResponse = await raceTimeout(this.evalScript(script), timeoutMs, method, signal);
    return decodeHostResponse(rawResponse);
  }
}
