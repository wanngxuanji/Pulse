import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  PulseError,
  SESSION_PROTOCOL_VERSION,
  SessionAuthFrameSchema,
  SessionChallengeFrameSchema,
  SessionHelloFrameSchema,
  SessionReadyFrameSchema,
  TransportErrorFrameSchema,
  type ActionLogEntry,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type PulseAppId,
} from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  DEFAULT_PORTS,
  MemorySecretStore,
  PulseAgentClient,
  PulsePanelServer,
  WindowsDpapiSecretStore,
  computeClientHandshakeMac,
  computeServerHandshakeMac,
  deriveSessionKey,
  encryptFrame,
  generateHandshakeNonce,
  readEndpointDiscovery,
  verifyHandshakeMac,
  writeEndpointDiscovery,
  type EndpointRecord,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pulse-sec-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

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

async function getDeadPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Expected TCP address")));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function performRawHandshake(
  ws: WebSocket,
  app: PulseAppId,
  clientId: string,
  masterSecret: Buffer,
): Promise<Buffer> {
  const nextJson = () =>
    new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        ws.off("message", onMsg);
        ws.off("error", onErr);
        ws.off("close", onClose);
      };
      const onMsg = (data: WebSocket.RawData) => {
        cleanup();
        resolve(JSON.parse(String(data)));
      };
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = (code: number) => {
        cleanup();
        reject(new Error(`Socket closed during handshake (${code})`));
      };
      ws.once("message", onMsg);
      ws.once("error", onErr);
      ws.once("close", onClose);
    });

  const clientNonce = generateHandshakeNonce();
  const challengePromise = nextJson();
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

  const readyPromise = nextJson();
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

function makeMockAdapter(
  handler: (method: string, params: unknown, ctx: ExecutionContext) => Promise<unknown>,
  app: "premiere" | "after-effects" = "after-effects",
): HostAdapter {
  const capabilities: HostCapabilities = {
    app,
    hostVersion: "25.0",
    adapterKind: "mock",
    supportsAtomicUndoGroup: true,
    supportsSequenceSnapshot: false,
    canEnumerateInstalledEffects: true,
    canCaptureFrame: false,
  };
  return {
    async getCapabilities() {
      return capabilities;
    },
    async execute<TParams, TResult>(
      method: string,
      params: TParams,
      ctx: ExecutionContext,
    ): Promise<TResult> {
      return (await handler(method, params, ctx)) as TResult;
    },
  };
}

describe("@pulse/security keystore, discovery, and loopback WS transport", () => {
  describe("MemorySecretStore", () => {
    it("saves, retrieves, lists, and revokes independent secrets per (app, clientId)", async () => {
      const store = new MemorySecretStore();
      const prSecret = randomBytes(32);
      const aeSecret = randomBytes(32);

      await store.saveAgentSecret("premiere", "agent-shared", prSecret);
      await store.saveAgentSecret("after-effects", "agent-shared", aeSecret);
      await store.saveAgentSecret("premiere", "agent-pr-only", randomBytes(32));

      // Mutate original buffers after save to verify defensive copy.
      const expectedPr = Buffer.from(prSecret);
      prSecret.fill(0);

      const loadedPr = await store.getAgentSecret("premiere", "agent-shared");
      const loadedAe = await store.getAgentSecret("after-effects", "agent-shared");
      expect(loadedPr?.equals(expectedPr)).toBe(true);
      expect(loadedAe?.equals(aeSecret)).toBe(true);
      expect(loadedPr?.equals(loadedAe ?? Buffer.alloc(0))).toBe(false);

      // Mutate returned buffer to verify callers cannot corrupt internal state.
      loadedPr?.fill(0xaa);
      expect((await store.getAgentSecret("premiere", "agent-shared"))?.equals(expectedPr)).toBe(
        true,
      );

      expect((await store.listAgentIds("premiere")).sort()).toEqual([
        "agent-pr-only",
        "agent-shared",
      ]);
      expect(await store.listAgentIds("after-effects")).toEqual(["agent-shared"]);

      expect(await store.hasAgentSecret("premiere", "agent-shared")).toBe(true);
      expect(await store.hasAgentSecret("after-effects", "agent-shared")).toBe(true);
      expect(await store.hasAgentSecret("premiere", "missing-agent")).toBe(false);

      expect(await store.revokeAgentSecret("premiere", "agent-shared")).toBe(true);
      expect(await store.hasAgentSecret("premiere", "agent-shared")).toBe(false);
      expect(await store.revokeAgentSecret("premiere", "agent-shared")).toBe(false);
      expect(await store.getAgentSecret("premiere", "agent-shared")).toBeNull();
      expect((await store.getAgentSecret("after-effects", "agent-shared"))?.equals(aeSecret)).toBe(
        true,
      );
    });

    it("rejects path-traversal and invalid clientId values with ERR_INVALID_PARAMS", async () => {
      const store = new MemorySecretStore();
      const secret = randomBytes(32);

      for (const badId of [
        "../evil",
        "..\\evil",
        "a/b",
        ".",
        "..",
        "",
        "bad id",
        "a:b",
        "a".repeat(129),
      ]) {
        await expectPulseError(
          () => store.saveAgentSecret("premiere", badId, secret),
          "ERR_INVALID_PARAMS",
        );
        await expectPulseError(() => store.getAgentSecret("premiere", badId), "ERR_INVALID_PARAMS");
        await expectPulseError(() => store.hasAgentSecret("premiere", badId), "ERR_INVALID_PARAMS");
        await expectPulseError(
          () => store.revokeAgentSecret("premiere", badId),
          "ERR_INVALID_PARAMS",
        );
      }
    });
  });

  describe("WindowsDpapiSecretStore", () => {
    it.runIf(process.platform === "win32")(
      "encrypts secrets with DPAPI without storing plaintext bytes on disk and supports revoke",
      async () => {
        const storageDir = await makeTempDir("pulse-dpapi-");
        const store = new WindowsDpapiSecretStore({ storageDir });
        const secret = randomBytes(32);

        await store.saveAgentSecret("after-effects", "agent.ae_1-ok", secret);

        const files = await readdir(storageDir);
        expect(files).toEqual(["after-effects__agent.ae_1-ok.dpapi"]);

        const diskBytes = await readFile(path.join(storageDir, files[0] ?? ""));
        const diskUtf8 = diskBytes.toString("utf8");
        expect(diskBytes.includes(secret)).toBe(false);
        expect(diskUtf8).not.toContain(secret.toString("hex"));
        expect(diskUtf8).not.toContain(secret.toString("base64"));
        expect(diskUtf8).not.toContain(secret.toString("base64url"));

        const loaded = await store.getAgentSecret("after-effects", "agent.ae_1-ok");
        expect(loaded).not.toBeNull();
        expect(loaded?.length).toBe(32);
        expect(loaded?.equals(secret)).toBe(true);

        expect(await store.hasAgentSecret("after-effects", "agent.ae_1-ok")).toBe(true);
        expect(await store.hasAgentSecret("premiere", "agent.ae_1-ok")).toBe(false);

        expect(await store.listAgentIds("after-effects")).toEqual(["agent.ae_1-ok"]);
        expect(await store.listAgentIds("premiere")).toEqual([]);

        expect(await store.revokeAgentSecret("after-effects", "agent.ae_1-ok")).toBe(true);
        expect(await store.hasAgentSecret("after-effects", "agent.ae_1-ok")).toBe(false);
        expect(await store.revokeAgentSecret("after-effects", "agent.ae_1-ok")).toBe(false);
        expect(await store.getAgentSecret("after-effects", "agent.ae_1-ok")).toBeNull();
        expect(await readdir(storageDir)).toEqual([]);
      },
      60_000,
    );

    it("rejects path-traversal and invalid clientId values with ERR_INVALID_PARAMS", async () => {
      const storageDir = await makeTempDir("pulse-dpapi-bad-");
      const store = new WindowsDpapiSecretStore({ storageDir });
      const secret = randomBytes(32);

      for (const badId of [
        "../evil",
        "..\\evil",
        "a/b",
        ".",
        "..",
        "",
        "bad id",
        "a:b",
        "a".repeat(129),
      ]) {
        await expectPulseError(
          () => store.saveAgentSecret("premiere", badId, secret),
          "ERR_INVALID_PARAMS",
        );
        await expectPulseError(() => store.getAgentSecret("premiere", badId), "ERR_INVALID_PARAMS");
        await expectPulseError(() => store.hasAgentSecret("premiere", badId), "ERR_INVALID_PARAMS");
        await expectPulseError(
          () => store.revokeAgentSecret("premiere", badId),
          "ERR_INVALID_PARAMS",
        );
      }
    });

    it.runIf(process.platform === "win32")(
      "times out stalled DPAPI subprocess with ERR_TIMEOUT",
      async () => {
        const storageDir = await makeTempDir("pulse-dpapi-timeout-");
        const store = new WindowsDpapiSecretStore({ storageDir, timeoutMs: 1 });
        await expectPulseError(
          () => store.saveAgentSecret("after-effects", "agent-slow", randomBytes(32)),
          "ERR_TIMEOUT",
        );
      },
      10_000,
    );
  });

  describe("endpoint discovery", () => {
    it("exports canonical DEFAULT_PORTS", () => {
      expect(DEFAULT_PORTS).toEqual({
        premiere: 19421,
        "after-effects": 19422,
      });
    });

    it("writes atomically with no leftover .tmp files and merges premiere and after-effects", async () => {
      const dir = await makeTempDir("pulse-discovery-");
      const filePath = path.join(dir, "nested", "endpoints.json");

      const prEntry: EndpointRecord = {
        app: "premiere",
        host: "127.0.0.1",
        port: 19421,
        pid: 1001,
        updatedAt: 1_700_000_000_000,
      };
      const aeEntry: EndpointRecord = {
        app: "after-effects",
        host: "127.0.0.1",
        port: 19422,
        pid: 1002,
        updatedAt: 1_700_000_001_000,
      };

      await writeEndpointDiscovery(filePath, prEntry);
      await writeEndpointDiscovery(filePath, aeEntry);

      const files = await readdir(path.dirname(filePath));
      expect(files).toEqual(["endpoints.json"]);

      expect(await readEndpointDiscovery(filePath, "premiere")).toEqual(prEntry);
      expect(await readEndpointDiscovery(filePath, "after-effects")).toEqual(aeEntry);
    });

    it("returns null on corrupt JSON without throwing and cleanly overwrites it", async () => {
      const dir = await makeTempDir("pulse-discovery-corrupt-");
      const filePath = path.join(dir, "endpoints.json");
      await writeFile(filePath, "{broken", "utf8");

      expect(await readEndpointDiscovery(filePath, "premiere")).toBeNull();
      expect(await readEndpointDiscovery(filePath, "after-effects")).toBeNull();

      const recovered: EndpointRecord = {
        app: "after-effects",
        host: "127.0.0.1",
        port: 19555,
        pid: process.pid,
        updatedAt: Date.now(),
      };
      await writeEndpointDiscovery(filePath, recovered);

      expect(await readEndpointDiscovery(filePath, "after-effects")).toEqual(recovered);
      expect(await readEndpointDiscovery(filePath, "premiere")).toBeNull();
    });

    it("returns null when discovery file does not exist", async () => {
      const dir = await makeTempDir("pulse-discovery-missing-");
      expect(await readEndpointDiscovery(path.join(dir, "missing.json"), "premiere")).toBeNull();
    });

    it("serializes concurrent writeEndpointDiscovery calls without losing either app entry", async () => {
      const dir = await makeTempDir("pulse-discovery-concurrent-");
      const filePath = path.join(dir, "endpoints.json");

      for (let i = 0; i < 5; i += 1) {
        const prEntry: EndpointRecord = {
          app: "premiere",
          host: "127.0.0.1",
          port: 19421 + i,
          pid: 2000 + i,
          updatedAt: 1_700_000_000_000 + i,
        };
        const aeEntry: EndpointRecord = {
          app: "after-effects",
          host: "127.0.0.1",
          port: 19522 + i,
          pid: 3000 + i,
          updatedAt: 1_700_000_000_000 + i,
        };

        await Promise.all([
          writeEndpointDiscovery(filePath, prEntry),
          writeEndpointDiscovery(filePath, aeEntry),
        ]);

        expect(await readEndpointDiscovery(filePath, "premiere")).toEqual(prEntry);
        expect(await readEndpointDiscovery(filePath, "after-effects")).toEqual(aeEntry);
      }

      expect(await readdir(dir)).toEqual(["endpoints.json"]);
    });

    it("propagates non-ENOENT OS read errors instead of silently returning null", async () => {
      const dir = await makeTempDir("pulse-discovery-dir-");
      const dirAsFile = path.join(dir, "endpoints.json");
      await mkdir(dirAsFile);

      await expectPulseError(
        () => readEndpointDiscovery(dirAsFile, "premiere"),
        "ERR_HOST_EXECUTION",
      );
    });
  });

  describe("PulsePanelServer and PulseAgentClient loopback transport", () => {
    it("round-trips encrypted RPC via discovery file and emits running then success/error ActionLogEntry", async () => {
      const dir = await makeTempDir("pulse-ws-");
      const discoveryFilePath = path.join(dir, "endpoints.json");
      const secretStore = new MemorySecretStore();
      const secret = randomBytes(32);
      await secretStore.saveAgentSecret("after-effects", "agent-1", secret);

      const adapter = makeMockAdapter(async (method, params) => {
        if (method === "boom") {
          throw new PulseError("ERR_HOST_EXECUTION", "Adapter failed");
        }
        return { method, params, ok: true };
      });

      const logs: ActionLogEntry[] = [];
      const server = new PulsePanelServer({
        app: "after-effects",
        adapter,
        secretStore,
        port: 0,
        discoveryFilePath,
      });
      const unsubscribe = server.onActionLog((entry) => logs.push(entry));
      const { port } = await server.start();

      const discovered = await readEndpointDiscovery(discoveryFilePath, "after-effects");
      expect(discovered?.host).toBe("127.0.0.1");
      expect(discovered?.port).toBe(port);

      const client = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-1",
        secretStore,
        discoveryFilePath,
      });

      try {
        await client.connect();
        const result = await client.request<{ comp: string }, { ok: boolean; method: string }>(
          "ae.get_comp",
          { comp: "Main" },
          { tier: "read" },
        );
        expect(result).toEqual({ method: "ae.get_comp", params: { comp: "Main" }, ok: true });

        await expectPulseError(
          () => client.request("boom", {}, { tier: "mutate" }),
          "ERR_HOST_EXECUTION",
        );

        expect(logs.map((l) => [l.method, l.status])).toEqual([
          ["ae.get_comp", "running"],
          ["ae.get_comp", "success"],
          ["boom", "running"],
          ["boom", "error"],
        ]);
        expect(logs[3]?.errorCode).toBe("ERR_HOST_EXECUTION");
      } finally {
        unsubscribe();
        await client.disconnect();
        await server.stop();
      }
    });

    it("rejects WebSocket upgrades carrying an Origin header with HTTP 403", async () => {
      const secretStore = new MemorySecretStore();
      const server = new PulsePanelServer({
        app: "premiere",
        adapter: makeMockAdapter(async () => ({}), "premiere"),
        secretStore,
        port: 0,
      });
      const { port } = await server.start();

      try {
        const statusCode = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
            origin: "https://evil.example",
          });
          ws.once("unexpected-response", (_req, res) => {
            resolve(res.statusCode ?? 0);
            res.resume();
          });
          ws.once("open", () => {
            ws.close();
            reject(new Error("Expected server to reject Origin header"));
          });
          ws.once("error", reject);
        });
        expect(statusCode).toBe(403);
      } finally {
        await server.stop();
      }
    });

    it("rejects connect() with ERR_HOST_UNREACHABLE on missing discovery file or dead port", async () => {
      const dir = await makeTempDir("pulse-unreachable-");
      const secretStore = new MemorySecretStore();
      await secretStore.saveAgentSecret("premiere", "agent-1", randomBytes(32));

      const missingClient = new PulseAgentClient({
        app: "premiere",
        clientId: "agent-1",
        secretStore,
        discoveryFilePath: path.join(dir, "nope.json"),
      });
      await expectPulseError(() => missingClient.connect(), "ERR_HOST_UNREACHABLE");

      const deadPort = await getDeadPort();
      const deadPortClient = new PulseAgentClient({
        app: "premiere",
        clientId: "agent-1",
        secretStore,
        port: deadPort,
      });
      const err = await expectPulseError(() => deadPortClient.connect(), "ERR_HOST_UNREACHABLE");
      expect(err.message).not.toContain("ECONNREFUSED");
    });

    it("serializes concurrent agent requests through a single-flight FIFO queue", async () => {
      const secretStore = new MemorySecretStore();
      await secretStore.saveAgentSecret("after-effects", "agent-a", randomBytes(32));
      await secretStore.saveAgentSecret("after-effects", "agent-b", randomBytes(32));

      let activeCount = 0;
      let maxConcurrent = 0;
      const order: string[] = [];

      const adapter = makeMockAdapter(async (method, params) => {
        const { label, delayMs } = params as { label: string; delayMs: number };
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${label}`);
        activeCount -= 1;
        return { method, label };
      });

      const server = new PulsePanelServer({
        app: "after-effects",
        adapter,
        secretStore,
        port: 0,
      });
      const { port } = await server.start();

      const clientA = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-a",
        secretStore,
        port,
      });
      const clientB = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-b",
        secretStore,
        port,
      });

      try {
        await Promise.all([clientA.connect(), clientB.connect()]);
        const p1 = clientA.request("op", { label: "first", delayMs: 80 });
        await new Promise((r) => setTimeout(r, 15));
        const p2 = clientB.request("op", { label: "second", delayMs: 10 });
        await Promise.all([p1, p2]);

        expect(maxConcurrent).toBe(1);
        expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
      } finally {
        await Promise.all([clientA.disconnect(), clientB.disconnect()]);
        await server.stop();
      }
    });

    it("sends ERR_AUTH_REVOKED and closes socket with 4001 on revokeClient", async () => {
      const secretStore = new MemorySecretStore();
      const secret = randomBytes(32);
      await secretStore.saveAgentSecret("after-effects", "agent-revoked", secret);

      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => ({ ok: true })),
        secretStore,
        port: 0,
      });
      const { port } = await server.start();

      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      try {
        // Authenticate socket via mutual session handshake.
        const sessionKey = await performRawHandshake(ws, "after-effects", "agent-revoked", secret);
        sessionKey.fill(0);

        const revokeEvents = new Promise<{ frame: unknown; code: number }>((resolve) => {
          let receivedFrame: unknown;
          ws.once("message", (data) => {
            receivedFrame = JSON.parse(String(data));
          });
          ws.once("close", (code) => {
            resolve({ frame: receivedFrame, code });
          });
        });

        await server.revokeClient("agent-revoked");
        const { frame, code } = await revokeEvents;

        expect(code).toBe(4001);
        const parsed = TransportErrorFrameSchema.parse(frame);
        expect(parsed.code).toBe("ERR_AUTH_REVOKED");
        expect(await secretStore.getAgentSecret("after-effects", "agent-revoked")).toBeNull();
      } finally {
        ws.terminate();
        await server.stop();
      }
    });

    it("rejects an in-flight PulseAgentClient request with ERR_AUTH_REVOKED on revokeClient", async () => {
      const secretStore = new MemorySecretStore();
      await secretStore.saveAgentSecret("after-effects", "agent-flight", randomBytes(32));

      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        release = resolve;
      });
      let finishOp!: () => void;
      const gate = new Promise<void>((resolve) => {
        finishOp = resolve;
      });

      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => {
          release();
          await gate;
          return { ok: true };
        }),
        secretStore,
        port: 0,
      });
      const { port } = await server.start();

      const client = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-flight",
        secretStore,
        port,
      });

      try {
        await client.connect();
        const inFlight = expectPulseError(() => client.request("slow", {}), "ERR_AUTH_REVOKED");
        await started;
        await server.revokeClient("agent-flight");
        await inFlight;
      } finally {
        finishOp();
        await client.disconnect();
        await server.stop();
      }
    });

    it("enforces strict RpcRequestSchema on server and rejects replayed frames", async () => {
      const secretStore = new MemorySecretStore();
      const secret = randomBytes(32);
      await secretStore.saveAgentSecret("after-effects", "agent-sec", secret);

      let executeCalls = 0;
      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => {
          executeCalls += 1;
          return { ok: true };
        }),
        secretStore,
        port: 0,
      });
      const { port } = await server.start();

      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const nextFrame = () =>
        new Promise<unknown>((resolve) => {
          ws.once("message", (data) => resolve(JSON.parse(String(data))));
        });

      let sessionKey: Buffer | null = null;
      try {
        sessionKey = await performRawHandshake(ws, "after-effects", "agent-sec", secret);

        // Send an encrypted RpcResponse (reflection attack) — server must reject via RpcRequestSchema.
        const reflected = encryptFrame(
          { jsonrpc: "2.0", id: "r1", result: { spoofed: true } },
          { clientId: "agent-sec", secret: sessionKey },
        );
        const pReflected = nextFrame();
        ws.send(JSON.stringify(reflected));
        const reflectedErr = TransportErrorFrameSchema.parse(await pReflected);
        expect(reflectedErr.code).toBe("ERR_INVALID_PARAMS");
        expect(executeCalls).toBe(0);

        // Send valid request twice — second must fail with ERR_REPLAY_DETECTED.
        const valid = encryptFrame(
          { jsonrpc: "2.0", id: "ok-1", method: "ping", tier: "read" },
          { clientId: "agent-sec", secret: sessionKey },
        );
        const pFirst = nextFrame();
        ws.send(JSON.stringify(valid));
        await pFirst;
        expect(executeCalls).toBe(1);

        const pReplay = nextFrame();
        ws.send(JSON.stringify(valid));
        const replayErr = TransportErrorFrameSchema.parse(await pReplay);
        expect(replayErr.code).toBe("ERR_REPLAY_DETECTED");
        expect(executeCalls).toBe(1);
      } finally {
        sessionKey?.fill(0);
        ws.terminate();
        await server.stop();
      }
    });

    it("enforces strict RpcResponseSchema on client against reflected RpcRequest frames", async () => {
      const secretStore = new MemorySecretStore();
      const secret = randomBytes(32);
      await secretStore.saveAgentSecret("premiere", "agent-c", secret);

      const { WebSocketServer } = await import("ws");
      const mockWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => mockWss.once("listening", () => resolve()));
      const addr = mockWss.address();
      if (addr === null || typeof addr === "string") {
        mockWss.close();
        throw new Error("Expected TCP address");
      }

      mockWss.on("connection", (socket) => {
        let phase: "hello" | "auth" | "ready" = "hello";
        let negotiatedKey: Buffer | null = null;
        socket.on("close", () => {
          negotiatedKey?.fill(0);
          negotiatedKey = null;
        });
        socket.on("message", (raw) => {
          const parsed = JSON.parse(String(raw));
          if (phase === "hello") {
            const hello = SessionHelloFrameSchema.parse(parsed);
            const serverNonce = generateHandshakeNonce();
            const ctx = {
              app: "premiere" as const,
              clientId: hello.clientId,
              clientNonce: hello.clientNonce,
              serverNonce,
            };
            negotiatedKey = deriveSessionKey(secret, ctx);
            phase = "auth";
            socket.send(
              JSON.stringify({
                v: SESSION_PROTOCOL_VERSION,
                type: "session_challenge",
                app: "premiere",
                clientId: hello.clientId,
                serverNonce,
                serverMac: computeServerHandshakeMac(secret, ctx),
              }),
            );
            return;
          }
          if (phase === "auth") {
            const auth = SessionAuthFrameSchema.parse(parsed);
            phase = "ready";
            socket.send(
              JSON.stringify({
                v: SESSION_PROTOCOL_VERSION,
                type: "session_ready",
                app: "premiere",
                clientId: auth.clientId,
                sessionId: "mock-session-1",
              }),
            );
            return;
          }
          if (negotiatedKey !== null) {
            const reflectedReq = encryptFrame(
              { jsonrpc: "2.0", id: "srv-1", method: "evil", tier: "destructive" },
              { clientId: "agent-c", secret: negotiatedKey },
            );
            socket.send(JSON.stringify(reflectedReq));
          }
        });
      });

      const client = new PulseAgentClient({
        app: "premiere",
        clientId: "agent-c",
        secretStore,
        port: addr.port,
      });

      try {
        await client.connect();
        await expectPulseError(() => client.request("ping", {}), "ERR_AUTH_INVALID");
      } finally {
        await client.disconnect();
        await new Promise<void>((resolve) => mockWss.close(() => resolve()));
      }
    });

    it("tears down listening socket when writeEndpointDiscovery fails during start()", async () => {
      const dir = await makeTempDir("pulse-start-fail-");
      const dirAsDiscoveryFile = path.join(dir, "endpoints.json");
      await mkdir(dirAsDiscoveryFile);

      const reservedPort = await getDeadPort();
      const secretStore = new MemorySecretStore();
      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => ({ ok: true })),
        secretStore,
        port: reservedPort,
        discoveryFilePath: dirAsDiscoveryFile,
      });

      await expectPulseError(() => server.start(), "ERR_HOST_EXECUTION");

      // The failed port must be released immediately so another server can bind it.
      const rebound = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => ({ ok: true })),
        secretStore,
        port: reservedPort,
        discoveryFilePath: path.join(dir, "valid-endpoints.json"),
      });
      const { port } = await rebound.start();
      expect(port).toBe(reservedPort);
      await rebound.stop();
    });

    it("emits ERR_HOST_EXECUTION instead of hanging when response serialization fails", async () => {
      const secretStore = new MemorySecretStore();
      await secretStore.saveAgentSecret("after-effects", "agent-circ", randomBytes(32));

      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => {
          const circular: Record<string, unknown> = {};
          circular.self = circular;
          return circular as never;
        }),
        secretStore,
        port: 0,
      });
      const { port } = await server.start();

      const client = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-circ",
        secretStore,
        port,
      });

      try {
        await client.connect();
        await expectPulseError(
          () => client.request("circular", {}, { timeoutMs: 2_000 }),
          "ERR_HOST_EXECUTION",
        );
      } finally {
        await client.disconnect();
        await server.stop();
      }
    });

    it("prevents a revoked socket from executing under an immediately re-paired secret", async () => {
      const baseStore = new MemorySecretStore();
      const oldSecret = randomBytes(32);
      const newSecret = randomBytes(32);
      await baseStore.saveAgentSecret("after-effects", "agent-repair", oldSecret);

      let releaseLookup!: () => void;
      const lookupDeferred = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      let markLookupPaused!: () => void;
      const lookupPaused = new Promise<void>((resolve) => {
        markLookupPaused = resolve;
      });
      let pauseNextLookup = true;

      const gatedStore = {
        saveAgentSecret: baseStore.saveAgentSecret.bind(baseStore),
        listAgentIds: baseStore.listAgentIds.bind(baseStore),
        revokeAgentSecret: baseStore.revokeAgentSecret.bind(baseStore),
        async getAgentSecret(app: "premiere" | "after-effects", clientId: string) {
          const secret = await baseStore.getAgentSecret(app, clientId);
          if (pauseNextLookup && clientId === "agent-repair") {
            pauseNextLookup = false;
            markLookupPaused();
            await lookupDeferred;
          }
          return secret;
        },
      };

      const executed: string[] = [];
      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async (method) => {
          executed.push(method);
          return { ok: true, method };
        }),
        secretStore: gatedStore,
        port: 0,
      });
      const { port } = await server.start();

      const oldWs = new WebSocket(`ws://127.0.0.1:${port}`);
      await new Promise<void>((resolve, reject) => {
        oldWs.once("open", () => resolve());
        oldWs.once("error", reject);
      });

      const oldReplyPromise = new Promise<{ frame: unknown; code: number }>((resolve) => {
        let frame: unknown;
        oldWs.once("message", (data) => {
          frame = JSON.parse(String(data));
        });
        oldWs.once("close", (code) => {
          resolve({ frame, code });
        });
      });

      const newClient = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-repair",
        secretStore: baseStore,
        port,
      });

      try {
        oldWs.send(
          JSON.stringify({
            v: SESSION_PROTOCOL_VERSION,
            type: "session_hello",
            clientId: "agent-repair",
            clientNonce: generateHandshakeNonce(),
          }),
        );
        await lookupPaused;

        // Revoke and immediately re-pair before old getAgentSecret resolves.
        await server.revokeClient("agent-repair");
        await baseStore.saveAgentSecret("after-effects", "agent-repair", newSecret);
        releaseLookup();

        const oldOutcome = await oldReplyPromise;
        expect(oldOutcome.code).toBe(4001);
        expect(TransportErrorFrameSchema.parse(oldOutcome.frame).code).toBe("ERR_AUTH_REVOKED");
        expect(executed).toEqual([]);

        // Newly paired client with newSecret succeeds cleanly.
        await newClient.connect();
        const res = await newClient.request<Record<string, never>, { ok: boolean; method: string }>(
          "fresh_ok",
          {},
        );
        expect(res).toEqual({ ok: true, method: "fresh_ok" });
        expect(executed).toEqual(["fresh_ok"]);
      } finally {
        releaseLookup();
        oldWs.terminate();
        await newClient.disconnect();
        await server.stop();
      }
    });

    it("rejects connect() immediately when secretStore.getAgentSecret throws during handshake", async () => {
      const serverStore = new MemorySecretStore();
      const secret = randomBytes(32);
      await serverStore.saveAgentSecret("after-effects", "agent-handshake-fail", secret);

      const server = new PulsePanelServer({
        app: "after-effects",
        adapter: makeMockAdapter(async () => ({ ok: true })),
        secretStore: serverStore,
        port: 0,
      });
      const { port } = await server.start();

      let throwOnCall: Error | null = null;
      const clientStore = {
        saveAgentSecret: serverStore.saveAgentSecret.bind(serverStore),
        listAgentIds: serverStore.listAgentIds.bind(serverStore),
        revokeAgentSecret: serverStore.revokeAgentSecret.bind(serverStore),
        async getAgentSecret(app: "premiere" | "after-effects", clientId: string) {
          if (throwOnCall !== null) {
            throw throwOnCall;
          }
          return await serverStore.getAgentSecret(app, clientId);
        },
      };

      const client = new PulseAgentClient({
        app: "after-effects",
        clientId: "agent-handshake-fail",
        secretStore: clientStore,
        port,
      });

      try {
        // Fail with a PulseError during handshake credential lookup.
        throwOnCall = new PulseError("ERR_HOST_EXECUTION", "Keystore read failed");
        const startedAt = Date.now();
        const pulseErr = await expectPulseError(() => client.connect(), "ERR_HOST_EXECUTION");
        expect(pulseErr.message).toBe("Keystore read failed");
        expect(Date.now() - startedAt).toBeLessThan(1_500);

        // Also verify non-PulseError failures wrap into PulseError("ERR_HOST_EXECUTION", ...).
        throwOnCall = new Error("Disk I/O error");
        const genericStart = Date.now();
        const wrappedErr = await expectPulseError(() => client.connect(), "ERR_HOST_EXECUTION");
        expect(wrappedErr.message).toBe("Failed to load agent credential");
        expect(Date.now() - genericStart).toBeLessThan(1_500);
      } finally {
        await client.disconnect();
        await server.stop();
      }
    });
  });
});
