import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compositePngOverBackground } from "@pulse/media-engine";
import {
  AE_METHODS,
  AeAddLayerParamsSchema,
  AeAddLayerResultSchema,
  AeApplyEffectParamsSchema,
  AeApplyEffectResultSchema,
  AeBatchExecuteParamsSchema,
  AeBatchExecuteResultSchema,
  AeCaptureFrameParamsSchema,
  AeCaptureFrameResultSchema,
  AeCompDetailResultSchema,
  AeCreateCompParamsSchema,
  AeCreateCompResultSchema,
  AeGetCompDetailParamsSchema,
  AeGetLayerPropertiesParamsSchema,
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
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type PermissionTier,
} from "@pulse/protocol";
import { z } from "zod";
import { stitchPngContactSheet } from "./png-contact-sheet.js";

export type EvalScriptFn = (script: string) => Promise<string>;

export interface AeCepHostAdapterOptions {
  evalScript: EvalScriptFn;
  tempDir?: string;
  evalTimeoutMs?: number;
  batchEvalTimeoutMs?: number;
  captureTimeoutMs?: number;
}

const DEFAULT_EVAL_TIMEOUT_MS = 15_000;
const DEFAULT_BATCH_EVAL_TIMEOUT_MS = 75_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 30_000;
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

/**
 * CEP ExtendScript host adapter for Adobe After Effects 2025 (v25.x).
 * Validates all parameters and responses against `@pulse/protocol` schemas.
 */
export class AeCepHostAdapter implements HostAdapter {
  private readonly evalScript: EvalScriptFn;
  private readonly tempDir: string;
  private readonly evalTimeoutMs: number;
  private readonly batchEvalTimeoutMs: number;
  private readonly captureTimeoutMs: number;

  constructor(options: AeCepHostAdapterOptions) {
    this.evalScript = options.evalScript;
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.evalTimeoutMs = options.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;
    this.batchEvalTimeoutMs =
      options.batchEvalTimeoutMs ?? Math.max(this.evalTimeoutMs, DEFAULT_BATCH_EVAL_TIMEOUT_MS);
    this.captureTimeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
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

      const sheetResult = {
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

    const finalResult = {
      mimeType: "image/png" as const,
      base64: single.bytes.toString("base64"),
      width: single.width,
      height: single.height,
      time: single.time,
      compName: single.compName,
      byteLength: single.bytes.byteLength,
    };

    const validated = AeCaptureFrameResultSchema.safeParse(finalResult);
    if (!validated.success) {
      throw new PulseError("ERR_HOST_EXECUTION", "Captured frame result failed validation", {
        issues: validated.error.issues,
      });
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
    const payloadJson = JSON.stringify({ method, params });
    const script = `__pulseAeDispatch(${encodeExtendScriptStringLiteral(payloadJson)})`;
    const rawResponse = await raceTimeout(this.evalScript(script), timeoutMs, method, signal);
    return decodeHostResponse(rawResponse);
  }
}
