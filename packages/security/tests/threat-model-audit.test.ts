import {
  ActionLogEntrySchema,
  EncryptedFrameEnvelopeSchema,
  HostCapabilitiesSchema,
  PulseError,
  RpcRequestSchema,
  RpcResponseSchema,
  SESSION_PROTOCOL_VERSION,
  SessionChallengeFrameSchema,
  SessionReadyFrameSchema,
  TransportErrorFrameSchema,
  type ActionLogEntry,
  type ApprovalDecision,
  type ApprovalRequest,
  type ExecutionContext,
  type HostAdapter,
  type PulseAppId,
  type RpcRequest,
} from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import {
  MemorySecretStore,
  PulseAgentClient,
  PulsePanelServer,
  ReplayGuard,
  computeClientHandshakeMac,
  computeServerHandshakeMac,
  createPairingBundle,
  decryptFrame,
  deriveSessionKey,
  encryptFrame,
  generateHandshakeNonce,
  redeemPairingBundle,
  verifyHandshakeMac,
} from "../src/index.js";

const APP_ID: PulseAppId = "premiere";

interface RecordedHostCall {
  method: string;
  clientId: string;
  tier: ExecutionContext["tier"];
  params: unknown;
}

interface HostHarness {
  adapter: HostAdapter;
  calls: RecordedHostCall[];
  mutations: string[];
}

function createHostHarness(): HostHarness {
  const calls: RecordedHostCall[] = [];
  const mutations: string[] = [];

  const capabilities = HostCapabilitiesSchema.parse({
    app: APP_ID,
    hostVersion: "25.0",
    adapterKind: "mock",
    supportsAtomicUndoGroup: true,
    supportsSequenceSnapshot: true,
    canEnumerateInstalledEffects: true,
    canCaptureFrame: true,
  });

  const adapter: HostAdapter = {
    async getCapabilities() {
      return capabilities;
    },
    async execute<TParams, TResult>(
      method: string,
      params: TParams,
      ctx: ExecutionContext,
    ): Promise<TResult> {
      calls.push({ method, clientId: ctx.clientId, tier: ctx.tier, params });
      if (ctx.tier !== "read") {
        mutations.push(`${ctx.clientId}:${method}`);
      }
      return { ok: true, method, clientId: ctx.clientId } as TResult;
    },
  };

  return { adapter, calls, mutations };
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function flipFirstByteBase64Url(value: string): string {
  const bytes = Buffer.from(value, "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  return bytes.toString("base64url");
}

function alterOneDigit(pin: string, offset = 1): string {
  const first = Number(pin[0] ?? "0");
  const replacement = String((first + offset) % 10);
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

function waitForOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      ws.off("open", onOpen);
      reject(err);
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
  });
}

function waitForNextJsonMessage(ws: WebSocket): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("error", onError);
      ws.off("close", onClose);
    };
    const onMessage = (data: RawData) => {
      cleanup();
      try {
        resolve(JSON.parse(rawDataToString(data)));
      } catch (err) {
        reject(err);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`WebSocket closed before message arrived (code ${code})`));
    };
    ws.once("message", onMessage);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

function closeRawSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      ws.terminate();
      resolve();
    }, 250);
    timer.unref?.();

    ws.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.on("error", () => {});
    ws.terminate();
  });
}

async function performRawHandshake(
  ws: WebSocket,
  app: PulseAppId,
  clientId: string,
  masterSecret: Buffer,
): Promise<Buffer> {
  const clientNonce = generateHandshakeNonce();
  const challengePromise = waitForNextJsonMessage(ws);
  ws.send(
    JSON.stringify({
      v: SESSION_PROTOCOL_VERSION,
      type: "session_hello",
      clientId,
      clientNonce,
    }),
  );
  const challenge = SessionChallengeFrameSchema.parse(await challengePromise);
  expect(challenge.app).toBe(app);
  expect(challenge.clientId).toBe(clientId);

  const ctx = { app, clientId, clientNonce, serverNonce: challenge.serverNonce };
  expect(
    verifyHandshakeMac(computeServerHandshakeMac(masterSecret, ctx), challenge.serverMac),
  ).toBe(true);
  const clientMac = computeClientHandshakeMac(masterSecret, ctx);
  const sessionKey = deriveSessionKey(masterSecret, ctx);

  const readyPromise = waitForNextJsonMessage(ws);
  ws.send(
    JSON.stringify({
      v: SESSION_PROTOCOL_VERSION,
      type: "session_auth",
      clientId,
      clientMac,
    }),
  );
  const ready = SessionReadyFrameSchema.parse(await readyPromise);
  expect(ready.app).toBe(app);
  expect(ready.clientId).toBe(clientId);
  return sessionKey;
}

async function pairClientIntoStores(
  clientId: string,
  stores: MemorySecretStore[],
): Promise<Buffer> {
  const bundle = await createPairingBundle({ app: APP_ID, clientId });
  const redeemed = await redeemPairingBundle({
    pairingKey: bundle.pairingKey,
    pin: bundle.pin,
  });
  expect(redeemed.app).toBe(APP_ID);
  expect(redeemed.clientId).toBe(clientId);
  expect(redeemed.secret.equals(bundle.secret)).toBe(true);

  for (const store of stores) {
    await store.saveAgentSecret(APP_ID, clientId, redeemed.secret);
  }
  bundle.secret.fill(0);
  return redeemed.secret;
}

describe("Pulse v1.0.0 threat-model security audit suite", () => {
  const servers: PulsePanelServer[] = [];
  const clients: PulseAgentClient[] = [];
  const rawSockets: WebSocket[] = [];
  const unsubscribers: Array<() => void> = [];

  function trackServer(server: PulsePanelServer): PulsePanelServer {
    servers.push(server);
    return server;
  }

  function trackClient(client: PulseAgentClient): PulseAgentClient {
    clients.push(client);
    return client;
  }

  function trackRawSocket(ws: WebSocket): WebSocket {
    rawSockets.push(ws);
    return ws;
  }

  function trackUnsubscriber(unsubscribe: () => void): void {
    unsubscribers.push(unsubscribe);
  }

  afterEach(async () => {
    while (unsubscribers.length > 0) {
      unsubscribers.pop()?.();
    }

    const socketsToClose = rawSockets.splice(0);
    await Promise.allSettled(socketsToClose.map((ws) => closeRawSocket(ws)));

    const clientsToClose = clients.splice(0);
    await Promise.allSettled(clientsToClose.map((client) => client.disconnect()));

    const serversToStop = servers.splice(0);
    await Promise.allSettled(serversToStop.map((server) => server.stop()));
  });

  it("Boundary 1 (CSWSH): rejects browser WebSocket upgrade carrying Origin header with HTTP 403 and zero host executions", async () => {
    const secretStore = new MemorySecretStore();
    const host = createHostHarness();
    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore,
        port: 0,
      }),
    );
    const { port } = await server.start();

    let openFired = false;
    const statusCode = await new Promise<number>((resolve, reject) => {
      const ws = trackRawSocket(
        new WebSocket(`ws://127.0.0.1:${port}`, {
          headers: { Origin: "https://evil.example" },
        }),
      );
      const cleanup = () => {
        ws.off("unexpected-response", onUnexpectedResponse);
        ws.off("open", onOpen);
        ws.off("error", onError);
      };
      const onUnexpectedResponse = (
        _req: unknown,
        res: { statusCode?: number; resume(): void },
      ) => {
        cleanup();
        res.resume();
        resolve(res.statusCode ?? 0);
      };
      const onOpen = () => {
        cleanup();
        openFired = true;
        reject(new Error("WebSocket must not open when Origin header is present"));
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      ws.once("unexpected-response", onUnexpectedResponse);
      ws.once("open", onOpen);
      ws.once("error", onError);
    });

    expect(statusCode).toBe(403);
    expect(openFired).toBe(false);
    expect(host.calls).toHaveLength(0);
    expect(host.mutations).toHaveLength(0);
  });

  it("Boundary 2 (Frame Integrity): rejects tampered AES-256-GCM ciphertext, authTag, and HMAC-SHA256 tag without executing host calls", async () => {
    const secretStore = new MemorySecretStore();
    const secret = await pairClientIntoStores("audit-client", [secretStore]);
    const host = createHostHarness();
    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore,
        port: 0,
      }),
    );
    const { port } = await server.start();
    const preHandshakeWs = trackRawSocket(new WebSocket(`ws://127.0.0.1:${port}`));
    let sessionKey: Buffer | null = null;

    try {
      // Unauthenticated encrypted frame sent before handshake must be rejected with ERR_AUTH_INVALID.
      await waitForOpen(preHandshakeWs);
      const preHandshakeFrame = encryptFrame(
        RpcRequestSchema.parse({
          jsonrpc: "2.0",
          id: "pre-handshake-1",
          method: "premiere.edit_clips",
          params: { action: "trim" },
          tier: "mutate",
        }),
        { clientId: "audit-client", secret },
      );
      const preHandshakeReply = waitForNextJsonMessage(preHandshakeWs);
      preHandshakeWs.send(JSON.stringify(preHandshakeFrame));
      expect(TransportErrorFrameSchema.parse(await preHandshakeReply).code).toBe(
        "ERR_AUTH_INVALID",
      );
      expect(host.calls).toHaveLength(0);

      const ws = trackRawSocket(new WebSocket(`ws://127.0.0.1:${port}`));
      await waitForOpen(ws);
      sessionKey = await performRawHandshake(ws, APP_ID, "audit-client", secret);

      const rpcReq: RpcRequest = RpcRequestSchema.parse({
        jsonrpc: "2.0",
        id: "tamper-1",
        method: "premiere.edit_clips",
        params: { action: "trim" },
        tier: "mutate",
      });

      const validEnvelope = EncryptedFrameEnvelopeSchema.parse(
        encryptFrame(rpcReq, { clientId: "audit-client", secret: sessionKey }),
      );

      const tamperedVariants = [
        {
          label: "tampered ciphertext",
          frame: {
            ...validEnvelope,
            ciphertext: flipFirstByteBase64Url(validEnvelope.ciphertext),
          },
        },
        {
          label: "tampered GCM authTag",
          frame: {
            ...validEnvelope,
            authTag: flipFirstByteBase64Url(validEnvelope.authTag),
          },
        },
        {
          label: "tampered HMAC-SHA256 tag",
          frame: {
            ...validEnvelope,
            hmac: flipFirstByteBase64Url(validEnvelope.hmac),
          },
        },
      ];

      for (const variant of tamperedVariants) {
        const replyPromise = waitForNextJsonMessage(ws);
        ws.send(JSON.stringify(variant.frame));
        const errorFrame = TransportErrorFrameSchema.parse(await replyPromise);
        expect(errorFrame.code, variant.label).toBe("ERR_AUTH_INVALID");
      }

      // Zero host calls executed across all tampered frames.
      expect(host.calls).toHaveLength(0);
      expect(host.mutations).toHaveLength(0);

      // The untampered envelope must still be accepted because tampered frames do not pollute ReplayGuard.
      const okPromise = waitForNextJsonMessage(ws);
      ws.send(JSON.stringify(validEnvelope));
      const okEnvelope = EncryptedFrameEnvelopeSchema.parse(await okPromise);
      const reply = RpcResponseSchema.parse(
        decryptFrame(okEnvelope, { secret: sessionKey, replayGuard: new ReplayGuard() }),
      );
      expect("result" in reply).toBe(true);
      expect(host.calls).toHaveLength(1);
    } finally {
      sessionKey?.fill(0);
      secret.fill(0);
    }
  });

  it("Boundary 3 (Replay & Clock Skew): rejects replayed nonces and timestamps > 30s skew in ReplayGuard and over live transport", async () => {
    const fixedNow = 1_735_400_000_000;

    // Direct ReplayGuard enforcement for nonce replay and >30s past/future skew.
    const directGuard = new ReplayGuard();
    directGuard.checkAndRecord("audit-client", "nonce-1", fixedNow, fixedNow);
    await expectPulseError(
      () => directGuard.checkAndRecord("audit-client", "nonce-1", fixedNow, fixedNow + 100),
      "ERR_REPLAY_DETECTED",
    );
    await expectPulseError(
      () => directGuard.checkAndRecord("audit-client", "nonce-past", fixedNow - 30_001, fixedNow),
      "ERR_TIMESTAMP_SKEW",
    );
    await expectPulseError(
      () => directGuard.checkAndRecord("audit-client", "nonce-future", fixedNow + 30_001, fixedNow),
      "ERR_TIMESTAMP_SKEW",
    );

    // Live PulsePanelServer enforcement using real wall-clock timestamps.
    const secretStore = new MemorySecretStore();
    const secret = await pairClientIntoStores("audit-client", [secretStore]);
    const host = createHostHarness();
    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore,
        port: 0,
      }),
    );
    const { port } = await server.start();
    const ws = trackRawSocket(new WebSocket(`ws://127.0.0.1:${port}`));
    let sessionKey: Buffer | null = null;

    try {
      await waitForOpen(ws);
      sessionKey = await performRawHandshake(ws, APP_ID, "audit-client", secret);
      const liveNow = Date.now();

      // Stale past timestamp (> 30s skew)
      const stalePast = encryptFrame(
        RpcRequestSchema.parse({
          jsonrpc: "2.0",
          id: "skew-past",
          method: "premiere.get_live_context",
          params: {},
          tier: "read",
        }),
        { clientId: "audit-client", secret: sessionKey, nowMs: liveNow - 31_000 },
      );
      const pastReplyPromise = waitForNextJsonMessage(ws);
      ws.send(JSON.stringify(stalePast));
      const pastErr = TransportErrorFrameSchema.parse(await pastReplyPromise);
      expect(pastErr.code).toBe("ERR_TIMESTAMP_SKEW");

      // Stale future timestamp (> 30s skew)
      const staleFuture = encryptFrame(
        RpcRequestSchema.parse({
          jsonrpc: "2.0",
          id: "skew-future",
          method: "premiere.get_live_context",
          params: {},
          tier: "read",
        }),
        { clientId: "audit-client", secret: sessionKey, nowMs: liveNow + 31_000 },
      );
      const futureReplyPromise = waitForNextJsonMessage(ws);
      ws.send(JSON.stringify(staleFuture));
      const futureErr = TransportErrorFrameSchema.parse(await futureReplyPromise);
      expect(futureErr.code).toBe("ERR_TIMESTAMP_SKEW");
      expect(host.calls).toHaveLength(0);

      // Valid frame executes once, then exact replay is blocked with ERR_REPLAY_DETECTED.
      const validFrame = encryptFrame(
        RpcRequestSchema.parse({
          jsonrpc: "2.0",
          id: "live-replay-1",
          method: "premiere.get_live_context",
          params: {},
          tier: "read",
        }),
        { clientId: "audit-client", secret: sessionKey, nowMs: Date.now() },
      );
      const firstReplyPromise = waitForNextJsonMessage(ws);
      ws.send(JSON.stringify(validFrame));
      const firstEnvelope = EncryptedFrameEnvelopeSchema.parse(await firstReplyPromise);
      const decoded = RpcResponseSchema.parse(
        decryptFrame(firstEnvelope, {
          secret: sessionKey,
          replayGuard: new ReplayGuard(),
        }),
      );
      expect("result" in decoded).toBe(true);
      expect(host.calls).toHaveLength(1);

      const replayReplyPromise = waitForNextJsonMessage(ws);
      ws.send(JSON.stringify(validFrame));
      const replayErr = TransportErrorFrameSchema.parse(await replayReplyPromise);
      expect(replayErr.code).toBe("ERR_REPLAY_DETECTED");
      expect(host.calls).toHaveLength(1);
    } finally {
      sessionKey?.fill(0);
      secret.fill(0);
    }
  });

  it("Boundary 4 (Per-Client Revocation): revoking client-a immediately rejects client-a while sibling client-b continues normally", async () => {
    const serverStore = new MemorySecretStore();
    const clientAStore = new MemorySecretStore();
    const clientBStore = new MemorySecretStore();
    const secretA = await pairClientIntoStores("client-a", [serverStore, clientAStore]);
    const secretB = await pairClientIntoStores("client-b", [serverStore, clientBStore]);
    secretA.fill(0);
    secretB.fill(0);

    const host = createHostHarness();
    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore: serverStore,
        port: 0,
      }),
    );
    const { port } = await server.start();

    const clientA = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "client-a",
        secretStore: clientAStore,
        port,
      }),
    );
    const clientB = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "client-b",
        secretStore: clientBStore,
        port,
      }),
    );
    await Promise.all([clientA.connect(), clientB.connect()]);

    // Confirm both paired clients execute before revocation.
    await expect(
      clientA.request("premiere.health_check", {}, { tier: "read" }),
    ).resolves.toMatchObject({ ok: true, clientId: "client-a" });
    await expect(
      clientB.request("premiere.health_check", {}, { tier: "read" }),
    ).resolves.toMatchObject({ ok: true, clientId: "client-b" });
    expect(host.calls).toHaveLength(2);

    // Revoke client-a: server deletes only client-a credential and closes its active socket.
    await server.revokeClient("client-a");
    expect(await serverStore.getAgentSecret(APP_ID, "client-a")).toBeNull();
    expect(await serverStore.getAgentSecret(APP_ID, "client-b")).not.toBeNull();

    // Existing client-a session is immediately disconnected/rejected with zero host execution.
    let existingSessionError: unknown;
    try {
      await clientA.request("premiere.health_check", {}, { tier: "read" });
    } catch (err) {
      existingSessionError = err;
    }
    expect(existingSessionError).toBeInstanceOf(PulseError);
    expect(["ERR_AUTH_REVOKED", "ERR_HOST_UNREACHABLE"]).toContain(
      (existingSessionError as PulseError).code,
    );

    // Fresh reconnect using client-a's pre-revocation secret fails handshake immediately with ERR_AUTH_REVOKED.
    const clientAReconnect = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "client-a",
        secretStore: clientAStore,
        port,
      }),
    );
    await expectPulseError(() => clientAReconnect.connect(), "ERR_AUTH_REVOKED");
    expect(host.calls).toHaveLength(2);

    // Sibling client-b continues operating uninterrupted.
    const clientBAfterRevoke = await clientB.request("premiere.health_check", {}, { tier: "read" });
    expect(clientBAfterRevoke).toMatchObject({ ok: true, clientId: "client-b" });
    expect(host.calls).toHaveLength(3);
    expect(host.calls[2]?.clientId).toBe("client-b");
  });

  it("Boundary 5 (Destructive Gate & Confirm Mode): blocks destructive calls by default and blocks mutate calls on reject or timeout without mutating host state", async () => {
    const secretStore = new MemorySecretStore();
    const secret = await pairClientIntoStores("confirm-audit-client", [secretStore]);
    secret.fill(0);

    const host = createHostHarness();
    const seenApprovals: ApprovalRequest[] = [];
    let nextGateMode: "reject" | "timeout" = "reject";

    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore,
        port: 0,
        confirmMutations: false,
        allowDestructive: false,
        approvalTimeoutMs: 50,
        approvalGate: async (req): Promise<ApprovalDecision> => {
          seenApprovals.push(req);
          if (nextGateMode === "reject") {
            return "reject";
          }
          // Hold longer than approvalTimeoutMs so the server times out the approval cleanly.
          return await new Promise<ApprovalDecision>(() => {});
        },
      }),
    );

    const logs: ActionLogEntry[] = [];
    trackUnsubscriber(server.onActionLog((entry) => logs.push(entry)));
    const { port } = await server.start();

    const client = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "confirm-audit-client",
        secretStore,
        port,
      }),
    );
    await client.connect();

    // 1. Default policy: allowDestructive is false -> destructive tier is blocked immediately.
    expect(server.getSecurityPolicy()).toEqual({
      confirmMutations: false,
      allowDestructive: false,
      approveAllUntil: null,
    });
    await expectPulseError(
      () => client.request("premiere.manage_tracks", { action: "delete" }, { tier: "destructive" }),
      "ERR_PERMISSION_DENIED",
    );
    expect(host.calls).toHaveLength(0);
    expect(host.mutations).toHaveLength(0);
    expect(ActionLogEntrySchema.parse(logs[0]).status).toBe("blocked");
    expect(logs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");

    // 2. Confirm Mode enabled: read still succeeds without prompt, reject blocks mutate, timeout blocks mutate.
    server.setConfirmMutations(true);
    await expect(
      client.request("premiere.get_live_context", {}, { tier: "read" }),
    ).resolves.toMatchObject({ ok: true, method: "premiere.get_live_context" });
    expect(seenApprovals).toHaveLength(0);

    nextGateMode = "reject";
    await expectPulseError(
      () => client.request("premiere.edit_clips", { action: "move" }, { tier: "mutate" }),
      "ERR_PERMISSION_DENIED",
    );
    expect(seenApprovals).toHaveLength(1);
    expect(host.mutations).toHaveLength(0);
    expect(logs[logs.length - 1]?.status).toBe("blocked");
    expect(logs[logs.length - 1]?.errorCode).toBe("ERR_PERMISSION_DENIED");

    nextGateMode = "timeout";
    await expectPulseError(
      () => client.request("premiere.edit_clips", { action: "trim" }, { tier: "mutate" }),
      "ERR_APPROVAL_TIMEOUT",
    );
    expect(seenApprovals).toHaveLength(2);
    expect(host.mutations).toHaveLength(0);
    expect(logs[logs.length - 1]?.status).toBe("blocked");
    expect(logs[logs.length - 1]?.errorCode).toBe("ERR_APPROVAL_TIMEOUT");
  });

  it("Boundary 6 (Pairing Confidentiality): rejects wrong pairing PINs cleanly without leaking plaintext secret bytes or PINs", async () => {
    const nowMs = 1_735_400_000_000;
    const bundle = await createPairingBundle({
      app: APP_ID,
      clientId: "pin-audit-client",
      nowMs,
    });

    const secretHex = bundle.secret.toString("hex");
    const secretBase64 = bundle.secret.toString("base64");
    const secretBase64Url = bundle.secret.toString("base64url");

    try {
      // Pairing key envelope itself must never embed raw secret material.
      const decodedEnvelope = Buffer.from(
        bundle.pairingKey.slice("pulse-pair-v1.".length),
        "base64url",
      ).toString("utf8");
      for (const container of [bundle.pairingKey, decodedEnvelope]) {
        expect(container).not.toContain(secretHex);
        expect(container).not.toContain(secretBase64);
        expect(container).not.toContain(secretBase64Url);
      }

      // Multiple wrong PIN attempts fail cleanly with ERR_PAIRING_INVALID_PIN and zero secret leakage.
      const wrongPins = [alterOneDigit(bundle.pin, 1), alterOneDigit(bundle.pin, 5), "notpin", ""];

      for (const wrongPin of wrongPins) {
        const err = await expectPulseError(
          () =>
            redeemPairingBundle({
              pairingKey: bundle.pairingKey,
              pin: wrongPin,
              nowMs: nowMs + 1_000,
            }),
          "ERR_PAIRING_INVALID_PIN",
        );

        const serialized = `${err.message} ${JSON.stringify(err.details ?? {})}`;
        expect(serialized).not.toContain(secretHex);
        expect(serialized).not.toContain(secretBase64);
        expect(serialized).not.toContain(secretBase64Url);
        expect(serialized).not.toContain(bundle.pin);
        if (wrongPin.length > 0) {
          expect(serialized).not.toContain(wrongPin);
        }
      }
    } finally {
      bundle.secret.fill(0);
    }
  });
});
