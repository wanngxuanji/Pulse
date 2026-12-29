import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FfmpegRunner,
  MediaProber,
  analyzeLoudness,
  compositePngOverBackground,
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
  AeGetCompDetailParamsSchema,
  AeGetEditContextParamsSchema,
  AeGetEditContextResultSchema,
  AeGetLayerPropertiesParamsSchema,
  AeGetLiveContextParamsSchema,
  AeGetLiveContextResultSchema,
  AeHealthCheckResultSchema,
  AeLayerPropertiesResultSchema,
  AeListEffectsParamsSchema,
  AeListEffectsResultSchema,
  AeMaskAndMatteParamsSchema,
  AeMaskAndMatteResultSchema,
  AeModifyLayerParamsSchema,
  AeModifyLayerResultSchema,
  AePrecomposeParamsSchema,
  AePrecomposeResultSchema,
  AeProjectStateSchema,
  AeSetPropertyParamsSchema,
  AeSetPropertyResultSchema,
  AeStyleTextParamsSchema,
  AeStyleTextResultSchema,
  AeTextAnimateParamsSchema,
  AeTextAnimateResultSchema,
  AeUndoLastResultSchema,
  PulseError,
  PulseErrorCodeSchema,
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
import { stitchPngContactSheet } from "./png-contact-sheet.js";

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
  previewDir?: string;
  aerenderRunner?: typeof runAerenderClip;
  findAerenderImpl?: typeof findAerenderBinary;
  qaAnalyzer?: (filePath: string) => Promise<CaptureClipQaSummary | undefined>;
}

const DEFAULT_EVAL_TIMEOUT_MS = 15_000;
const DEFAULT_BATCH_EVAL_TIMEOUT_MS = 75_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 30_000;
const DEFAULT_CAPTURE_CLIP_TIMEOUT_MS = 90_000;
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
  private readonly previewDir: string;
  private readonly aerenderRunner: typeof runAerenderClip;
  private readonly findAerenderImpl: typeof findAerenderBinary;
  private readonly qaAnalyzer:
    ((filePath: string) => Promise<CaptureClipQaSummary | undefined>) | undefined;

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
    this.previewDir = options.previewDir ?? path.join(this.tempDir, "pulse-ae-previews");
    this.aerenderRunner = options.aerenderRunner ?? runAerenderClip;
    this.findAerenderImpl = options.findAerenderImpl ?? findAerenderBinary;
    this.qaAnalyzer = options.qaAnalyzer;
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
      const bytes = hasPngSignature(rawBytes)
        ? compositePngOverBackground(rawBytes, [0, 0, 0])
        : rawBytes;

      return {
        bytes,
        width: parsedHost.data.width,
        height: parsedHost.data.height,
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

    if (!projectPath) {
      renderFailureMessage =
        "After Effects project is unsaved (projectPath is null); save the .aep project to enable aerender MP4 capture";
      warnings.push(renderFailureMessage);
    } else {
      const aerenderBinary = await this.findAerenderImpl(this.aerenderPath);
      if (!aerenderBinary) {
        renderFailureMessage = "After Effects aerender binary not found on disk";
        warnings.push(renderFailureMessage);
      } else {
        await fs.mkdir(path.dirname(targetOutputPath), { recursive: true });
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
        } catch (err) {
          // Review Focus #2: Always delete any partial temp file cleanly on failure,
          // but preserve a pre-existing caller-supplied outputPath when aerenderRunner
          // rejected before spawning (e.g., ENOENT / ERR_DEPENDENCY_MISSING or invalid params).
          const isPreInvocationRejection =
            err instanceof PulseError &&
            (err.code === "ERR_DEPENDENCY_MISSING" || err.code === "ERR_INVALID_PARAMS");
          if (!isPreInvocationRejection) {
            await fs.unlink(targetOutputPath).catch(() => undefined);
          }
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
