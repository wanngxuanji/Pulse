import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HostCapabilitiesSchema,
  PULSE_EVENTS,
  PulseError,
  SESSION_PROTOCOL_VERSION,
  SessionAuthFrameSchema,
  SessionChallengeFrameSchema,
  SessionHelloFrameSchema,
  TransportErrorFrameSchema,
  type ExecutionContext,
  type HostAdapter,
  type PulseAppId,
  type RpcNotification,
} from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  MacOsKeychainSecretStore,
  MemorySecretStore,
  PulseAgentClient,
  PulsePanelServer,
  WindowsDpapiSecretStore,
  computeClientHandshakeMac,
  computeServerHandshakeMac,
  deriveSessionKey,
  encryptFrame,
  generateHandshakeNonce,
  verifyHandshakeMac,
  type SecretStore,
} from "../src/index.js";

const APP_ID: PulseAppId = "after-effects";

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
    return pulseErr;
  }
  throw new Error(`Expected PulseError(${expectedCode}) to be thrown`);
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

function waitForNextJson(ws: WebSocket): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("error", onError);
      ws.off("close", onClose);
    };
    const onMessage = (data: RawData) => {
      cleanup();
      resolve(JSON.parse(rawDataToString(data)));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`Socket closed before message (${code})`));
    };
    ws.once("message", onMessage);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

function createCountingStore(base: MemorySecretStore): {
  store: SecretStore;
  getCounts: { getAgentSecret: number; hasAgentSecret: number };
} {
  const getCounts = { getAgentSecret: 0, hasAgentSecret: 0 };
  const store: SecretStore = {
    saveAgentSecret: (app, clientId, secret) => base.saveAgentSecret(app, clientId, secret),
    listAgentIds: (app) => base.listAgentIds(app),
    revokeAgentSecret: (app, clientId) => base.revokeAgentSecret(app, clientId),
    async getAgentSecret(app, clientId) {
      getCounts.getAgentSecret += 1;
      return await base.getAgentSecret(app, clientId);
    },
    async hasAgentSecret(app, clientId) {
      getCounts.hasAgentSecret += 1;
      return await base.hasAgentSecret(app, clientId);
    },
  };
  return { store, getCounts };
}

function createAdapter(
  onExecute?: (
    method: string,
    params: unknown,
    ctx: ExecutionContext,
  ) => unknown | Promise<unknown>,
): { adapter: HostAdapter; calls: string[] } {
  const calls: string[] = [];
  const capabilities = HostCapabilitiesSchema.parse({
    app: APP_ID,
    hostVersion: "25.0",
    adapterKind: "mock",
    supportsAtomicUndoGroup: true,
    supportsSequenceSnapshot: false,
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
      calls.push(method);
      if (onExecute !== undefined) {
        return (await onExecute(method, params, ctx)) as TResult;
      }
      return { ok: true, method, params } as TResult;
    },
  };
  return { adapter, calls };
}

describe("@pulse/security mutual session handshake, HKDF session key, fast revocation, and push notifications", () => {
  const servers: PulsePanelServer[] = [];
  const clients: PulseAgentClient[] = [];
  const rawSockets: WebSocket[] = [];
  const mockWssList: WebSocketServer[] = [];
  const netServers: NetServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const ws of rawSockets.splice(0)) {
      ws.on("error", () => {});
      ws.terminate();
    }
    await Promise.allSettled(clients.splice(0).map((c) => c.disconnect()));
    await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
    await Promise.allSettled(
      mockWssList
        .splice(0)
        .map((wss) => new Promise<void>((resolve) => wss.close(() => resolve()))),
    );
    await Promise.allSettled(
      netServers.splice(0).map((srv) => new Promise<void>((resolve) => srv.close(() => resolve()))),
    );
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("handshake crypto primitives bind app, clientId, clientNonce, and serverNonce distinctly", () => {
    const master = randomBytes(32);
    const clientNonce = generateHandshakeNonce();
    const serverNonce = generateHandshakeNonce();
    expect(clientNonce.length).toBeGreaterThanOrEqual(24);
    expect(serverNonce).not.toBe(clientNonce);

    const ctx = {
      app: "premiere" as const,
      clientId: "claude-code",
      clientNonce,
      serverNonce,
    };

    const serverMac = computeServerHandshakeMac(master, ctx);
    const clientMac = computeClientHandshakeMac(master, ctx);
    expect(serverMac).not.toBe(clientMac);
    expect(verifyHandshakeMac(serverMac, serverMac)).toBe(true);
    expect(verifyHandshakeMac(clientMac, clientMac)).toBe(true);
    expect(verifyHandshakeMac(serverMac, clientMac)).toBe(false);
    expect(verifyHandshakeMac(serverMac, flipFirstByteBase64Url(serverMac))).toBe(false);
    expect(verifyHandshakeMac(serverMac, "not-valid")).toBe(false);

    const key1 = deriveSessionKey(master, ctx);
    const key1Again = deriveSessionKey(master, ctx);
    expect(key1.length).toBe(32);
    expect(key1.equals(key1Again)).toBe(true);
    expect(key1.equals(master)).toBe(false);

    // Changing any bound context field changes the derived session key.
    expect(deriveSessionKey(master, { ...ctx, app: "after-effects" }).equals(key1)).toBe(false);
    expect(deriveSessionKey(master, { ...ctx, clientId: "codex" }).equals(key1)).toBe(false);
    expect(
      deriveSessionKey(master, { ...ctx, clientNonce: generateHandshakeNonce() }).equals(key1),
    ).toBe(false);
    expect(
      deriveSessionKey(master, { ...ctx, serverNonce: generateHandshakeNonce() }).equals(key1),
    ).toBe(false);
  });

  it("1. calls getAgentSecret strictly ONCE on client and ONCE on server across 20 sequential RPC calls", async () => {
    const serverBase = new MemorySecretStore();
    const clientBase = new MemorySecretStore();
    const secret = randomBytes(32);
    await serverBase.saveAgentSecret(APP_ID, "agent-20", secret);
    await clientBase.saveAgentSecret(APP_ID, "agent-20", secret);

    const serverCounting = createCountingStore(serverBase);
    const clientCounting = createCountingStore(clientBase);
    const { adapter, calls } = createAdapter();

    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: serverCounting.store,
      port: 0,
    });
    servers.push(server);
    const { port } = await server.start();

    const client = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-20",
      secretStore: clientCounting.store,
      port,
    });
    clients.push(client);

    await client.connect();
    expect(client.getSessionId()).toBeTruthy();
    expect(clientCounting.getCounts.getAgentSecret).toBe(1);
    expect(serverCounting.getCounts.getAgentSecret).toBe(1);

    for (let i = 0; i < 20; i += 1) {
      const res = await client.request<{ seq: number }, { ok: boolean; params: { seq: number } }>(
        "ae.get_project_state",
        { seq: i },
        { tier: "read" },
      );
      expect(res.ok).toBe(true);
      expect(res.params).toEqual({ seq: i });
    }

    expect(calls).toHaveLength(20);
    // Zero getAgentSecret calls after connect()!
    expect(clientCounting.getCounts.getAgentSecret).toBe(1);
    expect(serverCounting.getCounts.getAgentSecret).toBe(1);
    // Server fast-checked credential existence via hasAgentSecret instead of decrypting the master secret.
    expect(serverCounting.getCounts.hasAgentSecret).toBeGreaterThanOrEqual(20);
  });

  it("2. rejects wrong master secret, tampered serverMac, tampered clientMac, wrong clientId, and pre-handshake encrypted frame with ERR_AUTH_INVALID and zero host executions", async () => {
    const serverStore = new MemorySecretStore();
    const goodSecret = randomBytes(32);
    const wrongSecret = randomBytes(32);
    await serverStore.saveAgentSecret(APP_ID, "agent-auth", goodSecret);

    const { adapter, calls } = createAdapter();
    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: serverStore,
      port: 0,
    });
    servers.push(server);
    const { port } = await server.start();

    // (a) Wrong master secret on client -> fails serverMac check on client side with ERR_AUTH_INVALID.
    const wrongClientStore = new MemorySecretStore();
    await wrongClientStore.saveAgentSecret(APP_ID, "agent-auth", wrongSecret);
    const wrongClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-auth",
      secretStore: wrongClientStore,
      port,
    });
    clients.push(wrongClient);
    await expectPulseError(() => wrongClient.connect(), "ERR_AUTH_INVALID");

    // (b) Tampered serverMac sent by a malicious server -> client rejects with ERR_AUTH_INVALID.
    const evilWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    mockWssList.push(evilWss);
    await new Promise<void>((resolve) => evilWss.once("listening", () => resolve()));
    const evilAddr = evilWss.address();
    if (evilAddr === null || typeof evilAddr === "string") {
      throw new Error("Expected TCP address");
    }
    evilWss.on("connection", (sock) => {
      sock.once("message", (data) => {
        const hello = SessionHelloFrameSchema.parse(JSON.parse(rawDataToString(data)));
        const serverNonce = generateHandshakeNonce();
        const realServerMac = computeServerHandshakeMac(goodSecret, {
          app: APP_ID,
          clientId: hello.clientId,
          clientNonce: hello.clientNonce,
          serverNonce,
        });
        sock.send(
          JSON.stringify({
            v: SESSION_PROTOCOL_VERSION,
            type: "session_challenge",
            app: APP_ID,
            clientId: hello.clientId,
            serverNonce,
            serverMac: flipFirstByteBase64Url(realServerMac),
          }),
        );
      });
    });

    const victimClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-auth",
      secretStore: serverStore,
      port: evilAddr.port,
    });
    clients.push(victimClient);
    await expectPulseError(() => victimClient.connect(), "ERR_AUTH_INVALID");

    // (c) Tampered clientMac sent to real server -> ERR_AUTH_INVALID + socket closed.
    const wsTamperedClientMac = new WebSocket(`ws://127.0.0.1:${port}`);
    rawSockets.push(wsTamperedClientMac);
    await waitForOpen(wsTamperedClientMac);
    const clientNonceC = generateHandshakeNonce();
    const challengeCPromise = waitForNextJson(wsTamperedClientMac);
    wsTamperedClientMac.send(
      JSON.stringify({
        v: SESSION_PROTOCOL_VERSION,
        type: "session_hello",
        clientId: "agent-auth",
        clientNonce: clientNonceC,
      }),
    );
    const challengeC = SessionChallengeFrameSchema.parse(await challengeCPromise);
    const validClientMac = computeClientHandshakeMac(goodSecret, {
      app: APP_ID,
      clientId: "agent-auth",
      clientNonce: clientNonceC,
      serverNonce: challengeC.serverNonce,
    });
    const authErrPromise = waitForNextJson(wsTamperedClientMac);
    wsTamperedClientMac.send(
      JSON.stringify({
        v: SESSION_PROTOCOL_VERSION,
        type: "session_auth",
        clientId: "agent-auth",
        clientMac: flipFirstByteBase64Url(validClientMac),
      }),
    );
    expect(TransportErrorFrameSchema.parse(await authErrPromise).code).toBe("ERR_AUTH_INVALID");

    // (d) Wrong clientId in session_auth -> ERR_AUTH_INVALID.
    const wsWrongClientId = new WebSocket(`ws://127.0.0.1:${port}`);
    rawSockets.push(wsWrongClientId);
    await waitForOpen(wsWrongClientId);
    const clientNonceD = generateHandshakeNonce();
    const challengeDPromise = waitForNextJson(wsWrongClientId);
    wsWrongClientId.send(
      JSON.stringify({
        v: SESSION_PROTOCOL_VERSION,
        type: "session_hello",
        clientId: "agent-auth",
        clientNonce: clientNonceD,
      }),
    );
    const challengeD = SessionChallengeFrameSchema.parse(await challengeDPromise);
    const clientMacD = computeClientHandshakeMac(goodSecret, {
      app: APP_ID,
      clientId: "agent-auth",
      clientNonce: clientNonceD,
      serverNonce: challengeD.serverNonce,
    });
    const wrongIdErrPromise = waitForNextJson(wsWrongClientId);
    wsWrongClientId.send(
      JSON.stringify({
        v: SESSION_PROTOCOL_VERSION,
        type: "session_auth",
        clientId: "other-agent",
        clientMac: clientMacD,
      }),
    );
    expect(TransportErrorFrameSchema.parse(await wrongIdErrPromise).code).toBe("ERR_AUTH_INVALID");

    // (e) Pre-handshake EncryptedFrameEnvelope -> ERR_AUTH_INVALID + zero host executions.
    const wsPreHandshake = new WebSocket(`ws://127.0.0.1:${port}`);
    rawSockets.push(wsPreHandshake);
    await waitForOpen(wsPreHandshake);
    const preFrame = encryptFrame(
      { jsonrpc: "2.0", id: "pre-1", method: "ae.create_comp", params: {}, tier: "mutate" },
      { clientId: "agent-auth", secret: goodSecret },
    );
    const preErrPromise = waitForNextJson(wsPreHandshake);
    wsPreHandshake.send(JSON.stringify(preFrame));
    expect(TransportErrorFrameSchema.parse(await preErrPromise).code).toBe("ERR_AUTH_INVALID");

    expect(calls).toHaveLength(0);
  });

  it("3. revokes mid-session via revokeAgentSecret or external removal (hasAgentSecret=false) with close 4001 and zero extra getAgentSecret calls", async () => {
    // Part A: external file deletion detected via hasAgentSecret returning false without calling getAgentSecret.
    const serverBase = new MemorySecretStore();
    const clientBase = new MemorySecretStore();
    const secret = randomBytes(32);
    await serverBase.saveAgentSecret(APP_ID, "agent-ext-del", secret);
    await clientBase.saveAgentSecret(APP_ID, "agent-ext-del", secret);

    const serverCounting = createCountingStore(serverBase);
    const { adapter, calls } = createAdapter();
    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: serverCounting.store,
      port: 0,
    });
    servers.push(server);
    const { port } = await server.start();

    const client = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-ext-del",
      secretStore: clientBase,
      port,
    });
    clients.push(client);
    await client.connect();
    await client.request("ae.get_project_state", {}, { tier: "read" });
    expect(serverCounting.getCounts.getAgentSecret).toBe(1);
    expect(calls).toHaveLength(1);

    // Simulate external revocation (removing credential directly from store without calling server.revokeClient).
    await serverBase.revokeAgentSecret(APP_ID, "agent-ext-del");

    // Capture the underlying socket close code on the client side.
    const clientWs = (client as unknown as { ws: WebSocket | null }).ws;
    expect(clientWs).not.toBeNull();
    const closeCodePromise = new Promise<number>((resolve) => {
      clientWs?.once("close", (code) => resolve(code));
    });

    await expectPulseError(
      () => client.request("ae.get_project_state", {}, { tier: "read" }),
      "ERR_AUTH_REVOKED",
    );
    expect(await closeCodePromise).toBe(4001);
    // Server detected missing credential purely via hasAgentSecret without spawning getAgentSecret again!
    expect(serverCounting.getCounts.getAgentSecret).toBe(1);
    expect(calls).toHaveLength(1);

    // Part B: WindowsDpapiSecretStore.hasAgentSecret uses fs.stat with zero PowerShell subprocess spawns.
    const tmpDir = await mkdtemp(path.join(tmpdir(), "pulse-dpapi-has-"));
    tempDirs.push(tmpDir);
    const dpapiStore = new WindowsDpapiSecretStore({ storageDir: tmpDir, timeoutMs: 1 });
    expect(await dpapiStore.hasAgentSecret("premiere", "agent-fast")).toBe(false);
    await writeFile(path.join(tmpDir, "premiere__agent-fast.dpapi"), Buffer.from("blob"));
    expect(await dpapiStore.hasAgentSecret("premiere", "agent-fast")).toBe(true);
    await rm(path.join(tmpDir, "premiere__agent-fast.dpapi"));
    expect(await dpapiStore.hasAgentSecret("premiere", "agent-fast")).toBe(false);
  });

  it("4. scrubs sessionKey buffers to all zeros on client disconnect, server revokeClient, and server stop", async () => {
    const store = new MemorySecretStore();
    await store.saveAgentSecret(APP_ID, "agent-scrub-1", randomBytes(32));
    await store.saveAgentSecret(APP_ID, "agent-scrub-2", randomBytes(32));
    await store.saveAgentSecret(APP_ID, "agent-scrub-3", randomBytes(32));

    const { adapter } = createAdapter();
    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: store,
      port: 0,
    });
    servers.push(server);
    const { port } = await server.start();

    const getServerKeyFor = (clientId: string): Buffer => {
      const sessions = (
        server as unknown as {
          socketSessions: Map<WebSocket, { phase: string; clientId?: string; sessionKey?: Buffer }>;
        }
      ).socketSessions;
      for (const session of sessions.values()) {
        if (session.phase === "ready" && session.clientId === clientId && session.sessionKey) {
          return session.sessionKey;
        }
      }
      throw new Error(`Expected ready session key for ${clientId}`);
    };

    const getClientKey = (client: PulseAgentClient): Buffer => {
      const key = (client as unknown as { sessionKey: Buffer | null }).sessionKey;
      if (key === null) {
        throw new Error("Expected active client sessionKey");
      }
      return key;
    };

    const c1 = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-scrub-1",
      secretStore: store,
      port,
    });
    const c2 = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-scrub-2",
      secretStore: store,
      port,
    });
    const c3 = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-scrub-3",
      secretStore: store,
      port,
    });
    clients.push(c1, c2, c3);
    await Promise.all([c1.connect(), c2.connect(), c3.connect()]);

    const c1Key = getClientKey(c1);
    const s1Key = getServerKeyFor("agent-scrub-1");
    const c2Key = getClientKey(c2);
    const s2Key = getServerKeyFor("agent-scrub-2");
    const c3Key = getClientKey(c3);
    const s3Key = getServerKeyFor("agent-scrub-3");

    expect(c1Key.equals(s1Key)).toBe(true);
    expect(c1Key.some((b) => b !== 0)).toBe(true);

    // (a) Disconnect c1 -> both c1 and server session keys scrubbed.
    await c1.disconnect();
    await new Promise((r) => setTimeout(r, 30));
    expect(c1Key.every((b) => b === 0)).toBe(true);
    expect(s1Key.every((b) => b === 0)).toBe(true);

    // (b) Revoke c2 -> both server and c2 session keys scrubbed.
    await server.revokeClient("agent-scrub-2");
    await new Promise((r) => setTimeout(r, 30));
    expect(s2Key.every((b) => b === 0)).toBe(true);
    expect(c2Key.every((b) => b === 0)).toBe(true);

    // (c) Stop server -> server and c3 session keys scrubbed.
    await server.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(s3Key.every((b) => b === 0)).toBe(true);
    expect(c3Key.every((b) => b === 0)).toBe(true);
  });

  it("5. delivers encrypted broadcastNotification push events to authenticated clients without disrupting in-flight RPCs", async () => {
    const store = new MemorySecretStore();
    await store.saveAgentSecret(APP_ID, "agent-push-1", randomBytes(32));
    await store.saveAgentSecret(APP_ID, "agent-push-2", randomBytes(32));

    let releaseRpc!: () => void;
    const rpcStarted = new Promise<void>((resolve) => {
      releaseRpc = resolve;
    });
    let allowRpcFinish!: () => void;
    const rpcGate = new Promise<void>((resolve) => {
      allowRpcFinish = resolve;
    });

    const { adapter } = createAdapter(async (method) => {
      if (method === "ae.long_op") {
        releaseRpc();
        await rpcGate;
        return { completed: true };
      }
      return { ok: true };
    });

    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: store,
      port: 0,
    });
    servers.push(server);
    const { port } = await server.start();

    const c1 = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-push-1",
      secretStore: store,
      port,
    });
    const c2 = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-push-2",
      secretStore: store,
      port,
    });
    clients.push(c1, c2);
    await Promise.all([c1.connect(), c2.connect()]);

    const received1: RpcNotification[] = [];
    const received2: RpcNotification[] = [];
    const unsub1 = c1.onNotification((n) => received1.push(n));
    // Verify a throwing notification listener does not disrupt transport or other listeners.
    const unsubThrow = c1.onNotification(() => {
      throw new Error("listener crash");
    });
    const unsub2 = c2.onNotification((n) => received2.push(n));

    try {
      const inFlightRpc = c1.request<Record<string, never>, { completed: boolean }>(
        "ae.long_op",
        {},
        { tier: "mutate" },
      );
      await rpcStarted;

      const notifParams = {
        requestId: "req-123",
        app: APP_ID,
        method: "ae.long_op",
        progress: 0.5,
        message: "Halfway done",
      };
      await server.broadcastNotification(PULSE_EVENTS.PROGRESS, notifParams);

      // Give event loop a moment to receive and decrypt push notifications while RPC is still in-flight.
      await new Promise((r) => setTimeout(r, 40));

      expect(received1).toEqual([
        {
          jsonrpc: "2.0",
          method: PULSE_EVENTS.PROGRESS,
          params: notifParams,
        },
      ]);
      expect(received2).toEqual([
        {
          jsonrpc: "2.0",
          method: PULSE_EVENTS.PROGRESS,
          params: notifParams,
        },
      ]);

      // In-flight RPC resolves cleanly afterward.
      allowRpcFinish();
      await expect(inFlightRpc).resolves.toEqual({ completed: true });
    } finally {
      unsub1();
      unsubThrow();
      unsub2();
    }
  });

  it("closes idle unauthenticated sockets when handshake timeout expires", async () => {
    const store = new MemorySecretStore();
    const { adapter } = createAdapter();
    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: store,
      port: 0,
      handshakeTimeoutMs: 60,
    });
    servers.push(server);
    const { port } = await server.start();

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    rawSockets.push(ws);
    await waitForOpen(ws);

    const events = await new Promise<{ frame: unknown; code: number }>((resolve) => {
      let frame: unknown;
      ws.once("message", (data) => {
        frame = JSON.parse(rawDataToString(data));
      });
      ws.once("close", (code) => {
        resolve({ frame, code });
      });
    });

    expect(events.code).toBe(4008);
    expect(TransportErrorFrameSchema.parse(events.frame).code).toBe("ERR_TIMEOUT");
  });

  it("delivers broadcastNotification triggered synchronously inside onConnectedClientsChange AFTER session_ready without breaking connect()", async () => {
    const store = new MemorySecretStore();
    await store.saveAgentSecret(APP_ID, "agent-welcome", randomBytes(32));

    const { adapter } = createAdapter();
    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: store,
      port: 0,
    });
    servers.push(server);

    const welcomeParams = { event: "welcome", connected: true };
    const unsubClients = server.onConnectedClientsChange((ids) => {
      if (ids.includes("agent-welcome")) {
        void server.broadcastNotification(PULSE_EVENTS.LIVE_CONTEXT_UPDATED, welcomeParams);
      }
    });

    try {
      const { port } = await server.start();
      const client = new PulseAgentClient({
        app: APP_ID,
        clientId: "agent-welcome",
        secretStore: store,
        port,
      });
      clients.push(client);

      const received: RpcNotification[] = [];
      const unsubNotif = client.onNotification((n) => received.push(n));
      try {
        await client.connect();
        // Wait briefly for the push notification dispatched right after session_ready.
        const deadline = Date.now() + 1_000;
        while (received.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }

        expect(received).toEqual([
          {
            jsonrpc: "2.0",
            method: PULSE_EVENTS.LIVE_CONTEXT_UPDATED,
            params: welcomeParams,
          },
        ]);

        // Also verify external credential removal stops broadcastNotification and closes with 4001.
        const clientWs = (client as unknown as { ws: WebSocket | null }).ws;
        const closePromise = new Promise<number>((resolve) => {
          clientWs?.once("close", (code) => resolve(code));
        });
        await store.revokeAgentSecret(APP_ID, "agent-welcome");
        await server.broadcastNotification(PULSE_EVENTS.LIVE_CONTEXT_UPDATED, {
          event: "should-not-arrive",
        });
        expect(await closePromise).toBe(4001);
        expect(received).toHaveLength(1);
      } finally {
        unsubNotif();
      }
    } finally {
      unsubClients();
    }
  });

  it("preserves encrypted notification arriving immediately in the same chunk as session_ready", async () => {
    const store = new MemorySecretStore();
    const secret = randomBytes(32);
    await store.saveAgentSecret(APP_ID, "agent-coalesced", secret);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    mockWssList.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address");
    }

    wss.on("connection", (sock) => {
      let phase: "hello" | "auth" = "hello";
      let sessionKey: Buffer | null = null;
      sock.on("close", () => {
        sessionKey?.fill(0);
        sessionKey = null;
      });
      sock.on("message", (raw) => {
        const parsed = JSON.parse(rawDataToString(raw));
        if (phase === "hello") {
          const hello = SessionHelloFrameSchema.parse(parsed);
          const serverNonce = generateHandshakeNonce();
          const ctx = {
            app: APP_ID,
            clientId: hello.clientId,
            clientNonce: hello.clientNonce,
            serverNonce,
          };
          sessionKey = deriveSessionKey(secret, ctx);
          phase = "auth";
          sock.send(
            JSON.stringify({
              v: SESSION_PROTOCOL_VERSION,
              type: "session_challenge",
              app: APP_ID,
              clientId: hello.clientId,
              serverNonce,
              serverMac: computeServerHandshakeMac(secret, ctx),
            }),
          );
          return;
        }
        const auth = SessionAuthFrameSchema.parse(parsed);
        // Send session_ready and an encrypted push notification back-to-back without yielding.
        sock.send(
          JSON.stringify({
            v: SESSION_PROTOCOL_VERSION,
            type: "session_ready",
            app: APP_ID,
            clientId: auth.clientId,
            sessionId: "back-to-back-session",
          }),
        );
        if (sessionKey !== null) {
          sock.send(
            JSON.stringify(
              encryptFrame(
                {
                  jsonrpc: "2.0",
                  method: PULSE_EVENTS.PROGRESS,
                  params: { stage: "immediate" },
                },
                { clientId: auth.clientId, secret: sessionKey },
              ),
            ),
          );
        }
      });
    });

    const client = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-coalesced",
      secretStore: store,
      port: addr.port,
    });
    clients.push(client);

    const received: RpcNotification[] = [];
    const unsub = client.onNotification((n) => received.push(n));
    try {
      await client.connect();
      const deadline = Date.now() + 1_000;
      while (received.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(received).toEqual([
        {
          jsonrpc: "2.0",
          method: PULSE_EVENTS.PROGRESS,
          params: { stage: "immediate" },
        },
      ]);
    } finally {
      unsub();
    }
  });

  it("coalesces concurrent connect() calls without leaking sockets and cancels in-flight connect() cleanly on disconnect()", async () => {
    const serverBase = new MemorySecretStore();
    const clientBase = new MemorySecretStore();
    const secret = randomBytes(32);
    await serverBase.saveAgentSecret(APP_ID, "agent-concurrent", secret);
    await clientBase.saveAgentSecret(APP_ID, "agent-concurrent", secret);

    const serverCounting = createCountingStore(serverBase);
    const { adapter } = createAdapter();
    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore: serverCounting.store,
      port: 0,
    });
    servers.push(server);
    const { port } = await server.start();

    // (a) Concurrent connect() calls coalesce to one socket and one server handshake.
    const client = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-concurrent",
      secretStore: clientBase,
      port,
    });
    clients.push(client);
    await Promise.all([client.connect(), client.connect(), client.connect()]);
    expect(serverCounting.getCounts.getAgentSecret).toBe(1);
    expect((server as unknown as { activeSockets: Set<WebSocket> }).activeSockets.size).toBe(1);
    await client.disconnect();

    // (b) disconnect() during an in-flight connect() rejects connect() with ERR_HOST_UNREACHABLE and retains no socket/key.
    let lookupStarted!: () => void;
    const lookupEntered = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });

    const slowClientStore: SecretStore = {
      saveAgentSecret: clientBase.saveAgentSecret.bind(clientBase),
      listAgentIds: clientBase.listAgentIds.bind(clientBase),
      revokeAgentSecret: clientBase.revokeAgentSecret.bind(clientBase),
      async getAgentSecret(app, clientId) {
        lookupStarted();
        await lookupGate;
        return await clientBase.getAgentSecret(app, clientId);
      },
    };

    const abortedClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-concurrent",
      secretStore: slowClientStore,
      port,
    });
    clients.push(abortedClient);

    const connectAttempt = expectPulseError(() => abortedClient.connect(), "ERR_HOST_UNREACHABLE");
    await lookupEntered;
    await abortedClient.disconnect();
    releaseLookup();
    await connectAttempt;

    expect((abortedClient as unknown as { ws: WebSocket | null }).ws).toBeNull();
    expect((abortedClient as unknown as { sessionKey: Buffer | null }).sessionKey).toBeNull();
  });

  it("enforces client handshakeTimeoutMs on stalled servers both before and after WebSocket open", async () => {
    const store = new MemorySecretStore();
    await store.saveAgentSecret(APP_ID, "agent-timeout", randomBytes(32));

    // (a) Stalled BEFORE open: raw TCP server accepts connection and never responds to HTTP 101 upgrade.
    const stalledTcpSockets: Array<{ destroy(): void }> = [];
    const stalledTcpServer = createNetServer((sock) => {
      stalledTcpSockets.push(sock);
    });
    netServers.push(stalledTcpServer);
    await new Promise<void>((resolve) => stalledTcpServer.listen(0, "127.0.0.1", () => resolve()));
    const tcpAddr = stalledTcpServer.address();
    if (tcpAddr === null || typeof tcpAddr === "string") {
      throw new Error("Expected TCP address");
    }

    const preOpenClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-timeout",
      secretStore: store,
      port: tcpAddr.port,
      handshakeTimeoutMs: 75,
    });
    clients.push(preOpenClient);
    await expectPulseError(() => preOpenClient.connect(), "ERR_TIMEOUT");
    for (const s of stalledTcpSockets) {
      s.destroy();
    }

    // (b) Stalled AFTER open: WebSocket server accepts upgrade and never sends session_challenge.
    const stalledWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    mockWssList.push(stalledWss);
    await new Promise<void>((resolve) => stalledWss.once("listening", () => resolve()));
    const wsAddr = stalledWss.address();
    if (wsAddr === null || typeof wsAddr === "string") {
      throw new Error("Expected TCP address");
    }
    stalledWss.on("connection", () => {
      // Intentionally ignore session_hello.
    });

    const postOpenClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "agent-timeout",
      secretStore: store,
      port: wsAddr.port,
      handshakeTimeoutMs: 75,
    });
    clients.push(postOpenClient);
    await expectPulseError(() => postOpenClient.connect(), "ERR_TIMEOUT");
  });

  it("validates hasAgentSecret edge cases on WindowsDpapiSecretStore and MacOsKeychainSecretStore", async () => {
    const dpapiDir = await mkdtemp(path.join(tmpdir(), "pulse-dpapi-edge-"));
    tempDirs.push(dpapiDir);
    const dpapiStore = new WindowsDpapiSecretStore({ storageDir: dpapiDir, timeoutMs: 1 });

    // Rejects invalid / path-traversal clientIds.
    for (const badId of ["../escape", "..\\escape", "a/b", ".", "..", "", "bad id"]) {
      await expectPulseError(
        () => dpapiStore.hasAgentSecret("premiere", badId),
        "ERR_INVALID_PARAMS",
      );
    }

    // Returns false if a directory exists at the secret path instead of a regular file.
    await mkdir(path.join(dpapiDir, "premiere__dir-entry.dpapi"));
    expect(await dpapiStore.hasAgentSecret("premiere", "dir-entry")).toBe(false);

    // MacOsKeychainSecretStore.hasAgentSecret: missing index, corrupt index, and invalid clientId with zero subprocess calls.
    const macDir = await mkdtemp(path.join(tmpdir(), "pulse-mac-edge-"));
    tempDirs.push(macDir);
    let securityCalls = 0;
    const macStore = new MacOsKeychainSecretStore({
      indexDir: macDir,
      platform: "darwin",
      runSecurity: async () => {
        securityCalls += 1;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    // Missing index.json -> false.
    expect(await macStore.hasAgentSecret("premiere", "missing-agent")).toBe(false);

    // Corrupt index.json -> false.
    await writeFile(path.join(macDir, "index.json"), "{corrupt-json", "utf8");
    expect(await macStore.hasAgentSecret("premiere", "missing-agent")).toBe(false);

    // Invalid / traversal clientIds -> ERR_INVALID_PARAMS.
    for (const badId of ["../escape", "bad id", "", "..", 'a"b']) {
      await expectPulseError(
        () => macStore.hasAgentSecret("premiere", badId),
        "ERR_INVALID_PARAMS",
      );
    }

    expect(securityCalls).toBe(0);
  });
});
