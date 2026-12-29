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
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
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

const APP_ID: PulseAppId = "after-effects";

interface RecordedCall {
  method: string;
  clientId: string;
  startedAt: number;
  endedAt: number;
}

interface MockHostController {
  adapter: HostAdapter;
  calls: RecordedCall[];
  getMaxActive(): number;
}

function createMockHostAdapter(
  onExecute?: (
    method: string,
    params: unknown,
    ctx: ExecutionContext,
  ) => unknown | Promise<unknown>,
): MockHostController {
  const capabilities: HostCapabilities = HostCapabilitiesSchema.parse({
    app: APP_ID,
    hostVersion: "25.0",
    adapterKind: "mock",
    supportsAtomicUndoGroup: true,
    supportsSequenceSnapshot: false,
    canEnumerateInstalledEffects: true,
    canCaptureFrame: false,
  });

  const calls: RecordedCall[] = [];
  let activeCount = 0;
  let maxActive = 0;

  const adapter: HostAdapter = {
    async getCapabilities() {
      return capabilities;
    },
    async execute<TParams, TResult>(
      method: string,
      params: TParams,
      ctx: ExecutionContext,
    ): Promise<TResult> {
      activeCount += 1;
      maxActive = Math.max(maxActive, activeCount);
      const startedAt = performance.now();
      const record: RecordedCall = {
        method,
        clientId: ctx.clientId,
        startedAt,
        endedAt: startedAt,
      };
      calls.push(record);

      try {
        if (onExecute !== undefined) {
          return (await onExecute(method, params, ctx)) as TResult;
        }
        return { method, clientId: ctx.clientId, params } as TResult;
      } finally {
        record.endedAt = performance.now();
        activeCount -= 1;
      }
    },
  };

  return {
    adapter,
    calls,
    getMaxActive: () => maxActive,
  };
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function pairAgent(
  clientId: string,
  stores: MemorySecretStore[],
): Promise<{ clientId: string; secret: Buffer }> {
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

  return { clientId: redeemed.clientId, secret: redeemed.secret };
}

function waitForOpen(ws: WebSocket): Promise<void> {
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

describe("@pulse/security end-to-end transport contracts", () => {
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

  it("pairs claude-code, executes authenticated RPC, and emits running then success action logs", async () => {
    const secretStore = new MemorySecretStore();
    const paired = await pairAgent("claude-code", [secretStore]);
    paired.secret.fill(0);

    const mockEffects = ["Gaussian Blur", "Glow", "Lumetri Color"];
    const host = createMockHostAdapter((method, params, ctx) => {
      if (method === "ae.list_effects") {
        return {
          effects: mockEffects,
          compName: (params as { compName?: string }).compName ?? null,
          clientId: ctx.clientId,
        };
      }
      throw new PulseError("ERR_INVALID_PARAMS", `Unknown method: ${method}`);
    });

    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore,
        port: 0,
      }),
    );
    const logs: ActionLogEntry[] = [];
    trackUnsubscriber(server.onActionLog((entry) => logs.push(entry)));
    const { port } = await server.start();

    const client = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "claude-code",
        secretStore,
        port,
      }),
    );
    await client.connect();

    const result = await client.request<
      { compName: string },
      { effects: string[]; compName: string | null; clientId: string }
    >("ae.list_effects", { compName: "Main" }, { tier: "read" });

    expect(result).toEqual({
      effects: mockEffects,
      compName: "Main",
      clientId: "claude-code",
    });

    expect(logs).toHaveLength(2);
    const running = ActionLogEntrySchema.parse(logs[0]);
    const succeeded = ActionLogEntrySchema.parse(logs[1]);

    expect(running.status).toBe("running");
    expect(running.app).toBe(APP_ID);
    expect(running.clientId).toBe("claude-code");
    expect(running.method).toBe("ae.list_effects");
    expect(running.tier).toBe("read");

    expect(succeeded.status).toBe("success");
    expect(succeeded.id).toBe(running.id);
    expect(succeeded.app).toBe(APP_ID);
    expect(succeeded.clientId).toBe("claude-code");
    expect(succeeded.method).toBe("ae.list_effects");
    expect(succeeded.tier).toBe("read");
    expect(succeeded.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects WebSocket upgrade carrying a browser Origin header with HTTP 403", async () => {
    const secretStore = new MemorySecretStore();
    const host = createMockHostAdapter();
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
        reject(new Error("WebSocket open event must not fire when Origin header is present"));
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
  });

  it("rejects a replayed live encrypted wire frame with ERR_REPLAY_DETECTED and executes strictly once", async () => {
    const secretStore = new MemorySecretStore();
    const paired = await pairAgent("claude-code", [secretStore]);
    let executedCount = 0;
    const host = createMockHostAdapter((method, params, ctx) => {
      executedCount += 1;
      return {
        method,
        clientId: ctx.clientId,
        params,
        executedCount,
      };
    });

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
      sessionKey = await performRawHandshake(ws, APP_ID, paired.clientId, paired.secret);

      const rpcReq: RpcRequest = RpcRequestSchema.parse({
        jsonrpc: "2.0",
        id: "replay-check-1",
        method: "ae.list_effects",
        params: { compName: "ReplayComp" },
        tier: "read",
      });
      const envelope = EncryptedFrameEnvelopeSchema.parse(
        encryptFrame(rpcReq, { clientId: paired.clientId, secret: sessionKey }),
      );
      const rawWireFrame = JSON.stringify(envelope);

      const firstReplyPromise = waitForNextJsonMessage(ws);
      ws.send(rawWireFrame);
      const firstReplyEnvelope = EncryptedFrameEnvelopeSchema.parse(await firstReplyPromise);
      const clientReplayGuard = new ReplayGuard();
      const firstReply = RpcResponseSchema.parse(
        decryptFrame(firstReplyEnvelope, {
          secret: sessionKey,
          replayGuard: clientReplayGuard,
        }),
      );

      expect("result" in firstReply).toBe(true);
      if ("result" in firstReply) {
        expect(firstReply.id).toBe(rpcReq.id);
        expect(firstReply.result).toEqual({
          method: "ae.list_effects",
          clientId: "claude-code",
          params: { compName: "ReplayComp" },
          executedCount: 1,
        });
      }
      expect(host.calls).toHaveLength(1);

      const replayReplyPromise = waitForNextJsonMessage(ws);
      ws.send(rawWireFrame);
      const replayErrorFrame = TransportErrorFrameSchema.parse(await replayReplyPromise);

      expect(replayErrorFrame.code).toBe("ERR_REPLAY_DETECTED");
      expect(host.calls).toHaveLength(1);
    } finally {
      sessionKey?.fill(0);
      paired.secret.fill(0);
    }
  });

  it("serializes concurrent claude-code and codex requests in strict non-overlapping FIFO order", async () => {
    const serverStore = new MemorySecretStore();
    const claudeStore = new MemorySecretStore();
    const codexStore = new MemorySecretStore();
    const claudePair = await pairAgent("claude-code", [serverStore, claudeStore]);
    const codexPair = await pairAgent("codex", [serverStore, codexStore]);
    claudePair.secret.fill(0);
    codexPair.secret.fill(0);

    const host = createMockHostAdapter(async (method, params, ctx) => {
      const { label, delayMs } = params as { label: string; delayMs: number };
      await delay(delayMs);
      return { method, clientId: ctx.clientId, label };
    });

    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore: serverStore,
        port: 0,
      }),
    );
    const { port } = await server.start();

    const claudeClient = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "claude-code",
        secretStore: claudeStore,
        port,
      }),
    );
    const codexClient = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "codex",
        secretStore: codexStore,
        port,
      }),
    );
    await Promise.all([claudeClient.connect(), codexClient.connect()]);

    const [claudeResult, codexResult] = await Promise.all([
      claudeClient.request<
        { label: string; delayMs: number },
        { method: string; clientId: string; label: string }
      >("ae.apply_effect", { label: "claude-op", delayMs: 40 }, { tier: "mutate" }),
      codexClient.request<
        { label: string; delayMs: number },
        { method: string; clientId: string; label: string }
      >("ae.apply_effect", { label: "codex-op", delayMs: 40 }, { tier: "mutate" }),
    ]);

    expect(claudeResult).toEqual({
      method: "ae.apply_effect",
      clientId: "claude-code",
      label: "claude-op",
    });
    expect(codexResult).toEqual({
      method: "ae.apply_effect",
      clientId: "codex",
      label: "codex-op",
    });

    expect(host.calls).toHaveLength(2);
    expect(host.getMaxActive()).toBe(1);

    const [firstCall, secondCall] = host.calls;
    expect(firstCall).toBeDefined();
    expect(secondCall).toBeDefined();
    if (firstCall === undefined || secondCall === undefined) {
      throw new Error("Expected two recorded adapter calls");
    }

    expect(new Set([firstCall.clientId, secondCall.clientId])).toEqual(
      new Set(["claude-code", "codex"]),
    );
    expect(firstCall.endedAt).toBeGreaterThanOrEqual(firstCall.startedAt);
    expect(secondCall.endedAt).toBeGreaterThanOrEqual(secondCall.startedAt);
    expect(secondCall.startedAt).toBeGreaterThanOrEqual(firstCall.endedAt);
  });

  it("revokes codex mid-session with ERR_AUTH_REVOKED while claude-code continues uninterrupted", async () => {
    const serverStore = new MemorySecretStore();
    const claudeStore = new MemorySecretStore();
    const codexStore = new MemorySecretStore();
    const claudePair = await pairAgent("claude-code", [serverStore, claudeStore]);
    const codexPair = await pairAgent("codex", [serverStore, codexStore]);
    claudePair.secret.fill(0);
    codexPair.secret.fill(0);

    const host = createMockHostAdapter((method, params, ctx) => ({
      method,
      clientId: ctx.clientId,
      params,
    }));

    const server = trackServer(
      new PulsePanelServer({
        app: APP_ID,
        adapter: host.adapter,
        secretStore: serverStore,
        port: 0,
      }),
    );
    const { port } = await server.start();

    const claudeClient = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "claude-code",
        secretStore: claudeStore,
        port,
      }),
    );
    const codexClient = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "codex",
        secretStore: codexStore,
        port,
      }),
    );
    await Promise.all([claudeClient.connect(), codexClient.connect()]);

    const [claudeWarmup, codexWarmup] = await Promise.all([
      claudeClient.request("ae.list_effects", { phase: "warmup" }, { tier: "read" }),
      codexClient.request("ae.list_effects", { phase: "warmup" }, { tier: "read" }),
    ]);

    expect(claudeWarmup).toEqual({
      method: "ae.list_effects",
      clientId: "claude-code",
      params: { phase: "warmup" },
    });
    expect(codexWarmup).toEqual({
      method: "ae.list_effects",
      clientId: "codex",
      params: { phase: "warmup" },
    });
    expect(host.calls).toHaveLength(2);

    await server.revokeClient("codex");
    expect(await serverStore.getAgentSecret(APP_ID, "codex")).toBeNull();
    expect(await serverStore.getAgentSecret(APP_ID, "claude-code")).not.toBeNull();

    // Fresh reconnect using codex's retained pre-revocation secret fails handshake immediately with ERR_AUTH_REVOKED.
    const codexReconnect = trackClient(
      new PulseAgentClient({
        app: APP_ID,
        clientId: "codex",
        secretStore: codexStore,
        port,
      }),
    );
    await expectPulseError(() => codexReconnect.connect(), "ERR_AUTH_REVOKED");
    expect(host.calls).toHaveLength(2);

    const claudeAfterRevoke = await claudeClient.request(
      "ae.list_effects",
      { phase: "post-revoke" },
      { tier: "read" },
    );
    expect(claudeAfterRevoke).toEqual({
      method: "ae.list_effects",
      clientId: "claude-code",
      params: { phase: "post-revoke" },
    });
    expect(host.calls).toHaveLength(3);
    expect(host.calls[2]?.clientId).toBe("claude-code");
  });
});
