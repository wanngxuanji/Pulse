import { randomBytes } from "node:crypto";
import { EncryptedFrameEnvelopeSchema, PulseError, type RpcRequest } from "@pulse/protocol";
import { describe, expect, it } from "vitest";
import {
  ReplayGuard,
  createPairingBundle,
  decryptFrame,
  encryptFrame,
  redeemPairingBundle,
} from "../src/index.js";

function flipFirstByteBase64Url(value: string): string {
  const bytes = Buffer.from(value, "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return bytes.toString("base64url");
}

function alterOneDigit(pin: string): string {
  const first = Number(pin[0] ?? "0");
  const replacement = String((first + 1) % 10);
  return `${replacement}${pin.slice(1)}`;
}

async function expectPulseError(
  fn: () => unknown | Promise<unknown>,
  expectedCode: PulseError["code"],
): Promise<PulseError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PulseError);
    const pulseErr = err as PulseError;
    expect(pulseErr.code).toBe(expectedCode);
    expect(pulseErr.cause).toBeUndefined();
    return pulseErr;
  }
  throw new Error(`Expected PulseError(${expectedCode}) to be thrown`);
}

describe("@pulse/security crypto core", () => {
  describe("pairing bundles", () => {
    it("creates an encrypted pairing bundle without leaking the raw secret and redeems it", async () => {
      const nowMs = 1_700_000_000_000;
      const bundle = await createPairingBundle({
        app: "after-effects",
        clientId: "client-ae-1",
        nowMs,
      });

      expect(bundle.pin).toMatch(/^\d{6}$/);
      expect(bundle.secret).toBeInstanceOf(Buffer);
      expect(bundle.secret.length).toBe(32);
      expect(bundle.expiresAt).toBe(nowMs + 300_000);
      expect(bundle.pairingKey.startsWith("pulse-pair-v1.")).toBe(true);

      const secretHex = bundle.secret.toString("hex");
      const secretBase64 = bundle.secret.toString("base64");
      const secretBase64Url = bundle.secret.toString("base64url");
      const decodedEnvelopeText = Buffer.from(
        bundle.pairingKey.slice("pulse-pair-v1.".length),
        "base64url",
      ).toString("utf8");

      expect(bundle.pairingKey).not.toContain(secretHex);
      expect(bundle.pairingKey).not.toContain(secretBase64);
      expect(bundle.pairingKey).not.toContain(secretBase64Url);
      expect(decodedEnvelopeText).not.toContain(secretHex);
      expect(decodedEnvelopeText).not.toContain(secretBase64);
      expect(decodedEnvelopeText).not.toContain(secretBase64Url);

      const redeemed = await redeemPairingBundle({
        pairingKey: bundle.pairingKey,
        pin: bundle.pin,
        nowMs: bundle.expiresAt,
      });

      expect(redeemed.app).toBe("after-effects");
      expect(redeemed.clientId).toBe("client-ae-1");
      expect(redeemed.secret.equals(bundle.secret)).toBe(true);
    });

    it("supports an explicit 32-byte secret and custom ttlMs", async () => {
      const nowMs = 1_700_000_000_000;
      const customSecret = randomBytes(32);
      const bundle = await createPairingBundle({
        app: "premiere",
        clientId: "client-pr-1",
        secret: customSecret,
        nowMs,
        ttlMs: 60_000,
      });

      expect(bundle.expiresAt).toBe(nowMs + 60_000);
      const redeemed = await redeemPairingBundle({
        pairingKey: bundle.pairingKey,
        pin: bundle.pin,
        nowMs: nowMs + 60_000,
      });

      expect(redeemed.app).toBe("premiere");
      expect(redeemed.clientId).toBe("client-pr-1");
      expect(redeemed.secret.equals(customSecret)).toBe(true);
    });

    it("rejects wrong PIN with ERR_PAIRING_INVALID_PIN without leaking secrets", async () => {
      const nowMs = 1_700_000_000_000;
      const bundle = await createPairingBundle({
        app: "after-effects",
        clientId: "client-ae-2",
        nowMs,
      });
      const wrongPin = alterOneDigit(bundle.pin);

      const err = await expectPulseError(
        () =>
          redeemPairingBundle({
            pairingKey: bundle.pairingKey,
            pin: wrongPin,
            nowMs: nowMs + 1_000,
          }),
        "ERR_PAIRING_INVALID_PIN",
      );

      expect(err.message).not.toContain(bundle.pin);
      expect(err.message).not.toContain(wrongPin);
      expect(err.message).not.toContain(bundle.secret.toString("hex"));
      expect(err.message).not.toContain(bundle.secret.toString("base64url"));
    });

    it("rejects expired pairing bundle at 5 minutes + 1ms with ERR_PAIRING_EXPIRED", async () => {
      const nowMs = 1_700_000_000_000;
      const bundle = await createPairingBundle({
        app: "premiere",
        clientId: "client-pr-2",
        nowMs,
      });

      await expectPulseError(
        () =>
          redeemPairingBundle({
            pairingKey: bundle.pairingKey,
            pin: bundle.pin,
            nowMs: nowMs + 300_001,
          }),
        "ERR_PAIRING_EXPIRED",
      );
    });

    it("rejects tampered expiresAt via AAD binding with ERR_PAIRING_INVALID_PIN", async () => {
      const nowMs = 1_700_000_000_000;
      const bundle = await createPairingBundle({
        app: "after-effects",
        clientId: "client-ae-3",
        nowMs,
      });

      const prefix = "pulse-pair-v1.";
      const envelope = JSON.parse(
        Buffer.from(bundle.pairingKey.slice(prefix.length), "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      envelope.expiresAt = (envelope.expiresAt as number) + 60_000;
      const tamperedKey = `${prefix}${Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url")}`;

      await expectPulseError(
        () =>
          redeemPairingBundle({
            pairingKey: tamperedKey,
            pin: bundle.pin,
            nowMs: nowMs + 300_001,
          }),
        "ERR_PAIRING_INVALID_PIN",
      );
    });

    it("rejects malformed pairing keys and invalid PIN formats with ERR_PAIRING_INVALID_PIN", async () => {
      await expectPulseError(
        () => redeemPairingBundle({ pairingKey: "bad-prefix.abc", pin: "123456" }),
        "ERR_PAIRING_INVALID_PIN",
      );
      await expectPulseError(
        () => redeemPairingBundle({ pairingKey: "pulse-pair-v1.not-json", pin: "123456" }),
        "ERR_PAIRING_INVALID_PIN",
      );

      const nowMs = 1_700_000_000_000;
      const bundle = await createPairingBundle({
        app: "premiere",
        clientId: "client-pr-3",
        nowMs,
      });
      await expectPulseError(
        () => redeemPairingBundle({ pairingKey: bundle.pairingKey, pin: "12ab56", nowMs }),
        "ERR_PAIRING_INVALID_PIN",
      );
    });

    it("validates createPairingBundle arguments", async () => {
      for (const badId of [
        "",
        ".",
        "..",
        "../evil",
        "..\\evil",
        "a/b",
        "bad id",
        "a:b",
        "a".repeat(129),
      ]) {
        await expectPulseError(
          () =>
            createPairingBundle({
              app: "after-effects",
              clientId: badId,
            }),
          "ERR_INVALID_PARAMS",
        );
      }
      await expectPulseError(
        () =>
          createPairingBundle({
            app: "after-effects",
            clientId: "client-1",
            secret: randomBytes(16),
          }),
        "ERR_INVALID_PARAMS",
      );
      await expectPulseError(
        () =>
          createPairingBundle({
            app: "after-effects",
            clientId: "client-1",
            ttlMs: 0,
          }),
        "ERR_INVALID_PARAMS",
      );
    });
  });

  describe("frame cipher", () => {
    const sampleRequest: RpcRequest = {
      jsonrpc: "2.0",
      id: "req-42",
      method: "ae.list_effects",
      params: { compName: "Main" },
      tier: "read",
    };

    it("encrypts and decrypts a JSON-RPC request envelope round-trip", () => {
      const secret = randomBytes(32);
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard();

      const envelope = encryptFrame(sampleRequest, {
        clientId: "client-ae-1",
        secret,
        nowMs,
      });

      expect(() => EncryptedFrameEnvelopeSchema.parse(envelope)).not.toThrow();
      expect(envelope.v).toBe(1);
      expect(envelope.clientId).toBe("client-ae-1");
      expect(envelope.timestamp).toBe(nowMs);

      const decrypted = decryptFrame<RpcRequest>(envelope, {
        secret,
        replayGuard: guard,
        nowMs: nowMs + 50,
      });

      expect(decrypted).toEqual(sampleRequest);
    });

    it("rejects tampering with ciphertext, iv, authTag, clientId, nonce, timestamp, or hmac", async () => {
      const secret = randomBytes(32);
      const nowMs = 1_700_000_000_000;
      const envelope = encryptFrame(sampleRequest, {
        clientId: "client-ae-1",
        secret,
        nowMs,
      });

      const tamperedEnvelopes = [
        { ...envelope, ciphertext: flipFirstByteBase64Url(envelope.ciphertext) },
        { ...envelope, iv: flipFirstByteBase64Url(envelope.iv) },
        { ...envelope, authTag: flipFirstByteBase64Url(envelope.authTag) },
        { ...envelope, clientId: "client-ae-2" },
        { ...envelope, nonce: flipFirstByteBase64Url(envelope.nonce) },
        { ...envelope, timestamp: envelope.timestamp + 1 },
        { ...envelope, hmac: flipFirstByteBase64Url(envelope.hmac) },
      ];

      const guard = new ReplayGuard();
      for (const tampered of tamperedEnvelopes) {
        const err = await expectPulseError(
          () => decryptFrame(tampered, { secret, replayGuard: guard, nowMs }),
          "ERR_AUTH_INVALID",
        );
        expect(err.message).not.toContain(secret.toString("hex"));
        expect(err.message).not.toContain(secret.toString("base64url"));
      }

      // Unauthenticated tampered frames must not pollute replay cache for the valid envelope.
      expect(decryptFrame<RpcRequest>(envelope, { secret, replayGuard: guard, nowMs })).toEqual(
        sampleRequest,
      );
    });

    it("rejects decryption with a different secret or malformed envelope", async () => {
      const secret = randomBytes(32);
      const wrongSecret = randomBytes(32);
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard();
      const envelope = encryptFrame(sampleRequest, {
        clientId: "client-ae-1",
        secret,
        nowMs,
      });

      await expectPulseError(
        () => decryptFrame(envelope, { secret: wrongSecret, replayGuard: guard, nowMs }),
        "ERR_AUTH_INVALID",
      );

      await expectPulseError(
        () =>
          decryptFrame(
            { ...envelope, hmac: "not!valid!base64url" },
            { secret, replayGuard: guard, nowMs },
          ),
        "ERR_AUTH_INVALID",
      );

      await expectPulseError(
        () =>
          decryptFrame({ ...envelope, v: 2 } as unknown as typeof envelope, {
            secret,
            replayGuard: guard,
            nowMs,
          }),
        "ERR_AUTH_INVALID",
      );
    });

    it("rejects invalid encryptFrame options", async () => {
      for (const badId of [
        "",
        ".",
        "..",
        "../evil",
        "..\\evil",
        "a/b",
        "bad id",
        "a:b",
        "a".repeat(129),
      ]) {
        await expectPulseError(
          () => encryptFrame(sampleRequest, { clientId: badId, secret: randomBytes(32) }),
          "ERR_INVALID_PARAMS",
        );
      }
      await expectPulseError(
        () => encryptFrame(sampleRequest, { clientId: "c1", secret: randomBytes(16) }),
        "ERR_INVALID_PARAMS",
      );
      await expectPulseError(
        () => encryptFrame(undefined, { clientId: "c1", secret: randomBytes(32) }),
        "ERR_INVALID_PARAMS",
      );
    });
  });

  describe("replay guard and timestamp skew", () => {
    it("rejects replayed valid envelope 100ms later with ERR_REPLAY_DETECTED", async () => {
      const secret = randomBytes(32);
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard();
      const envelope = encryptFrame(
        { jsonrpc: "2.0", id: 1, method: "ping", tier: "read" },
        { clientId: "client-1", secret, nowMs },
      );

      expect(decryptFrame(envelope, { secret, replayGuard: guard, nowMs })).toEqual({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        tier: "read",
      });

      await expectPulseError(
        () => decryptFrame(envelope, { secret, replayGuard: guard, nowMs: nowMs + 100 }),
        "ERR_REPLAY_DETECTED",
      );
    });

    it("rejects timestamps 31s in the past or 31s in the future with ERR_TIMESTAMP_SKEW", async () => {
      const secret = randomBytes(32);
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard();

      const pastEnvelope = encryptFrame(
        { ok: true },
        { clientId: "client-1", secret, nowMs: nowMs - 31_000 },
      );
      const futureEnvelope = encryptFrame(
        { ok: true },
        { clientId: "client-1", secret, nowMs: nowMs + 31_000 },
      );
      const exactPastBoundary = encryptFrame(
        { ok: true },
        { clientId: "client-1", secret, nowMs: nowMs - 30_000 },
      );
      const exactFutureBoundary = encryptFrame(
        { ok: true },
        { clientId: "client-1", secret, nowMs: nowMs + 30_000 },
      );

      await expectPulseError(
        () => decryptFrame(pastEnvelope, { secret, replayGuard: guard, nowMs }),
        "ERR_TIMESTAMP_SKEW",
      );
      await expectPulseError(
        () => decryptFrame(futureEnvelope, { secret, replayGuard: guard, nowMs }),
        "ERR_TIMESTAMP_SKEW",
      );

      expect(decryptFrame(exactPastBoundary, { secret, replayGuard: guard, nowMs })).toEqual({
        ok: true,
      });
      expect(decryptFrame(exactFutureBoundary, { secret, replayGuard: guard, nowMs })).toEqual({
        ok: true,
      });
    });

    it("avoids delimiter collisions between clientId and nonce", () => {
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard();

      expect(() => guard.checkAndRecord("a:b", "c", nowMs, nowMs)).not.toThrow();
      expect(() => guard.checkAndRecord("a", "b:c", nowMs, nowMs)).not.toThrow();
    });

    it("fails closed with ERR_REPLAY_DETECTED on live saturation without evicting live nonces or blocking other clients", async () => {
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard({ maxSkewMs: 10_000, maxEntries: 2 });

      guard.checkAndRecord("clientA", "n1", nowMs, nowMs);
      guard.checkAndRecord("clientA", "n2", nowMs, nowMs);

      // (b) Live saturation for clientA fails closed instead of evicting n1/n2.
      await expectPulseError(
        () => guard.checkAndRecord("clientA", "n3", nowMs, nowMs),
        "ERR_REPLAY_DETECTED",
      );
      await expectPulseError(
        () => guard.checkAndRecord("clientA", "n1", nowMs, nowMs),
        "ERR_REPLAY_DETECTED",
      );
      await expectPulseError(
        () => guard.checkAndRecord("clientA", "n2", nowMs, nowMs),
        "ERR_REPLAY_DETECTED",
      );

      // (c) Saturation by clientA does not block clientB.
      expect(() => guard.checkAndRecord("clientB", "b1", nowMs, nowMs)).not.toThrow();
      expect(() => guard.checkAndRecord("clientB", "b2", nowMs, nowMs)).not.toThrow();
    });

    it("reclaims expired entries when a client reaches maxEntries and during periodic pruning", () => {
      const nowMs = 1_700_000_000_000;
      const guard = new ReplayGuard({ maxSkewMs: 10_000, maxEntries: 2 });

      // Record an entry already near expiry (-8s) and a fresh entry (0s).
      guard.checkAndRecord("clientA", "n1", nowMs - 8_000, nowMs);
      guard.checkAndRecord("clientA", "n2", nowMs, nowMs);

      // (a) Advance by 2.001s (before 5s prune interval): n1 is expired and reclaimed at capacity.
      expect(() =>
        guard.checkAndRecord("clientA", "n3", nowMs + 2_001, nowMs + 2_001),
      ).not.toThrow();
      // n2 is still live, so replaying it must still fail.
      expect(() =>
        guard.checkAndRecord("clientA", "n2", nowMs + 2_001, nowMs + 2_001),
      ).toThrowError(PulseError);

      // Advance past maxSkewMs + pruneIntervalMs (10.001s): periodic pruning clears all stale entries.
      expect(() =>
        guard.checkAndRecord("clientA", "n2", nowMs + 10_001, nowMs + 10_001),
      ).not.toThrow();
      expect(() =>
        guard.checkAndRecord("clientA", "n3", nowMs + 12_002, nowMs + 12_002),
      ).not.toThrow();
    });
  });
});
