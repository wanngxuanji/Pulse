import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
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
  PULSE_EVENTS,
  PulseError,
  type AeLayerPropertiesResult,
  type AeMethod,
  type PermissionTier,
  type RpcNotification,
} from "@pulse/protocol";
import { readAndConsumeVisionHandoffFile } from "@pulse/security";
import { extractAeProjectStyle } from "@pulse/skill-manager";
import { z } from "zod";

export const AE_LIVE_CONTEXT_RESOURCE_URI = "pulse://ae/live-context";

export interface AeRpcInvoker {
  invoke<TParams, TResult>(
    method: string,
    params: TParams,
    opts: { tier: PermissionTier; timeoutMs?: number },
  ): Promise<TResult>;
  onNotification?(listener: (notification: RpcNotification) => void): () => void;
}

const EmptyParamsSchema = z.object({});

const READ_TIMEOUT_MS = 30_000;
const CAPTURE_FRAME_TIMEOUT_MS = 45_000;
const CAPTURE_CLIP_TIMEOUT_MS = 95_000;
const RENDER_OVERLAY_TIMEOUT_MS = 125_000;
const MUTATION_TIMEOUT_MS = 75_000;

const AeCaptureFramePublicParamsSchema = AeCaptureFrameParamsSchema.omit({
  quality: true,
  transferMode: true,
})
  .extend({
    format: z.enum(["png"]).default("png"),
  })
  .strict();

const AeExtractProjectStyleParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    layerLimit: z.number().int().positive().max(200).default(100),
    inspectLayerProperties: z.boolean().default(false),
    maxInspectedLayers: z.number().int().min(1).max(25).default(10),
    maxDepth: z.number().int().min(1).max(8).default(4),
  })
  .strict();

function timeoutMsForTier(tier: PermissionTier): number {
  return tier === "read" ? READ_TIMEOUT_MS : MUTATION_TIMEOUT_MS;
}

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  idempotentHint: true,
} as const;

const MUTATE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
} as const;

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
} as const;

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

const READ_METHODS = new Set<string>([
  AE_METHODS.HEALTH_CHECK,
  AE_METHODS.GET_PROJECT_STATE,
  AE_METHODS.LIST_EFFECTS,
  AE_METHODS.LIST_FONTS,
  AE_METHODS.SAMPLE_COMP,
  AE_METHODS.GET_COMP_DETAIL,
  AE_METHODS.GET_LAYER_PROPERTIES,
  AE_METHODS.GET_LIVE_CONTEXT,
  AE_METHODS.GET_EDIT_CONTEXT,
  AE_METHODS.CAPTURE_FRAME,
  AE_METHODS.CAPTURE_CLIP,
]);

/**
 * Resolves the fail-closed permission tier for an After Effects RPC method and payload,
 * matching `AeCepHostAdapter` / `resolveAeMethodTier` (including `$stepId` indirection).
 */
export function resolveAeToolTier(method: AeMethod, params?: unknown): PermissionTier {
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
          if (resolveAeToolTier(stepMethod as AeMethod, stepParams) === "destructive") {
            return "destructive";
          }
        }
      }
    }
    return "mutate";
  }

  return READ_METHODS.has(method) ? "read" : "mutate";
}

export function formatToolError(err: unknown): CallToolResult {
  if (err instanceof PulseError) {
    let hint = "";
    switch (err.code) {
      case "ERR_HOST_UNREACHABLE":
        hint =
          " Open Adobe After Effects and launch the Pulse panel via Window > Extensions > Pulse, then retry.";
        break;
      case "ERR_AUTH_REVOKED":
        hint =
          " Re-pair this MCP client in the Pulse panel (Window > Extensions > Pulse) to issue a new credential.";
        break;
      case "ERR_PERMISSION_DENIED":
        hint =
          " The action was denied in the Pulse panel or blocked by the active security policy.";
        break;
      case "ERR_APPROVAL_TIMEOUT":
        hint = " The approval prompt in the Pulse panel timed out before a decision was made.";
        break;
      default:
        break;
    }

    return {
      isError: true,
      content: [{ type: "text", text: `${err.code}: ${err.message}${hint}` }],
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `ERR_HOST_EXECUTION: ${message}` }],
  };
}

function validateResult<T>(
  method: AeMethod,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  raw: unknown,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `Invalid response payload from host for '${method}'`,
    );
  }
  return parsed.data;
}

function unwrapEffectsSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current: z.ZodTypeAny = schema;
  while (current instanceof z.ZodEffects) {
    current = current.innerType() as z.ZodTypeAny;
  }
  return current;
}

interface ToolProgressExtra {
  _meta?: {
    progressToken?: string | number;
  };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

async function emitProgressNotification(
  extra: ToolProgressExtra | undefined,
  progress: number,
  total: number,
  message: string,
): Promise<void> {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || typeof extra?.sendNotification !== "function") {
    return;
  }
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        total,
        message,
      },
    });
  } catch {
    // Ignore progress delivery errors so clients that ignore progress never break tool calls.
  }
}

interface JsonToolSpec<TResult> {
  name: string;
  description: string;
  method: AeMethod;
  annotations: typeof READ_ANNOTATIONS | typeof MUTATE_ANNOTATIONS | typeof DESTRUCTIVE_ANNOTATIONS;
  inputSchema: z.ZodTypeAny;
  advertisedSchema?: z.ZodTypeAny | z.ZodRawShape;
  resultSchema: z.ZodType<TResult>;
  timeoutMs?: number;
  progressMessages?: {
    start: string;
    complete: string;
  };
}

function registerJsonTool<TResult>(
  server: McpServer,
  invoker: AeRpcInvoker,
  spec: JsonToolSpec<TResult>,
): void {
  // Unwrap ZodEffects so MCP SDK exposes full JSON Schema properties in tools/list,
  // while still validating against the full refined schema in the handler below.
  const advertisedSchema = spec.advertisedSchema ?? unwrapEffectsSchema(spec.inputSchema);
  server.registerTool(
    spec.name,
    {
      description: spec.description,
      inputSchema: advertisedSchema as z.ZodTypeAny,
      annotations: spec.annotations,
    },
    async (args: unknown, extra: unknown) => {
      try {
        const parsedParams = spec.inputSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const progressExtra = extra as ToolProgressExtra | undefined;
        if (spec.progressMessages) {
          await emitProgressNotification(progressExtra, 0, 100, spec.progressMessages.start);
        }
        const tier = resolveAeToolTier(spec.method, parsedParams.data);
        const raw = await invoker.invoke<unknown, unknown>(spec.method, parsedParams.data, {
          tier,
          timeoutMs: spec.timeoutMs ?? timeoutMsForTier(tier),
        });
        const validated = validateResult(spec.method, spec.resultSchema, raw);
        if (spec.progressMessages) {
          await emitProgressNotification(progressExtra, 100, 100, spec.progressMessages.complete);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}

/**
 * Registers After Effects MCP resources (live context) and forwards CEP push notifications
 * into MCP `notifications/resources/updated` events.
 */
export function registerAeResources(server: McpServer, invoker: AeRpcInvoker): void {
  server.registerResource(
    "ae_live_context",
    AE_LIVE_CONTEXT_RESOURCE_URI,
    {
      title: "After Effects Live Context",
      description:
        "Live Adobe After Effects active composition, playhead timecode, work area bounds, and currently selected layers.",
      mimeType: "application/json",
    },
    async () => {
      const raw = await invoker.invoke(
        AE_METHODS.GET_LIVE_CONTEXT,
        {},
        { tier: "read", timeoutMs: READ_TIMEOUT_MS },
      );
      const validated = validateResult(
        AE_METHODS.GET_LIVE_CONTEXT,
        AeGetLiveContextResultSchema,
        raw,
      );
      return {
        contents: [
          {
            uri: AE_LIVE_CONTEXT_RESOURCE_URI,
            mimeType: "application/json",
            text: JSON.stringify(validated, null, 2),
          },
        ],
      };
    },
  );

  if (typeof invoker.onNotification === "function") {
    const unsubscribe = invoker.onNotification((notification) => {
      if (notification.method === PULSE_EVENTS.LIVE_CONTEXT_UPDATED && server.isConnected()) {
        void server.server
          .sendResourceUpdated({ uri: AE_LIVE_CONTEXT_RESOURCE_URI })
          .catch(() => undefined);
      }
    });
    const previousOnClose = server.server.onclose;
    server.server.onclose = () => {
      unsubscribe();
      previousOnClose?.();
    };
  }
}

export interface RegisterAeToolsOptions {
  visionHandoffDir?: string;
}

/** Registers all 28 dedicated After Effects MCP tools on the provided `McpServer`. */
export function registerAeTools(
  server: McpServer,
  invoker: AeRpcInvoker,
  options?: RegisterAeToolsOptions,
): void {
  registerJsonTool(server, invoker, {
    name: "ae_health_check",
    description:
      "Check connectivity with Adobe After Effects and verify scripting write permissions and active project state.",
    method: AE_METHODS.HEALTH_CHECK,
    annotations: READ_ANNOTATIONS,
    inputSchema: EmptyParamsSchema,
    resultSchema: AeHealthCheckResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_project_state",
    description:
      "Inspect the open After Effects project, including project name, path, active composition, and composition list.",
    method: AE_METHODS.GET_PROJECT_STATE,
    annotations: READ_ANNOTATIONS,
    inputSchema: EmptyParamsSchema,
    resultSchema: AeProjectStateSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_list_effects",
    description:
      "List installed After Effects effects (including third-party plugins) with optional built-in toggle and search filter.",
    method: AE_METHODS.LIST_EFFECTS,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeListEffectsParamsSchema,
    resultSchema: AeListEffectsResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_comp_detail",
    description:
      "Inspect a composition and paginate through its layer summaries (index, type, timing, parent, applied effects, blendMode, trackMatteType/matteLayerIndex, 3D/motionBlur/solo/shy/locked flags, and precomp sourceCompId/sourceName).",
    method: AE_METHODS.GET_COMP_DETAIL,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeGetCompDetailParamsSchema,
    resultSchema: AeCompDetailResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_layer_properties",
    description:
      "Read a layer's property tree (transform, effects, values, keyframe counts, expressions, and isModified) up to maxDepth (1–12), with optional includeKeyframes (capped by maxKeyframesPerProperty), includeShapePaths (Bezier paths and TextDocument typography), and nonDefaultOnly filtering.",
    method: AE_METHODS.GET_LAYER_PROPERTIES,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeGetLayerPropertiesParamsSchema,
    resultSchema: AeLayerPropertiesResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_live_context",
    description:
      "Read live After Effects context for the active or targeted composition: playhead timecode, work area bounds, saved project path, and selected layers.",
    method: AE_METHODS.GET_LIVE_CONTEXT,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeGetLiveContextParamsSchema,
    resultSchema: AeGetLiveContextResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_edit_context",
    description:
      "Compound read-only edit context for the active or targeted After Effects composition in a single round-trip: live context, capped layer summaries, and detailed layer properties for selected layers.",
    method: AE_METHODS.GET_EDIT_CONTEXT,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeGetEditContextParamsSchema,
    advertisedSchema: AeGetEditContextParamsSchema.shape,
    resultSchema: AeGetEditContextResultSchema,
  });

  server.registerTool(
    "ae_capture_frame",
    {
      description:
        "Render a composition frame (or multi-timestamp contact sheet via times/columns) from After Effects as PNG (PNG-only) and return it as a native MCP image alongside frame metadata.",
      inputSchema: AeCaptureFramePublicParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsedParams = AeCaptureFramePublicParamsSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const raw = await invoker.invoke(
          AE_METHODS.CAPTURE_FRAME,
          { ...parsedParams.data, transferMode: "file" },
          {
            tier: "read",
            timeoutMs: CAPTURE_FRAME_TIMEOUT_MS,
          },
        );
        const result = validateResult(AE_METHODS.CAPTURE_FRAME, AeCaptureFrameResultSchema, raw);
        let base64Data: string;
        if (result.framePath && result.sha256) {
          const pngBytes = await readAndConsumeVisionHandoffFile(
            result.framePath,
            result.sha256,
            options?.visionHandoffDir !== undefined
              ? { handoffDir: options.visionHandoffDir }
              : undefined,
          );
          base64Data = pngBytes.toString("base64");
        } else if (result.base64) {
          base64Data = result.base64;
        } else {
          throw new PulseError("ERR_HOST_EXECUTION", "Captured frame response missing image data");
        }
        return {
          content: [
            {
              type: "image",
              data: base64Data,
              mimeType: result.mimeType,
            },
            {
              type: "text",
              text: JSON.stringify(
                {
                  compName: result.compName,
                  time: result.time,
                  ...(result.times !== undefined ? { times: result.times } : {}),
                  ...(result.isContactSheet !== undefined
                    ? { isContactSheet: result.isContactSheet }
                    : {}),
                  width: result.width,
                  height: result.height,
                  mimeType: result.mimeType,
                  byteLength: result.byteLength,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "ae_capture_clip",
    {
      description:
        "Capture a short (<=30s) After Effects composition preview clip via aerender (with automatic GPU OOM software fallback, optional FFmpeg QA, and an opaque PNG filmstrip contact sheet; degrades cleanly to filmstrip_fallback when the project is unsaved or aerender is unavailable).",
      inputSchema: unwrapEffectsSchema(AeCaptureClipParamsSchema),
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown, extra: unknown) => {
      try {
        const parsedParams = AeCaptureClipParamsSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const progressExtra = extra as ToolProgressExtra | undefined;
        await emitProgressNotification(
          progressExtra,
          0,
          100,
          "Starting After Effects clip preview capture...",
        );
        const raw = await invoker.invoke(AE_METHODS.CAPTURE_CLIP, parsedParams.data, {
          tier: "read",
          timeoutMs: CAPTURE_CLIP_TIMEOUT_MS,
        });
        const result = validateResult(AE_METHODS.CAPTURE_CLIP, AeCaptureClipResultSchema, raw);
        await emitProgressNotification(
          progressExtra,
          100,
          100,
          "After Effects clip preview capture complete.",
        );

        const metadata: Record<string, unknown> = {
          compName: result.compName,
          mode: result.mode,
          startSec: result.startSec,
          endSec: result.endSec,
          durationSec: result.durationSec,
          width: result.width,
          height: result.height,
          clipPath: result.clipPath,
          mimeType: result.mimeType,
          byteLength: result.byteLength,
          usedSoftwareFallback: result.usedSoftwareFallback,
          ...(result.qa ? { qa: result.qa } : {}),
          ...(result.filmstrip
            ? {
                filmstrip: {
                  mimeType: result.filmstrip.mimeType,
                  width: result.filmstrip.width,
                  height: result.filmstrip.height,
                  times: result.filmstrip.times,
                  byteLength: result.filmstrip.byteLength,
                },
              }
            : {}),
          warnings: result.warnings,
        };

        const content: CallToolResult["content"] = [
          {
            type: "text",
            text: JSON.stringify(metadata, null, 2),
          },
        ];

        if (result.filmstrip) {
          content.push({
            type: "image",
            mimeType: result.filmstrip.mimeType,
            data: result.filmstrip.base64,
          });
        }

        return { content };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  registerJsonTool(server, invoker, {
    name: "ae_create_comp",
    description:
      "Create a new composition in After Effects with dimensions, frame rate, and duration.",
    method: AE_METHODS.CREATE_COMP,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeCreateCompParamsSchema,
    resultSchema: AeCreateCompResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_add_layer",
    description:
      "Add a solid, text (with optional textStyle/boxSize), shape (with shapeSpec), null, adjustment, camera, light, precomp, or footage layer to a composition.",
    method: AE_METHODS.ADD_LAYER,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeAddLayerParamsSchema,
    resultSchema: AeAddLayerResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_apply_effect",
    description:
      "Add, configure ('set'), enable, disable, or remove ('remove', destructive tier) an effect or .ffx animation preset on a layer.",
    method: AE_METHODS.APPLY_EFFECT,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: AeApplyEffectParamsSchema,
    resultSchema: AeApplyEffectResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_set_property",
    description:
      "Set a layer property value, keyframes (with easing, spring/bounce interpolation, or replaceKeyframes to clear existing keyframes before writing), and/or expression by propertyPath.",
    method: AE_METHODS.SET_PROPERTY,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeSetPropertyParamsSchema,
    resultSchema: AeSetPropertyResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_undo_last",
    description: "Undo the most recent action in After Effects.",
    method: AE_METHODS.UNDO_LAST,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: EmptyParamsSchema,
    resultSchema: AeUndoLastResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_modify_layer",
    description:
      "Update layer flags/timing/blendMode/parent/3D/motionBlur/comp motion blur, reorder, duplicate, or delete ('delete', destructive tier) a layer.",
    method: AE_METHODS.MODIFY_LAYER,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: AeModifyLayerParamsSchema,
    resultSchema: AeModifyLayerResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_precompose",
    description:
      "Precompose one or more layers into a nested composition with optional moveAllAttributes.",
    method: AE_METHODS.PRECOMPOSE,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AePrecomposeParamsSchema,
    resultSchema: AePrecomposeResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_style_text",
    description:
      "Style a text layer's typography (text, font, fontSize, fill/stroke, tracking, leading, justification, caps, faux bold/italic, baselineShift) and optionally apply per-substring rich text characterRanges (AE 24.3+ TextDocument.characterRange).",
    method: AE_METHODS.STYLE_TEXT,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeStyleTextParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeStyleTextParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeStyleTextResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_text_animate",
    description:
      "Add a kinetic text animator (fade_up, slide_in, scale_pop, tracking_reveal, character_offset, blur_in, or custom) with range/wiggly/expression selector and optional clip mask.",
    method: AE_METHODS.TEXT_ANIMATE,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeTextAnimateParamsSchema,
    resultSchema: AeTextAnimateResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_mask_and_matte",
    description:
      "Add a vector mask (rect, ellipse, polygon, bezier) and/or configure a track matte (alpha, luma, inverted, none) on a layer.",
    method: AE_METHODS.MASK_AND_MATTE,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeMaskAndMatteParamsSchema,
    resultSchema: AeMaskAndMatteResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_batch_execute",
    description:
      "Execute up to 50 ordered After Effects steps inside one atomic undo group with step-output chaining ($steps[0].field, $steps.<id>.field, $<id>.field) and optional reviewMotion checks (fails closed to destructive tier if any step is destructive or uses dynamic action indirection).",
    method: AE_METHODS.BATCH_EXECUTE,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: AeBatchExecuteParamsSchema,
    resultSchema: AeBatchExecuteResultSchema,
    progressMessages: {
      start: "Executing After Effects batch...",
      complete: "After Effects batch execution complete.",
    },
  });

  registerJsonTool(server, invoker, {
    name: "ae_render_overlay",
    description:
      "Render an After Effects composition as a durable alpha-channel overlay (.mov via aerender with ProRes 4444 + Alpha or PNG + Alpha and ffprobe alpha verification) or export a Motion Graphics Template (.mogrt) for Premiere Pro round-trips.",
    method: AE_METHODS.RENDER_OVERLAY,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeRenderOverlayParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeRenderOverlayParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeRenderOverlayResultSchema,
    timeoutMs: RENDER_OVERLAY_TIMEOUT_MS,
    progressMessages: {
      start: "Starting After Effects overlay render...",
      complete: "After Effects overlay render complete.",
    },
  });

  registerJsonTool(server, invoker, {
    name: "ae_essential_graphics",
    description:
      "Inspect or manage After Effects Essential Graphics panel controllers (list, add_properties, rename_controller, set_template_name) for Motion Graphics Template (.mogrt) authoring.",
    method: AE_METHODS.ESSENTIAL_GRAPHICS,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeEssentialGraphicsParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeEssentialGraphicsParamsSchema) as z.AnyZodObject)
      .shape,
    resultSchema: AeEssentialGraphicsResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_layout",
    description:
      "Auto-layout and geometry helpers for After Effects compositions: inspect layer local/comp bounds (get_bounds, read tier), recenter anchor points with exact 2D affine visual preservation (set_anchor), align layers to comp/selection/safe zones (align_layers), distribute gaps or centers (distribute_layers), and resize compositions with optional layer pinning/scaling (resize_comp).",
    method: AE_METHODS.LAYOUT,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeLayoutParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeLayoutParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeLayoutResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_shape_ops",
    description:
      "Author and modify multi-group vector shapes in After Effects: add front-to-back vector groups with optional [0,0] comp origin (add_group), add all 10 vector shape operators including Trim Paths, Repeater, Round Corners, Merge/Offset/Wiggle Paths, Wiggle Transform, Pucker & Bloat, Twist, and Zig Zag (add_operator), configure stroke caps/joins/dashes (set_stroke_style), convert Text or AI/vector layers to shapes (create_from_text, create_from_vector), and apply Layer Styles (apply_layer_style). Gradient fills/strokes (ADBE Vector Grad Colors) are refused—use ae_apply_effect with ADBE Ramp or ADBE 4ColorGradient instead.",
    method: AE_METHODS.SHAPE_OPS,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeShapeOpsParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeShapeOpsParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeShapeOpsResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_scene_3d",
    description:
      "Inspect and author After Effects 3D scenes, cameras, 2-null orbit & handheld camera rigs, lights, and comp 3D renderers: inspect_scene (read tier), set_comp_renderer (classic_3d/cinema_4d/advanced_3d with installed-renderer validation), setup_camera (one-node/two-node, focalLength/fovDegrees/zoom, DOF, toWorld focus tracking, lookAt expressions), camera_move (dolly/truck/pedestal/waypoints with spatial auto-bezier disabled to prevent boomerang overshoot, 2-null orbit rig, rack_focus, optional handheld wiggle rig), and setup_light (parallel/spot/point/ambient with shadows, cone, falloff, and ambient/non-spot guards).",
    method: AE_METHODS.SCENE_3D,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: AeScene3dParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeScene3dParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeScene3dResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_list_fonts",
    description:
      "List installed After Effects fonts via app.fonts.allFonts (AE 24.0+, read tier), flattened and deduplicated by PostScript name with optional family/search filtering, substitute font exclusion by default, and offset/limit pagination.",
    method: AE_METHODS.LIST_FONTS,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeListFontsParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeListFontsParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeListFontsResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_sample_comp",
    description:
      "Sample After Effects composition layer property values, active state (enabled and inPoint <= t < outPoint), and optional 2D affine compBounds across multiple timestamps and layers in a single read-only round-trip.",
    method: AE_METHODS.SAMPLE_COMP,
    annotations: READ_ANNOTATIONS,
    inputSchema: AeSampleCompParamsSchema,
    advertisedSchema: (unwrapEffectsSchema(AeSampleCompParamsSchema) as z.AnyZodObject).shape,
    resultSchema: AeSampleCompResultSchema,
  });

  server.registerTool(
    "ae_extract_project_style",
    {
      description:
        "Extract deterministic motion-design telemetry (resolution, composition layer breakdown, expressions, keyframed properties, effect frequencies) from the live After Effects project.",
      inputSchema: AeExtractProjectStyleParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = AeExtractProjectStyleParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const {
          compId,
          compName,
          layerLimit,
          inspectLayerProperties,
          maxInspectedLayers,
          maxDepth,
        } = parsed.data;

        const rawProject = await invoker.invoke(
          AE_METHODS.GET_PROJECT_STATE,
          {},
          { tier: "read", timeoutMs: READ_TIMEOUT_MS },
        );
        const projectState = validateResult(
          AE_METHODS.GET_PROJECT_STATE,
          AeProjectStateSchema,
          rawProject,
        );

        const rawCompDetail = await invoker.invoke(
          AE_METHODS.GET_COMP_DETAIL,
          {
            ...(compId !== undefined ? { compId } : {}),
            ...(compName !== undefined ? { compName } : {}),
            offset: 0,
            limit: layerLimit,
          },
          { tier: "read", timeoutMs: READ_TIMEOUT_MS },
        );
        const compDetail = validateResult(
          AE_METHODS.GET_COMP_DETAIL,
          AeCompDetailResultSchema,
          rawCompDetail,
        );

        const layerProperties: AeLayerPropertiesResult[] = [];
        if (inspectLayerProperties) {
          const targetLayers = compDetail.layers.slice(0, maxInspectedLayers);
          for (const layer of targetLayers) {
            const rawProps = await invoker.invoke(
              AE_METHODS.GET_LAYER_PROPERTIES,
              {
                compId: compDetail.comp.id,
                layerIndex: layer.index,
                maxDepth,
                includeTransform: true,
                includeEffects: true,
              },
              { tier: "read", timeoutMs: READ_TIMEOUT_MS },
            );
            layerProperties.push(
              validateResult(
                AE_METHODS.GET_LAYER_PROPERTIES,
                AeLayerPropertiesResultSchema,
                rawProps,
              ),
            );
          }
        }

        const telemetry = extractAeProjectStyle({
          projectState,
          compDetail,
          layerProperties,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(telemetry, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
