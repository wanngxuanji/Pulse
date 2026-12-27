import { describe, expect, it } from "vitest";
import {
  ActionLogEntrySchema,
  ClientIdSchema,
  EncryptedFrameEnvelopeSchema,
  HostCapabilitiesSchema,
  PermissionTierSchema,
  PulseAppIdSchema,
  PulseError,
  PulseErrorCodeSchema,
  RpcErrorSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  TransportErrorFrameSchema,
  type ExecutionContext,
  type HostAdapter,
} from "../src/index.js";

describe("@pulse/protocol", () => {
  describe("RpcRequestSchema and RpcResponseSchema", () => {
    it("accepts a valid JSON-RPC 2.0 request and rejects missing method or invalid tier", () => {
      const parsed = RpcRequestSchema.parse({
        jsonrpc: "2.0",
        id: "req-1",
        method: "ae.list_effects",
        params: {},
        tier: "read",
      });

      expect(parsed).toEqual({
        jsonrpc: "2.0",
        id: "req-1",
        method: "ae.list_effects",
        params: {},
        tier: "read",
      });

      expect(() =>
        RpcRequestSchema.parse({
          jsonrpc: "2.0",
          id: "req-1",
          params: {},
          tier: "read",
        }),
      ).toThrow();

      expect(() =>
        RpcRequestSchema.parse({
          jsonrpc: "2.0",
          id: "req-1",
          method: "ae.list_effects",
          params: {},
          tier: "admin",
        }),
      ).toThrow();
    });

    it("accepts valid success and error JSON-RPC 2.0 responses and rejects malformed unions", () => {
      const ok = RpcResponseSchema.parse({
        jsonrpc: "2.0",
        id: "req-1",
        result: null,
      });
      expect(ok).toEqual({ jsonrpc: "2.0", id: "req-1", result: null });

      const err = RpcResponseSchema.parse({
        jsonrpc: "2.0",
        id: "req-2",
        error: { code: "ERR_HOST_EXECUTION", message: "Script threw" },
      });
      expect(err).toEqual({
        jsonrpc: "2.0",
        id: "req-2",
        error: { code: "ERR_HOST_EXECUTION", message: "Script threw" },
      });

      expect(() =>
        RpcResponseSchema.parse({
          jsonrpc: "2.0",
          id: "req-3",
        }),
      ).toThrow();

      expect(() =>
        RpcResponseSchema.parse({
          jsonrpc: "2.0",
          id: "req-4",
          result: {},
          error: { code: "ERR_TIMEOUT", message: "Timed out" },
        }),
      ).toThrow();
    });
  });

  describe("ClientIdSchema", () => {
    const invalidClientIds = [
      "",
      ".",
      "..",
      "../evil",
      "..\\evil",
      "a/b",
      "bad id",
      "a:b",
      "a".repeat(129),
    ];

    it("accepts canonical clientIds and rejects traversal, delimiter, whitespace, and overlong values", () => {
      for (const validId of ["claude-code", "agent.ae_1-ok", "a", "a".repeat(128)]) {
        expect(ClientIdSchema.parse(validId)).toBe(validId);
      }
      for (const badId of invalidClientIds) {
        expect(() => ClientIdSchema.parse(badId)).toThrow();
      }
    });

    it("enforces ClientIdSchema on EncryptedFrameEnvelopeSchema and ActionLogEntrySchema", () => {
      const validEnvelope = {
        v: 1,
        clientId: "claude-code",
        timestamp: 1700000000000,
        nonce: "abc1234567890123",
        iv: "base64iv",
        ciphertext: "base64ct",
        authTag: "base64tag",
        hmac: "hexmac",
      };
      const validLog = {
        id: "act-1",
        app: "after-effects",
        clientId: "claude-code",
        method: "ae.apply_effect",
        tier: "mutate",
        summary: "Applying Glow",
        status: "running",
        startedAt: 1700000000000,
      };

      for (const badId of invalidClientIds) {
        expect(() =>
          EncryptedFrameEnvelopeSchema.parse({ ...validEnvelope, clientId: badId }),
        ).toThrow();
        expect(() => ActionLogEntrySchema.parse({ ...validLog, clientId: badId })).toThrow();
      }
    });
  });

  describe("EncryptedFrameEnvelopeSchema", () => {
    it("accepts a valid v1 envelope and rejects v: 2 or empty clientId", () => {
      const validEnvelope = {
        v: 1,
        clientId: "claude-code",
        timestamp: 1700000000000,
        nonce: "abc1234567890123",
        iv: "base64iv",
        ciphertext: "base64ct",
        authTag: "base64tag",
        hmac: "hexmac",
      };

      expect(EncryptedFrameEnvelopeSchema.parse(validEnvelope)).toEqual(validEnvelope);

      expect(() =>
        EncryptedFrameEnvelopeSchema.parse({
          ...validEnvelope,
          v: 2,
        }),
      ).toThrow();

      expect(() =>
        EncryptedFrameEnvelopeSchema.parse({
          ...validEnvelope,
          clientId: "",
        }),
      ).toThrow();
    });
  });

  describe("TransportErrorFrameSchema", () => {
    it("accepts a valid transport_error frame and rejects unknown code or wrong type", () => {
      const validFrame = {
        v: 1,
        type: "transport_error",
        code: "ERR_AUTH_REVOKED",
        message: "Client revoked",
      };

      expect(TransportErrorFrameSchema.parse(validFrame)).toEqual(validFrame);

      expect(() =>
        TransportErrorFrameSchema.parse({
          ...validFrame,
          code: "ERR_SOMETHING_ELSE",
        }),
      ).toThrow();

      expect(() =>
        TransportErrorFrameSchema.parse({
          ...validFrame,
          type: "rpc_error",
        }),
      ).toThrow();
    });
  });

  describe("ActionLogEntrySchema", () => {
    it("accepts running, success, blocked, and error entries and rejects negative durationMs", () => {
      const running = ActionLogEntrySchema.parse({
        id: "act-1",
        app: "after-effects",
        clientId: "claude-code",
        method: "ae.apply_effect",
        tier: "mutate",
        summary: "Applying Glow to Layer 1",
        status: "running",
        startedAt: 1700000000000,
      });
      expect(running.status).toBe("running");

      const success = ActionLogEntrySchema.parse({
        id: "act-1",
        app: "after-effects",
        clientId: "claude-code",
        method: "ae.apply_effect",
        tier: "mutate",
        summary: "Applied Glow to Layer 1",
        status: "success",
        startedAt: 1700000000000,
        durationMs: 42,
        undoToken: "undo-group-1",
      });
      expect(success.undoToken).toBe("undo-group-1");

      const errorEntry = ActionLogEntrySchema.parse({
        id: "act-2",
        app: "premiere",
        clientId: "antigravity",
        method: "pr.delete_bin_items",
        tier: "destructive",
        summary: "Blocked destructive delete",
        status: "error",
        startedAt: 1700000001000,
        durationMs: 0,
        errorCode: "ERR_PERMISSION_DENIED",
        errorMessage: "Destructive tier disabled",
      });
      expect(errorEntry.errorCode).toBe("ERR_PERMISSION_DENIED");

      expect(() =>
        ActionLogEntrySchema.parse({
          id: "act-3",
          app: "premiere",
          clientId: "codex",
          method: "pr.cut_clips",
          tier: "mutate",
          summary: "Invalid duration",
          status: "success",
          startedAt: 1700000002000,
          durationMs: -1,
        }),
      ).toThrow();
    });
  });

  describe("HostCapabilitiesSchema and HostAdapter types", () => {
    it("validates Premiere and After Effects capability profiles", () => {
      const premiere = HostCapabilitiesSchema.parse({
        app: "premiere",
        hostVersion: "25.0.0",
        adapterKind: "cep-es3",
        supportsAtomicUndoGroup: false,
        supportsSequenceSnapshot: true,
        canEnumerateInstalledEffects: true,
        canCaptureFrame: true,
      });
      expect(premiere.supportsAtomicUndoGroup).toBe(false);
      expect(premiere.supportsSequenceSnapshot).toBe(true);

      const ae = HostCapabilitiesSchema.parse({
        app: "after-effects",
        hostVersion: "25.0.0",
        adapterKind: "cep-es3",
        supportsAtomicUndoGroup: true,
        supportsSequenceSnapshot: false,
        canEnumerateInstalledEffects: true,
        canCaptureFrame: true,
      });
      expect(ae.supportsAtomicUndoGroup).toBe(true);
      expect(ae.supportsSequenceSnapshot).toBe(false);
    });

    it("supports ExecutionContext and HostAdapter contract types", async () => {
      const adapter: HostAdapter = {
        async getCapabilities() {
          return {
            app: PulseAppIdSchema.parse("after-effects"),
            hostVersion: "25.0.0",
            adapterKind: "mock",
            supportsAtomicUndoGroup: true,
            supportsSequenceSnapshot: false,
            canEnumerateInstalledEffects: true,
            canCaptureFrame: true,
          };
        },
        async execute<TParams, TResult>(
          _method: string,
          params: TParams,
          _ctx: ExecutionContext,
        ): Promise<TResult> {
          return params as unknown as TResult;
        },
      };

      const caps = await adapter.getCapabilities();
      const ctx: ExecutionContext = {
        requestId: "req-1",
        clientId: "claude-code",
        tier: PermissionTierSchema.parse("read"),
      };
      const out = await adapter.execute<{ ok: boolean }, { ok: boolean }>(
        "ae.ping",
        { ok: true },
        ctx,
      );

      expect(caps.adapterKind).toBe("mock");
      expect(out).toEqual({ ok: true });
    });
  });

  describe("PulseError and all 13 spec error codes", () => {
    it("exposes .code and .toRpcError() cleanly", () => {
      const err = new PulseError("ERR_REPLAY_DETECTED", "Duplicate nonce");
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(PulseError);
      expect(err.code).toBe("ERR_REPLAY_DETECTED");
      expect(err.toRpcError()).toEqual({
        code: "ERR_REPLAY_DETECTED",
        message: "Duplicate nonce",
      });

      const errWithDetails = new PulseError("ERR_TIMESTAMP_SKEW", "Clock skew too high", {
        skewMs: 31_000,
      });
      expect(errWithDetails.details).toEqual({ skewMs: 31_000 });
      expect(errWithDetails.toRpcError()).toEqual({
        code: "ERR_TIMESTAMP_SKEW",
        message: "Clock skew too high",
        details: { skewMs: 31_000 },
      });
    });

    it("normalizes empty or whitespace-only messages to the error code so toRpcError() satisfies RpcErrorSchema", () => {
      const emptyErr = new PulseError("ERR_HOST_EXECUTION", "");
      expect(emptyErr.message).toBe("ERR_HOST_EXECUTION");
      expect(RpcErrorSchema.parse(emptyErr.toRpcError())).toEqual({
        code: "ERR_HOST_EXECUTION",
        message: "ERR_HOST_EXECUTION",
      });

      const whitespaceErr = new PulseError("ERR_TIMEOUT", "   \t\n  ");
      expect(whitespaceErr.message).toBe("ERR_TIMEOUT");
      expect(RpcErrorSchema.parse(whitespaceErr.toRpcError())).toEqual({
        code: "ERR_TIMEOUT",
        message: "ERR_TIMEOUT",
      });
    });

    it("recognizes all 13 spec error codes", () => {
      const allCodes = [
        "ERR_PAIRING_EXPIRED",
        "ERR_PAIRING_INVALID_PIN",
        "ERR_AUTH_INVALID",
        "ERR_AUTH_REVOKED",
        "ERR_REPLAY_DETECTED",
        "ERR_TIMESTAMP_SKEW",
        "ERR_FORBIDDEN_ORIGIN",
        "ERR_HOST_UNREACHABLE",
        "ERR_PERMISSION_DENIED",
        "ERR_APPROVAL_TIMEOUT",
        "ERR_INVALID_PARAMS",
        "ERR_HOST_EXECUTION",
        "ERR_TIMEOUT",
      ];

      for (const code of allCodes) {
        expect(PulseErrorCodeSchema.parse(code)).toBe(code);
      }
      expect(() => PulseErrorCodeSchema.parse("ERR_UNKNOWN")).toThrow();
    });
  });
});
