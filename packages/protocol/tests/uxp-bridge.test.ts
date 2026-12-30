import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as uxpBridgeModule from "../src/uxp-bridge.js";
import {
  PULSE_ERROR_CODES,
  PremiereRuntimeSchema,
  PulseError,
  PulseErrorCodeSchema,
  UXP_BRIDGE_PROTOCOL_VERSION,
  UxpBridgeMessageSchema,
  UxpPanelCommandSchema,
  UxpPanelConnectionStateSchema,
  UxpPanelPairingDisplaySchema,
  UxpPanelStateSnapshotSchema,
  UxpRpcContextSchema,
  UxpRpcResponseMessageSchema,
  type PremiereRuntime,
  type UxpBridgeMessage,
  type UxpPanelCommand,
  type UxpPanelConnectionState,
  type UxpPanelPairingDisplay,
  type UxpPanelStateSnapshot,
  type UxpRpcContext,
} from "../src/index.js";

const VALID_NONCE = "AbCdEfGhIjKlMnOpQrStUvWxYz012345_-";
const VALID_MAC_32B_BASE64URL = "A".repeat(43);

const SAMPLE_CAPABILITIES = {
  app: "premiere" as const,
  hostVersion: "25.6.0",
  adapterKind: "uxp" as const,
  supportsAtomicUndoGroup: true,
  supportsSequenceSnapshot: true,
  canEnumerateInstalledEffects: true,
  canCaptureFrame: true,
};

const SAMPLE_ACTION_LOG = {
  id: "act-1",
  app: "premiere" as const,
  clientId: "claude-code",
  method: "premiere.batch_execute",
  tier: "mutate" as const,
  summary: "Executed 3 timeline steps atomically",
  status: "success" as const,
  startedAt: 1700000000000,
  durationMs: 18,
};

const SAMPLE_LIVE_CONTEXT = {
  app: "premiere" as const,
  hasActiveTarget: true,
  targetName: "Main Edit",
  timecode: "00:00:04:12",
  playheadSec: 4.5,
  selectionCount: 1,
  selectionLabels: ["intro.mp4"],
  updatedAt: 1700000000500,
};

const SAMPLE_APPROVAL = {
  requestId: "req-approve-1",
  clientId: "claude-code",
  method: "premiere.edit_clips",
  tier: "destructive" as const,
  summary: "Remove clip on V1",
  paramsPreview: '{"action":"remove"}',
  requestedAt: 1700000001000,
};

const SAMPLE_PAIRING: UxpPanelPairingDisplay = {
  clientId: "claude-code",
  pin: "482910",
  pairingKey: "pulse-pair-v1.eyJ2IjoxfQ",
  expiresAt: 1700000300000,
};

const SAMPLE_SNAPSHOT: UxpPanelStateSnapshot = {
  connectionState: "connected",
  port: 19421,
  bridgePort: 19423,
  connectedClients: ["claude-code"],
  pairedClients: ["claude-code", "codex"],
  capabilities: SAMPLE_CAPABILITIES,
  actionLogs: [SAMPLE_ACTION_LOG],
  liveContext: SAMPLE_LIVE_CONTEXT,
  pendingApproval: SAMPLE_APPROVAL,
  confirmMutations: true,
  allowDestructive: false,
  approveAllUntil: 1700000300000,
  activePairing: SAMPLE_PAIRING,
  lastError: null,
};

const SAMPLE_RPC_CTX: UxpRpcContext = {
  requestId: "req-42",
  clientId: "claude-code",
  tier: "mutate",
};

function findZodTuplePaths(
  schema: z.ZodTypeAny,
  path = "root",
  visited = new Set<z.ZodTypeAny>(),
): string[] {
  if (visited.has(schema)) {
    return [];
  }
  visited.add(schema);

  const def = (schema as unknown as { _def: Record<string, unknown> })._def;
  const typeName = def.typeName as string | undefined;
  if (typeName === "ZodTuple") {
    return [path];
  }

  const hits: string[] = [];

  if (typeName === "ZodObject") {
    const shapeFn = def.shape as (() => Record<string, z.ZodTypeAny>) | undefined;
    const shape = typeof shapeFn === "function" ? shapeFn() : {};
    for (const [key, child] of Object.entries(shape)) {
      hits.push(...findZodTuplePaths(child, `${path}.${key}`, visited));
    }
  } else if (typeName === "ZodArray" && def.type) {
    hits.push(...findZodTuplePaths(def.type as z.ZodTypeAny, `${path}[]`, visited));
  } else if (
    (typeName === "ZodOptional" ||
      typeName === "ZodNullable" ||
      typeName === "ZodDefault" ||
      typeName === "ZodReadonly" ||
      typeName === "ZodCatch" ||
      typeName === "ZodBranded") &&
    def.innerType
  ) {
    hits.push(...findZodTuplePaths(def.innerType as z.ZodTypeAny, path, visited));
  } else if (typeName === "ZodEffects" && def.schema) {
    hits.push(...findZodTuplePaths(def.schema as z.ZodTypeAny, path, visited));
  } else if (typeName === "ZodUnion" || typeName === "ZodDiscriminatedUnion") {
    const options = def.options as z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny> | undefined;
    const list = Array.isArray(options)
      ? options
      : options instanceof Map
        ? Array.from(options.values())
        : [];
    list.forEach((opt, idx) => {
      hits.push(...findZodTuplePaths(opt, `${path}|${idx}`, visited));
    });
  } else if (typeName === "ZodIntersection") {
    if (def.left) {
      hits.push(...findZodTuplePaths(def.left as z.ZodTypeAny, `${path}&L`, visited));
    }
    if (def.right) {
      hits.push(...findZodTuplePaths(def.right as z.ZodTypeAny, `${path}&R`, visited));
    }
  } else if (typeName === "ZodRecord") {
    if (def.keyType) {
      hits.push(...findZodTuplePaths(def.keyType as z.ZodTypeAny, `${path}<key>`, visited));
    }
    if (def.valueType) {
      hits.push(...findZodTuplePaths(def.valueType as z.ZodTypeAny, `${path}<val>`, visited));
    }
  } else if (typeName === "ZodPipeline") {
    if (def.in) {
      hits.push(...findZodTuplePaths(def.in as z.ZodTypeAny, `${path}>in`, visited));
    }
    if (def.out) {
      hits.push(...findZodTuplePaths(def.out as z.ZodTypeAny, `${path}>out`, visited));
    }
  } else if (typeName === "ZodLazy" && typeof def.getter === "function") {
    hits.push(...findZodTuplePaths((def.getter as () => z.ZodTypeAny)(), `${path}<lazy>`, visited));
  }

  return hits;
}

describe("@pulse/protocol Premiere UXP runtime & bridge schemas", () => {
  describe("ERR_UNSUPPORTED error code", () => {
    it("includes ERR_UNSUPPORTED in PULSE_ERROR_CODES, PulseErrorCodeSchema, and PulseError", () => {
      expect(PULSE_ERROR_CODES).toContain("ERR_UNSUPPORTED");
      expect(PulseErrorCodeSchema.parse("ERR_UNSUPPORTED")).toBe("ERR_UNSUPPORTED");

      const err = new PulseError(
        "ERR_UNSUPPORTED",
        "premiere.place_mogrt is not supported in UXP; use --runtime cep",
      );
      expect(err.code).toBe("ERR_UNSUPPORTED");
      expect(err.toRpcError()).toEqual({
        code: "ERR_UNSUPPORTED",
        message: "premiere.place_mogrt is not supported in UXP; use --runtime cep",
      });
    });
  });

  describe("PremiereRuntimeSchema & protocol version", () => {
    it("accepts 'cep' and 'uxp' and rejects invalid runtimes", () => {
      const cep: PremiereRuntime = PremiereRuntimeSchema.parse("cep");
      const uxp: PremiereRuntime = PremiereRuntimeSchema.parse("uxp");
      expect(cep).toBe("cep");
      expect(uxp).toBe("uxp");
      expect(UXP_BRIDGE_PROTOCOL_VERSION).toBe(1);

      for (const bad of ["es3", "cep12", "uxp5", "", "CEP", "UXP"]) {
        expect(() => PremiereRuntimeSchema.parse(bad)).toThrow();
      }
    });
  });

  describe("UxpPanelConnectionStateSchema, UxpPanelPairingDisplaySchema, UxpPanelStateSnapshotSchema", () => {
    it("validates all 4 connection states and rejects invalid values", () => {
      const states: UxpPanelConnectionState[] = ["offline", "listening", "connected", "locked"];
      for (const state of states) {
        expect(UxpPanelConnectionStateSchema.parse(state)).toBe(state);
      }
      expect(() => UxpPanelConnectionStateSchema.parse("pairing_required")).toThrow();
      expect(() => UxpPanelConnectionStateSchema.parse("")).toThrow();
    });

    it("validates UxpPanelPairingDisplaySchema and enforces .strict()", () => {
      expect(UxpPanelPairingDisplaySchema.parse(SAMPLE_PAIRING)).toEqual(SAMPLE_PAIRING);

      expect(() =>
        UxpPanelPairingDisplaySchema.parse({ ...SAMPLE_PAIRING, clientId: "../bad" }),
      ).toThrow();
      expect(() => UxpPanelPairingDisplaySchema.parse({ ...SAMPLE_PAIRING, pin: "" })).toThrow();
      expect(() =>
        UxpPanelPairingDisplaySchema.parse({ ...SAMPLE_PAIRING, pairingKey: "" }),
      ).toThrow();
      expect(() =>
        UxpPanelPairingDisplaySchema.parse({ ...SAMPLE_PAIRING, expiresAt: -1 }),
      ).toThrow();
      expect(() =>
        UxpPanelPairingDisplaySchema.parse({ ...SAMPLE_PAIRING, extra: true }),
      ).toThrow();
    });

    it("validates full and offline nullable UxpPanelStateSnapshotSchema and enforces .strict()", () => {
      expect(UxpPanelStateSnapshotSchema.parse(SAMPLE_SNAPSHOT)).toEqual(SAMPLE_SNAPSHOT);

      const offlineSnapshot: UxpPanelStateSnapshot = UxpPanelStateSnapshotSchema.parse({
        connectionState: "offline",
        port: null,
        bridgePort: null,
        connectedClients: [],
        pairedClients: [],
        capabilities: null,
        actionLogs: [],
        liveContext: null,
        pendingApproval: null,
        confirmMutations: false,
        allowDestructive: false,
        approveAllUntil: null,
        activePairing: null,
        lastError: "Bridge disconnected",
      });
      expect(offlineSnapshot.connectionState).toBe("offline");
      expect(offlineSnapshot.lastError).toBe("Bridge disconnected");

      expect(() => UxpPanelStateSnapshotSchema.parse({ ...SAMPLE_SNAPSHOT, port: 0 })).toThrow();
      expect(() =>
        UxpPanelStateSnapshotSchema.parse({ ...SAMPLE_SNAPSHOT, bridgePort: 70000 }),
      ).toThrow();
      expect(() =>
        UxpPanelStateSnapshotSchema.parse({ ...SAMPLE_SNAPSHOT, port: 19421.5 }),
      ).toThrow();
      expect(() =>
        UxpPanelStateSnapshotSchema.parse({ ...SAMPLE_SNAPSHOT, approveAllUntil: -10 }),
      ).toThrow();
      expect(() =>
        UxpPanelStateSnapshotSchema.parse({ ...SAMPLE_SNAPSHOT, unknownField: 1 }),
      ).toThrow();
    });
  });

  describe("UxpPanelCommandSchema", () => {
    it("validates all 9 panel command variants and rejects malformed payloads or extra keys", () => {
      const validCommands: UxpPanelCommand[] = [
        { command: "start_pairing", clientId: "claude-code" },
        { command: "cancel_pairing" },
        { command: "revoke_client", clientId: "claude-code" },
        { command: "resolve_approval", requestId: "req-1", decision: "approve" },
        { command: "resolve_approval", requestId: "req-2", decision: "approve_5m" },
        { command: "resolve_approval", requestId: "req-3", decision: "reject" },
        { command: "set_confirm_mutations", enabled: true },
        { command: "set_allow_destructive", enabled: false },
        { command: "approve_all_window" },
        { command: "approve_all_window", durationMs: 300_000 },
        { command: "clear_logs" },
        { command: "scan_assets" },
      ];

      for (const cmd of validCommands) {
        expect(UxpPanelCommandSchema.parse(cmd)).toEqual(cmd);
        expect(() => UxpPanelCommandSchema.parse({ ...cmd, extra: true })).toThrow();
      }

      // Specific field rejections
      expect(() =>
        UxpPanelCommandSchema.parse({ command: "start_pairing", clientId: "../evil" }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({ command: "revoke_client", clientId: "" }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({
          command: "resolve_approval",
          requestId: "",
          decision: "approve",
        }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({
          command: "resolve_approval",
          requestId: "req-1",
          decision: "allow_forever",
        }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({ command: "approve_all_window", durationMs: 0 }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({ command: "approve_all_window", durationMs: -100 }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({ command: "approve_all_window", durationMs: 1.5 }),
      ).toThrow();
      expect(() =>
        UxpPanelCommandSchema.parse({ command: "approve_all_window", durationMs: Number.NaN }),
      ).toThrow();
      expect(() => UxpPanelCommandSchema.parse({ command: "unknown_action" })).toThrow();
    });
  });

  describe("UxpRpcContextSchema", () => {
    it("validates requestId, clientId, tier and enforces .strict()", () => {
      expect(UxpRpcContextSchema.parse(SAMPLE_RPC_CTX)).toEqual(SAMPLE_RPC_CTX);

      expect(() => UxpRpcContextSchema.parse({ ...SAMPLE_RPC_CTX, requestId: "" })).toThrow();
      expect(() =>
        UxpRpcContextSchema.parse({ ...SAMPLE_RPC_CTX, clientId: "bad client" }),
      ).toThrow();
      expect(() => UxpRpcContextSchema.parse({ ...SAMPLE_RPC_CTX, tier: "admin" })).toThrow();
      expect(() => UxpRpcContextSchema.parse({ ...SAMPLE_RPC_CTX, extra: true })).toThrow();
    });
  });

  describe("UxpBridgeMessageSchema", () => {
    it("validates all 10 message variants and rejects extra unknown keys on every variant", () => {
      const validMessages: UxpBridgeMessage[] = [
        {
          type: "uxp_hello",
          protocolVersion: 1,
          panelNonce: VALID_NONCE,
          hostVersion: "25.6.0",
          capabilities: SAMPLE_CAPABILITIES,
        },
        {
          type: "uxp_challenge",
          protocolVersion: 1,
          bridgeNonce: VALID_NONCE,
          bridgeMac: VALID_MAC_32B_BASE64URL,
        },
        {
          type: "uxp_auth",
          protocolVersion: 1,
          panelMac: VALID_MAC_32B_BASE64URL,
        },
        {
          type: "uxp_ready",
          protocolVersion: 1,
          sessionId: "uxp-sess-001",
        },
        {
          type: "uxp_rpc_request",
          id: "rpc-1",
          method: "premiere.health_check",
          params: {},
          ctx: SAMPLE_RPC_CTX,
        },
        {
          type: "uxp_rpc_response",
          id: "rpc-1",
          ok: true,
          result: { ok: true },
        },
        {
          type: "uxp_rpc_response",
          id: "rpc-2",
          ok: false,
          error: {
            code: "ERR_UNSUPPORTED",
            message: "MOGRT placement unavailable in UXP; use --runtime cep",
            details: { fallback: "--runtime cep" },
          },
        },
        {
          type: "uxp_event",
          event: "pulse.live_context_updated",
          payload: SAMPLE_LIVE_CONTEXT,
        },
        {
          type: "uxp_panel_state",
          snapshot: SAMPLE_SNAPSHOT,
        },
        {
          type: "uxp_panel_command",
          command: { command: "scan_assets" },
        },
        {
          type: "uxp_error",
          code: "ERR_AUTH_INVALID",
          message: "HMAC verification failed",
        },
      ];

      for (const msg of validMessages) {
        expect(UxpBridgeMessageSchema.parse(msg)).toEqual(msg);
        expect(() => UxpBridgeMessageSchema.parse({ ...msg, unexpected: "nope" })).toThrow();
      }
    });

    it("enforces base64url nonce/MAC bounds and protocolVersion === 1 on handshake messages", () => {
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_hello",
          protocolVersion: 2,
          panelNonce: VALID_NONCE,
          hostVersion: "25.6.0",
          capabilities: SAMPLE_CAPABILITIES,
        }).success,
      ).toBe(false);

      // Nonce too short, too long, or non-base64url chars
      for (const badNonce of ["short", "a".repeat(129), "invalid+char/nonce=="]) {
        expect(
          UxpBridgeMessageSchema.safeParse({
            type: "uxp_hello",
            protocolVersion: 1,
            panelNonce: badNonce,
            hostVersion: "25.6.0",
            capabilities: SAMPLE_CAPABILITIES,
          }).success,
        ).toBe(false);

        expect(
          UxpBridgeMessageSchema.safeParse({
            type: "uxp_challenge",
            protocolVersion: 1,
            bridgeNonce: badNonce,
            bridgeMac: VALID_MAC_32B_BASE64URL,
          }).success,
        ).toBe(false);
      }

      // MAC wrong length or non-base64url chars
      for (const badMac of ["short", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}+`]) {
        expect(
          UxpBridgeMessageSchema.safeParse({
            type: "uxp_challenge",
            protocolVersion: 1,
            bridgeNonce: VALID_NONCE,
            bridgeMac: badMac,
          }).success,
        ).toBe(false);

        expect(
          UxpBridgeMessageSchema.safeParse({
            type: "uxp_auth",
            protocolVersion: 1,
            panelMac: badMac,
          }).success,
        ).toBe(false);
      }
    });

    it("enforces uxp_rpc_response ok/error invariant strictly", () => {
      // ok: true without error (even with null result) is valid
      expect(
        UxpBridgeMessageSchema.parse({
          type: "uxp_rpc_response",
          id: "rpc-null",
          ok: true,
          result: null,
        }),
      ).toEqual({
        type: "uxp_rpc_response",
        id: "rpc-null",
        ok: true,
        result: null,
      });

      // ok: true with error MUST be rejected on both standalone and union schemas
      for (const schema of [UxpRpcResponseMessageSchema, UxpBridgeMessageSchema]) {
        const res = schema.safeParse({
          type: "uxp_rpc_response",
          id: "rpc-bad-1",
          ok: true,
          result: { ok: true },
          error: { code: "ERR_HOST_EXECUTION", message: "Should not be here" },
        });
        expect(res.success).toBe(false);
        if (!res.success) {
          expect(res.error.issues[0]?.path).toEqual(["error"]);
        }

        // ok: false without error MUST be rejected
        const missingErr = schema.safeParse({
          type: "uxp_rpc_response",
          id: "rpc-bad-2",
          ok: false,
        });
        expect(missingErr.success).toBe(false);
        if (!missingErr.success) {
          expect(missingErr.error.issues[0]?.path).toEqual(["error"]);
        }

        // ok: false with result MUST be rejected
        const errWithResult = schema.safeParse({
          type: "uxp_rpc_response",
          id: "rpc-bad-3",
          ok: false,
          result: { partial: true },
          error: { code: "ERR_HOST_EXECUTION", message: "Failed" },
        });
        expect(errWithResult.success).toBe(false);
        if (!errWithResult.success) {
          expect(errWithResult.error.issues[0]?.path).toEqual(["result"]);
        }

        // ok: false with invalid error code or empty error message MUST be rejected
        expect(
          schema.safeParse({
            type: "uxp_rpc_response",
            id: "rpc-bad-4",
            ok: false,
            error: { code: "ERR_NOT_A_CODE", message: "Nope" },
          }).success,
        ).toBe(false);
        expect(
          schema.safeParse({
            type: "uxp_rpc_response",
            id: "rpc-bad-5",
            ok: false,
            error: { code: "ERR_UNSUPPORTED", message: "" },
          }).success,
        ).toBe(false);
      }
    });

    it("rejects empty ids/methods/events/messages and unknown message types", () => {
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_ready",
          protocolVersion: 1,
          sessionId: "",
        }).success,
      ).toBe(false);
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_rpc_request",
          id: "",
          method: "premiere.health_check",
          params: {},
          ctx: SAMPLE_RPC_CTX,
        }).success,
      ).toBe(false);
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_rpc_request",
          id: "rpc-1",
          method: "",
          params: {},
          ctx: SAMPLE_RPC_CTX,
        }).success,
      ).toBe(false);
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_event",
          event: "",
          payload: {},
        }).success,
      ).toBe(false);
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_error",
          code: "ERR_HOST_UNREACHABLE",
          message: "",
        }).success,
      ).toBe(false);
      expect(
        UxpBridgeMessageSchema.safeParse({
          type: "uxp_unknown",
        }).success,
      ).toBe(false);
    });
  });

  describe("MCP / Gemini prefixItems compatibility (zero ZodTuple)", () => {
    it("contains zero ZodTuple instances anywhere in every exported schema in uxp-bridge.ts", () => {
      // Self-test that findZodTuplePaths detects nested ZodTuple schemas
      const syntheticTuple = z.object({ bad: z.tuple([z.string(), z.number()]) });
      expect(findZodTuplePaths(syntheticTuple, "synthetic")).toEqual(["synthetic.bad"]);

      const exportedSchemas = Object.entries(uxpBridgeModule as Record<string, unknown>).filter(
        (entry): entry is [string, z.ZodTypeAny] => entry[1] instanceof z.ZodType,
      );
      expect(exportedSchemas.length).toBeGreaterThanOrEqual(18);

      for (const [name, schema] of exportedSchemas) {
        expect(findZodTuplePaths(schema, name)).toEqual([]);
      }
    });
  });
});
