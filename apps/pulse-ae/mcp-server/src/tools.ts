import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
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
  type AeMethod,
  type PermissionTier,
} from "@pulse/protocol";
import { z } from "zod";

export interface AeRpcInvoker {
  invoke<TParams, TResult>(
    method: string,
    params: TParams,
    opts: { tier: PermissionTier; timeoutMs?: number },
  ): Promise<TResult>;
}

const EmptyParamsSchema = z.object({});

const READ_TIMEOUT_MS = 30_000;
const CAPTURE_FRAME_TIMEOUT_MS = 45_000;
const MUTATION_TIMEOUT_MS = 75_000;

const AeCaptureFrameMcpParamsSchema = AeCaptureFrameParamsSchema.omit({
  quality: true,
}).extend({
  format: z.enum(["png"]).default("png"),
});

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

function formatToolError(err: unknown): CallToolResult {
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
        hint = " The action was denied in the Pulse panel.";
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

function validateResult<T>(method: AeMethod, schema: z.ZodType<T>, raw: unknown): T {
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

interface JsonToolSpec<TResult> {
  name: string;
  description: string;
  method: AeMethod;
  tier: PermissionTier;
  inputSchema: z.ZodTypeAny;
  resultSchema: z.ZodType<TResult>;
}

function registerJsonTool<TResult>(
  server: McpServer,
  invoker: AeRpcInvoker,
  spec: JsonToolSpec<TResult>,
): void {
  const annotations = spec.tier === "read" ? READ_ANNOTATIONS : MUTATE_ANNOTATIONS;
  // Unwrap ZodEffects so MCP SDK exposes full JSON Schema properties in tools/list,
  // while still validating against the full refined schema in the handler below.
  const advertisedSchema = unwrapEffectsSchema(spec.inputSchema);
  server.registerTool(
    spec.name,
    {
      description: spec.description,
      inputSchema: advertisedSchema,
      annotations,
    },
    async (args: unknown) => {
      try {
        const parsedParams = spec.inputSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const raw = await invoker.invoke<unknown, unknown>(spec.method, parsedParams.data, {
          tier: spec.tier,
          timeoutMs: timeoutMsForTier(spec.tier),
        });
        const validated = validateResult(spec.method, spec.resultSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}

/** Registers all 11 dedicated After Effects MCP tools on the provided `McpServer`. */
export function registerAeTools(server: McpServer, invoker: AeRpcInvoker): void {
  registerJsonTool(server, invoker, {
    name: "ae_health_check",
    description:
      "Check connectivity with Adobe After Effects and verify scripting write permissions and active project state.",
    method: AE_METHODS.HEALTH_CHECK,
    tier: "read",
    inputSchema: EmptyParamsSchema,
    resultSchema: AeHealthCheckResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_project_state",
    description:
      "Inspect the open After Effects project, including project name, path, active composition, and composition list.",
    method: AE_METHODS.GET_PROJECT_STATE,
    tier: "read",
    inputSchema: EmptyParamsSchema,
    resultSchema: AeProjectStateSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_list_effects",
    description:
      "List installed After Effects effects (including third-party plugins) with optional built-in toggle and search filter.",
    method: AE_METHODS.LIST_EFFECTS,
    tier: "read",
    inputSchema: AeListEffectsParamsSchema,
    resultSchema: AeListEffectsResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_comp_detail",
    description:
      "Inspect a composition and paginate through its layer summaries (index, type, timing, parent, applied effects).",
    method: AE_METHODS.GET_COMP_DETAIL,
    tier: "read",
    inputSchema: AeGetCompDetailParamsSchema,
    resultSchema: AeCompDetailResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_get_layer_properties",
    description:
      "Read a layer's property tree (transform, effects, values, keyframe counts, and expressions) up to maxDepth.",
    method: AE_METHODS.GET_LAYER_PROPERTIES,
    tier: "read",
    inputSchema: AeGetLayerPropertiesParamsSchema,
    resultSchema: AeLayerPropertiesResultSchema,
  });

  server.registerTool(
    "ae_capture_frame",
    {
      description:
        "Render a composition frame from After Effects as PNG (PNG-only in M1) and return it as a native MCP image alongside frame metadata.",
      inputSchema: AeCaptureFrameMcpParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsedParams = AeCaptureFrameMcpParamsSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const raw = await invoker.invoke(AE_METHODS.CAPTURE_FRAME, parsedParams.data, {
          tier: "read",
          timeoutMs: CAPTURE_FRAME_TIMEOUT_MS,
        });
        const result = validateResult(AE_METHODS.CAPTURE_FRAME, AeCaptureFrameResultSchema, raw);
        return {
          content: [
            {
              type: "image",
              data: result.base64,
              mimeType: result.mimeType,
            },
            {
              type: "text",
              text: JSON.stringify(
                {
                  compName: result.compName,
                  time: result.time,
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

  registerJsonTool(server, invoker, {
    name: "ae_create_comp",
    description:
      "Create a new composition in After Effects with dimensions, frame rate, and duration.",
    method: AE_METHODS.CREATE_COMP,
    tier: "mutate",
    inputSchema: AeCreateCompParamsSchema,
    resultSchema: AeCreateCompResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_add_layer",
    description:
      "Add a solid, text, shape, null, or adjustment layer to the target or active composition.",
    method: AE_METHODS.ADD_LAYER,
    tier: "mutate",
    inputSchema: AeAddLayerParamsSchema,
    resultSchema: AeAddLayerResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_apply_effect",
    description:
      "Apply an effect to a layer by matchName or displayName (at least one must be provided).",
    method: AE_METHODS.APPLY_EFFECT,
    tier: "mutate",
    inputSchema: AeApplyEffectParamsSchema,
    resultSchema: AeApplyEffectResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_set_property",
    description:
      "Set a layer property value, keyframes (with optional easing), and/or expression by propertyPath.",
    method: AE_METHODS.SET_PROPERTY,
    tier: "mutate",
    inputSchema: AeSetPropertyParamsSchema,
    resultSchema: AeSetPropertyResultSchema,
  });

  registerJsonTool(server, invoker, {
    name: "ae_undo_last",
    description: "Undo the most recent action in After Effects.",
    method: AE_METHODS.UNDO_LAST,
    tier: "mutate",
    inputSchema: EmptyParamsSchema,
    resultSchema: AeUndoLastResultSchema,
  });
}
