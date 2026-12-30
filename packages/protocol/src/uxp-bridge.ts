import { z } from "zod";
import { ActionLogEntrySchema } from "./action-log.js";
import { ApprovalDecisionSchema, ApprovalRequestSchema } from "./approval.js";
import { PulseErrorCodeSchema } from "./errors.js";
import { HostCapabilitiesSchema } from "./host-adapter.js";
import { LiveContextSummarySchema } from "./live-context.js";
import { ClientIdSchema, PermissionTierSchema } from "./rpc.js";

const BASE64URL_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const BASE64URL_SHA256_TAG_RE = /^[A-Za-z0-9_-]{43}$/;

export const PremiereRuntimeSchema = z.enum(["cep", "uxp"]);
export type PremiereRuntime = z.infer<typeof PremiereRuntimeSchema>;

export const UXP_BRIDGE_PROTOCOL_VERSION = 1 as const;

export const UxpBridgeNonceSchema = z
  .string()
  .regex(BASE64URL_NONCE_RE, "Expected base64url nonce (16-128 chars)");

export const UxpBridgeMacSchema = z
  .string()
  .regex(BASE64URL_SHA256_TAG_RE, "Expected base64url 32-byte HMAC-SHA256 tag (43 chars)");

export const UxpPanelConnectionStateSchema = z.enum([
  "offline",
  "listening",
  "connected",
  "locked",
]);
export type UxpPanelConnectionState = z.infer<typeof UxpPanelConnectionStateSchema>;

export const UxpPanelPairingDisplaySchema = z
  .object({
    clientId: ClientIdSchema,
    pin: z.string().min(1),
    pairingKey: z.string().min(1),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type UxpPanelPairingDisplay = z.infer<typeof UxpPanelPairingDisplaySchema>;

export const UxpPanelStateSnapshotSchema = z
  .object({
    connectionState: UxpPanelConnectionStateSchema,
    port: z.number().int().min(1).max(65535).nullable(),
    bridgePort: z.number().int().min(1).max(65535).nullable(),
    connectedClients: z.array(z.string().min(1)),
    pairedClients: z.array(z.string().min(1)),
    capabilities: HostCapabilitiesSchema.nullable(),
    actionLogs: z.array(ActionLogEntrySchema),
    liveContext: LiveContextSummarySchema.nullable(),
    pendingApproval: ApprovalRequestSchema.nullable(),
    confirmMutations: z.boolean(),
    allowDestructive: z.boolean(),
    approveAllUntil: z.number().int().nonnegative().nullable(),
    activePairing: UxpPanelPairingDisplaySchema.nullable(),
    lastError: z.string().nullable(),
  })
  .strict();
export type UxpPanelStateSnapshot = z.infer<typeof UxpPanelStateSnapshotSchema>;

export const UxpPanelCommandSchema = z.discriminatedUnion("command", [
  z
    .object({
      command: z.literal("start_pairing"),
      clientId: ClientIdSchema,
    })
    .strict(),
  z
    .object({
      command: z.literal("cancel_pairing"),
    })
    .strict(),
  z
    .object({
      command: z.literal("revoke_client"),
      clientId: ClientIdSchema,
    })
    .strict(),
  z
    .object({
      command: z.literal("resolve_approval"),
      requestId: z.string().min(1),
      decision: ApprovalDecisionSchema,
    })
    .strict(),
  z
    .object({
      command: z.literal("set_confirm_mutations"),
      enabled: z.boolean(),
    })
    .strict(),
  z
    .object({
      command: z.literal("set_allow_destructive"),
      enabled: z.boolean(),
    })
    .strict(),
  z
    .object({
      command: z.literal("approve_all_window"),
      durationMs: z.number().finite().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal("clear_logs"),
    })
    .strict(),
  z
    .object({
      command: z.literal("scan_assets"),
    })
    .strict(),
]);
export type UxpPanelCommand = z.infer<typeof UxpPanelCommandSchema>;

export const UxpRpcContextSchema = z
  .object({
    requestId: z.string().min(1),
    clientId: ClientIdSchema,
    tier: PermissionTierSchema,
  })
  .strict();
export type UxpRpcContext = z.infer<typeof UxpRpcContextSchema>;

export const UxpRpcErrorSchema = z
  .object({
    code: PulseErrorCodeSchema,
    message: z.string().min(1),
    details: z.unknown().optional(),
  })
  .strict();
export type UxpRpcError = z.infer<typeof UxpRpcErrorSchema>;

export const UxpHelloMessageSchema = z
  .object({
    type: z.literal("uxp_hello"),
    protocolVersion: z.literal(UXP_BRIDGE_PROTOCOL_VERSION),
    panelNonce: UxpBridgeNonceSchema,
    hostVersion: z.string().min(1),
    capabilities: HostCapabilitiesSchema,
  })
  .strict();
export type UxpHelloMessage = z.infer<typeof UxpHelloMessageSchema>;

export const UxpChallengeMessageSchema = z
  .object({
    type: z.literal("uxp_challenge"),
    protocolVersion: z.literal(UXP_BRIDGE_PROTOCOL_VERSION),
    bridgeNonce: UxpBridgeNonceSchema,
    bridgeMac: UxpBridgeMacSchema,
  })
  .strict();
export type UxpChallengeMessage = z.infer<typeof UxpChallengeMessageSchema>;

export const UxpAuthMessageSchema = z
  .object({
    type: z.literal("uxp_auth"),
    protocolVersion: z.literal(UXP_BRIDGE_PROTOCOL_VERSION),
    panelMac: UxpBridgeMacSchema,
  })
  .strict();
export type UxpAuthMessage = z.infer<typeof UxpAuthMessageSchema>;

export const UxpReadyMessageSchema = z
  .object({
    type: z.literal("uxp_ready"),
    protocolVersion: z.literal(UXP_BRIDGE_PROTOCOL_VERSION),
    sessionId: z.string().min(1),
  })
  .strict();
export type UxpReadyMessage = z.infer<typeof UxpReadyMessageSchema>;

export const UxpRpcRequestMessageSchema = z
  .object({
    type: z.literal("uxp_rpc_request"),
    id: z.string().min(1),
    method: z.string().min(1),
    params: z.unknown(),
    ctx: UxpRpcContextSchema,
  })
  .strict();
export type UxpRpcRequestMessage = z.infer<typeof UxpRpcRequestMessageSchema>;

const UxpRpcResponseBaseSchema = z
  .object({
    type: z.literal("uxp_rpc_response"),
    id: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: UxpRpcErrorSchema.optional(),
  })
  .strict();

function validateUxpRpcResponse(
  val: z.infer<typeof UxpRpcResponseBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  if (val.ok) {
    if (val.error !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["error"],
        message: "uxp_rpc_response with ok: true must not include 'error'",
      });
    }
  } else {
    if (val.error === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["error"],
        message: "uxp_rpc_response with ok: false must include 'error'",
      });
    }
    if (val.result !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["result"],
        message: "uxp_rpc_response with ok: false must not include 'result'",
      });
    }
  }
}

export const UxpRpcResponseMessageSchema =
  UxpRpcResponseBaseSchema.superRefine(validateUxpRpcResponse);
export type UxpRpcResponseMessage = z.infer<typeof UxpRpcResponseMessageSchema>;

export const UxpEventMessageSchema = z
  .object({
    type: z.literal("uxp_event"),
    event: z.string().min(1),
    payload: z.unknown(),
  })
  .strict();
export type UxpEventMessage = z.infer<typeof UxpEventMessageSchema>;

export const UxpPanelStateMessageSchema = z
  .object({
    type: z.literal("uxp_panel_state"),
    snapshot: UxpPanelStateSnapshotSchema,
  })
  .strict();
export type UxpPanelStateMessage = z.infer<typeof UxpPanelStateMessageSchema>;

export const UxpPanelCommandMessageSchema = z
  .object({
    type: z.literal("uxp_panel_command"),
    command: UxpPanelCommandSchema,
  })
  .strict();
export type UxpPanelCommandMessage = z.infer<typeof UxpPanelCommandMessageSchema>;

export const UxpErrorMessageSchema = z
  .object({
    type: z.literal("uxp_error"),
    code: PulseErrorCodeSchema,
    message: z.string().min(1),
  })
  .strict();
export type UxpErrorMessage = z.infer<typeof UxpErrorMessageSchema>;

export const UxpBridgeMessageSchema = z
  .discriminatedUnion("type", [
    UxpHelloMessageSchema,
    UxpChallengeMessageSchema,
    UxpAuthMessageSchema,
    UxpReadyMessageSchema,
    UxpRpcRequestMessageSchema,
    UxpRpcResponseBaseSchema,
    UxpEventMessageSchema,
    UxpPanelStateMessageSchema,
    UxpPanelCommandMessageSchema,
    UxpErrorMessageSchema,
  ])
  .superRefine((msg, ctx) => {
    if (msg.type === "uxp_rpc_response") {
      validateUxpRpcResponse(msg, ctx);
    }
  });
export type UxpBridgeMessage = z.infer<typeof UxpBridgeMessageSchema>;
