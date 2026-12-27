import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AE_METHODS,
  AeAddLayerParamsSchema,
  AeAddLayerResultSchema,
  AeApplyEffectParamsSchema,
  AeApplyEffectResultSchema,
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
  AeProjectStateSchema,
  AeSetPropertyParamsSchema,
  AeSetPropertyResultSchema,
  AeUndoLastResultSchema,
  PulseError,
  PulseErrorCodeSchema,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
} from "@pulse/protocol";
import { z } from "zod";

export type EvalScriptFn = (script: string) => Promise<string>;

export interface AeCepHostAdapterOptions {
  evalScript: EvalScriptFn;
  tempDir?: string;
  evalTimeoutMs?: number;
  captureTimeoutMs?: number;
}

const DEFAULT_EVAL_TIMEOUT_MS = 15_000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 30_000;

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

interface MethodContract {
  paramsSchema: z.ZodTypeAny;
  resultSchema: z.ZodTypeAny;
  allowUndefinedParams?: boolean;
}

const METHOD_CONTRACTS: Record<string, MethodContract> = {
  [AE_METHODS.HEALTH_CHECK]: {
    paramsSchema: EmptyObjectSchema,
    resultSchema: AeHealthCheckResultSchema,
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_PROJECT_STATE]: {
    paramsSchema: EmptyObjectSchema,
    resultSchema: AeProjectStateSchema,
    allowUndefinedParams: true,
  },
  [AE_METHODS.LIST_EFFECTS]: {
    paramsSchema: AeListEffectsParamsSchema,
    resultSchema: AeListEffectsResultSchema,
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_COMP_DETAIL]: {
    paramsSchema: AeGetCompDetailParamsSchema,
    resultSchema: AeCompDetailResultSchema,
    allowUndefinedParams: true,
  },
  [AE_METHODS.GET_LAYER_PROPERTIES]: {
    paramsSchema: AeGetLayerPropertiesParamsSchema,
    resultSchema: AeLayerPropertiesResultSchema,
    allowUndefinedParams: true,
  },
  [AE_METHODS.CREATE_COMP]: {
    paramsSchema: AeCreateCompParamsSchema,
    resultSchema: AeCreateCompResultSchema,
  },
  [AE_METHODS.ADD_LAYER]: {
    paramsSchema: AeAddLayerParamsSchema,
    resultSchema: AeAddLayerResultSchema,
  },
  [AE_METHODS.APPLY_EFFECT]: {
    paramsSchema: AeApplyEffectParamsSchema,
    resultSchema: AeApplyEffectResultSchema,
  },
  [AE_METHODS.SET_PROPERTY]: {
    paramsSchema: AeSetPropertyParamsSchema,
    resultSchema: AeSetPropertyResultSchema,
  },
  [AE_METHODS.UNDO_LAST]: {
    paramsSchema: EmptyObjectSchema,
    resultSchema: AeUndoLastResultSchema,
    allowUndefinedParams: true,
  },
  [AE_METHODS.CAPTURE_FRAME]: {
    paramsSchema: AeCaptureFrameParamsSchema,
    resultSchema: RawCaptureFrameHostResultSchema,
    allowUndefinedParams: true,
  },
};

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
  private readonly captureTimeoutMs: number;

  constructor(options: AeCepHostAdapterOptions) {
    this.evalScript = options.evalScript;
    this.tempDir = options.tempDir ?? os.tmpdir();
    this.evalTimeoutMs = options.evalTimeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS;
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
    const contract = METHOD_CONTRACTS[method];
    if (!contract) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unknown After Effects method: ${method}`);
    }

    const inputParams =
      params === undefined && contract.allowUndefinedParams ? {} : (params as unknown);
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

    const rawData = await this.invokeHost(
      method,
      parsedParams.data,
      this.evalTimeoutMs,
      ctx.signal,
    );
    const parsedResult = contract.resultSchema.safeParse(rawData);
    if (!parsedResult.success) {
      throw new PulseError("ERR_HOST_EXECUTION", `Invalid result payload returned by ${method}`, {
        issues: parsedResult.error.issues,
      });
    }

    return parsedResult.data as TResult;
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

    await fs.mkdir(this.tempDir, { recursive: true });
    const tempPath = path.join(this.tempDir, `pulse-ae-frame-${Date.now()}-${randomUUID()}.png`);

    try {
      const rawData = await this.invokeHost(
        AE_METHODS.CAPTURE_FRAME,
        {
          compId: params.compId,
          compName: params.compName,
          time: params.time,
          scale: params.scale,
          outputPath: tempPath,
        },
        this.captureTimeoutMs,
        ctx.signal,
      );

      const parsedHost = RawCaptureFrameHostResultSchema.safeParse(rawData);
      if (!parsedHost.success) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Invalid result payload returned by ${AE_METHODS.CAPTURE_FRAME}`,
          { issues: parsedHost.error.issues },
        );
      }

      let bytes: Buffer;
      try {
        bytes = await fs.readFile(tempPath);
      } catch (err) {
        throw new PulseError("ERR_HOST_EXECUTION", "Failed to read captured frame PNG", undefined, {
          cause: err,
        });
      }

      if (bytes.byteLength === 0) {
        throw new PulseError("ERR_HOST_EXECUTION", "Captured frame PNG file is empty");
      }

      const finalResult = {
        mimeType: "image/png" as const,
        base64: bytes.toString("base64"),
        width: parsedHost.data.width,
        height: parsedHost.data.height,
        time: parsedHost.data.time,
        compName: parsedHost.data.compName,
        byteLength: bytes.byteLength,
      };

      const validated = AeCaptureFrameResultSchema.safeParse(finalResult);
      if (!validated.success) {
        throw new PulseError("ERR_HOST_EXECUTION", "Captured frame result failed validation", {
          issues: validated.error.issues,
        });
      }

      return validated.data;
    } finally {
      await fs.unlink(tempPath).catch(() => undefined);
    }
  }

  private async invokeHost(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const payloadJson = JSON.stringify({ method, params });
    const script = `__pulseAeDispatch(${encodeExtendScriptStringLiteral(payloadJson)})`;
    const rawResponse = await raceTimeout(this.evalScript(script), timeoutMs, method, signal);
    return decodeHostResponse(rawResponse);
  }
}
