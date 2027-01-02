import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AE_METHODS,
  PULSE_EVENTS,
  PulseError,
  type AeEffectInfo,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type RpcNotification,
} from "@pulse/protocol";
import {
  MemorySecretStore,
  PulseAgentClient,
  readEndpointDiscovery,
  redeemPairingBundle,
} from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AePanelRuntime, type VisibilitySource } from "../src/panel-runtime.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const requireFromTest = createRequire(import.meta.url);

const BASE_CAPABILITIES: HostCapabilities = {
  app: "after-effects",
  hostVersion: "25.1.0",
  adapterKind: "cep-es3",
  supportsAtomicUndoGroup: true,
  supportsSequenceSnapshot: false,
  canEnumerateInstalledEffects: true,
  canCaptureFrame: true,
};

const INITIAL_EFFECTS: AeEffectInfo[] = [
  {
    displayName: "Gaussian Blur",
    matchName: "ADBE Gaussian Blur 2",
    category: "Blur & Sharpen",
    version: "2.0",
    isThirdParty: false,
  },
  {
    displayName: "Deep Glow",
    matchName: "PEDG",
    category: "Plugin Everything",
    version: "1.5",
    isThirdParty: true,
  },
];

function createMockAdapter(overrides?: {
  effects?: AeEffectInfo[];
  onExecute?: (method: string, params: unknown, ctx: ExecutionContext) => Promise<unknown>;
}): HostAdapter {
  const currentEffects = overrides?.effects ?? INITIAL_EFFECTS;
  const execute = vi.fn(
    async (method: string, params: unknown, ctx: ExecutionContext): Promise<unknown> => {
      if (overrides?.onExecute) {
        return overrides.onExecute(method, params, ctx);
      }
      if (method === AE_METHODS.LIST_EFFECTS) {
        return { effects: currentEffects, totalCount: currentEffects.length };
      }
      if (method === AE_METHODS.CREATE_COMP) {
        return {
          comp: {
            id: 7,
            name: (params as { name?: string }).name ?? "Comp",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 0,
          },
        };
      }
      if (method === AE_METHODS.UNDO_LAST) {
        return { undone: true };
      }
      throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
    },
  );
  return {
    getCapabilities: vi.fn(async () => BASE_CAPABILITIES),
    execute: execute as HostAdapter["execute"],
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

const tempDirs: string[] = [];
const runtimes: AePanelRuntime[] = [];
const clients: PulseAgentClient[] = [];

async function makeDiscoveryPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-ae-runtime-test-"));
  tempDirs.push(dir);
  return path.join(dir, "endpoints.json");
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.disconnect().catch(() => undefined)));
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop().catch(() => undefined)));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("AePanelRuntime", () => {
  it("starts loopback server, writes discovery file, loads capabilities & effects, and keeps stable snapshots", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const adapter = createMockAdapter();
    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
    });
    runtimes.push(runtime);

    const before = runtime.getSnapshot();
    expect(runtime.getSnapshot()).toBe(before);

    const listener = vi.fn();
    const unsubscribe = runtime.subscribe(listener);

    const { port } = await runtime.start();
    expect(port).toBeGreaterThan(0);

    const after = runtime.getSnapshot();
    expect(after).not.toBe(before);
    expect(runtime.getSnapshot()).toBe(after);
    expect(listener).toHaveBeenCalled();
    expect(after.connectionState).toBe("listening");
    expect(after.port).toBe(port);
    expect(after.capabilities).toEqual(BASE_CAPABILITIES);
    expect(after.effects).toEqual(INITIAL_EFFECTS);
    expect(after.isScanningEffects).toBe(false);
    expect(after.pairedClients).toEqual([]);
    expect(after.lastError).toBeNull();

    const discovery = await readEndpointDiscovery(discoveryFilePath, "after-effects");
    expect(discovery).not.toBeNull();
    expect(discovery?.host).toBe("127.0.0.1");
    expect(discovery?.port).toBe(port);

    unsubscribe();
  });

  it("pairs a client with a 5-min TTL encrypted bundle, stores secret, and revokes cleanly", async () => {
    const nowMs = 1_700_000_000_000;
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new AePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      now: () => nowMs,
    });
    runtimes.push(runtime);
    await runtime.start();

    const pairing = await runtime.startPairing("claude-code");
    expect(pairing.clientId).toBe("claude-code");
    expect(pairing.pin).toMatch(/^\d{6}$/);
    expect(pairing.expiresAt).toBe(nowMs + 5 * 60 * 1000);

    const redeemed = await redeemPairingBundle({
      pairingKey: pairing.pairingKey,
      pin: pairing.pin,
      nowMs,
    });
    expect(redeemed.app).toBe("after-effects");
    expect(redeemed.clientId).toBe("claude-code");

    const storedSecret = await secretStore.getAgentSecret("after-effects", "claude-code");
    expect(storedSecret).not.toBeNull();
    expect(storedSecret?.equals(redeemed.secret)).toBe(true);

    expect(runtime.getSnapshot().activePairing).toEqual(pairing);
    expect(runtime.getSnapshot().pairedClients).toEqual(["claude-code"]);

    await runtime.revokeClient("claude-code");
    expect(await secretStore.getAgentSecret("after-effects", "claude-code")).toBeNull();
    expect(runtime.getSnapshot().pairedClients).toEqual([]);
    expect(runtime.getSnapshot().activePairing).toBeNull();
  });

  it("queues mutate RPC approvals in Confirm Mode for approve, reject, and approve_5m", async () => {
    const nowMs = 1_700_000_000_000;
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const adapter = createMockAdapter();
    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 5_000,
      now: () => nowMs,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);
    expect(runtime.getSnapshot().confirmMutations).toBe(true);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // 1. Approve flow
    const approvePromise = client.request<{ name: string }, { comp: { name: string } }>(
      AE_METHODS.CREATE_COMP,
      { name: "ApprovedComp" },
      { tier: "mutate" },
    );

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    const pendingApprove = runtime.getSnapshot().pendingApproval;
    expect(pendingApprove?.clientId).toBe("claude-code");
    expect(pendingApprove?.method).toBe(AE_METHODS.CREATE_COMP);
    expect(pendingApprove?.tier).toBe("mutate");

    runtime.resolveApproval(pendingApprove!.requestId, "approve");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    const approvedRes = await approvePromise;
    expect(approvedRes.comp.name).toBe("ApprovedComp");
    await waitFor(() =>
      runtime.getSnapshot().actionLogs.some((entry) => entry.status === "success"),
    );
    // Ensure running -> success updates in place with no duplicate IDs
    const idsAfterApprove = runtime.getSnapshot().actionLogs.map((e) => e.id);
    expect(new Set(idsAfterApprove).size).toBe(idsAfterApprove.length);

    // 2. Reject flow
    const rejectPromise = client.request(
      AE_METHODS.CREATE_COMP,
      { name: "RejectedComp" },
      { tier: "mutate" },
    );

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    const pendingReject = runtime.getSnapshot().pendingApproval;
    expect(pendingReject?.method).toBe(AE_METHODS.CREATE_COMP);

    runtime.resolveApproval(pendingReject!.requestId, "reject");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    await expect(rejectPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );
    await waitFor(() =>
      runtime.getSnapshot().actionLogs.some((entry) => entry.status === "blocked"),
    );
    expect(
      runtime
        .getSnapshot()
        .actionLogs.some(
          (entry) => entry.status === "blocked" && entry.errorCode === "ERR_PERMISSION_DENIED",
        ),
    ).toBe(true);

    // 3. Approve All (5m) flow
    const approve5mPromise = client.request<{ name: string }, { comp: { name: string } }>(
      AE_METHODS.CREATE_COMP,
      { name: "WindowComp1" },
      { tier: "mutate" },
    );
    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    runtime.resolveApproval(runtime.getSnapshot().pendingApproval!.requestId, "approve_5m");
    await approve5mPromise;

    expect(runtime.getSnapshot().approveAllUntil).toBe(nowMs + 5 * 60 * 1000);
    const followUp = await client.request<{ name: string }, { comp: { name: string } }>(
      AE_METHODS.CREATE_COMP,
      { name: "WindowComp2" },
      { tier: "mutate" },
    );
    expect(followUp.comp.name).toBe("WindowComp2");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
  });

  it("supports rescanEffects, undoLast, allowDestructive policy, maxActionLogs bound, and toggleLock", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let scanCount = 0;
    const adapter = createMockAdapter({
      onExecute: async (method) => {
        if (method === AE_METHODS.LIST_EFFECTS) {
          scanCount += 1;
          return {
            effects:
              scanCount === 1
                ? INITIAL_EFFECTS
                : [
                    ...INITIAL_EFFECTS,
                    {
                      displayName: "Optical Flares",
                      matchName: "VIDEOCOPILOT OpticalFlares",
                      category: "Video Copilot",
                      version: "1.3",
                      isThirdParty: true,
                    },
                  ],
            totalCount: scanCount === 1 ? 2 : 3,
          };
        }
        if (method === AE_METHODS.UNDO_LAST) {
          return { undone: true };
        }
        return {
          comp: {
            id: 1,
            name: "Bounded",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 0,
          },
        };
      },
    });
    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      maxActionLogs: 2,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    const rescanned = await runtime.rescanEffects();
    expect(rescanned).toHaveLength(3);
    expect(runtime.getSnapshot().effects).toHaveLength(3);
    expect(runtime.getSnapshot().isScanningEffects).toBe(false);

    await runtime.undoLast();
    expect(adapter.execute).toHaveBeenCalledWith(
      AE_METHODS.UNDO_LAST,
      {},
      expect.objectContaining({ tier: "mutate" }),
    );

    runtime.setAllowDestructive(true);
    expect(runtime.getSnapshot().allowDestructive).toBe(true);
    runtime.setAllowDestructive(false);
    expect(runtime.getSnapshot().allowDestructive).toBe(false);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(AE_METHODS.CREATE_COMP, { name: "A" }, { tier: "mutate" });
    await client.request(AE_METHODS.CREATE_COMP, { name: "B" }, { tier: "mutate" });
    await client.request(AE_METHODS.CREATE_COMP, { name: "C" }, { tier: "mutate" });
    expect(runtime.getSnapshot().actionLogs).toHaveLength(2);

    await client.disconnect();

    await runtime.toggleLock();
    expect(runtime.getSnapshot().connectionState).toBe("locked");
    expect(runtime.getSnapshot().port).toBeNull();

    await runtime.toggleLock();
    expect(runtime.getSnapshot().connectionState).toBe("listening");
    expect(runtime.getSnapshot().port).toBeGreaterThan(0);
  });

  it("rejects and clears pending approval on stop() so shutdown never hangs", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new AePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 60_000,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const pendingReq = client
      .request(AE_METHODS.CREATE_COMP, { name: "DuringStop" }, { tier: "mutate" })
      .catch((err: unknown) => err);

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);

    await runtime.stop();
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    const outcome = await pendingReq;
    expect(outcome).toBeInstanceOf(PulseError);
  });

  it("clears pendingApproval synchronously on revokeClient even if server revocation fails", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new AePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 60_000,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const pendingReq = client
      .request(AE_METHODS.CREATE_COMP, { name: "RevokedPending" }, { tier: "mutate" })
      .catch((err: unknown) => err);

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);

    vi.spyOn(secretStore, "revokeAgentSecret").mockRejectedValueOnce(new Error("dpapi boom"));
    const revokePromise = runtime.revokeClient("claude-code");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    await expect(revokePromise).rejects.toThrow("dpapi boom");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    const outcome = await pendingReq;
    expect(outcome).toBeInstanceOf(PulseError);
  });

  it("serializes overlapping start(), stop(), and start() calls without tearing down the newest server", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new AePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
    });
    runtimes.push(runtime);

    const pStart1 = runtime.start();
    const pStop = runtime.stop();
    const pStart2 = runtime.start();

    const [res1, , res2] = await Promise.all([pStart1, pStop, pStart2]);
    expect(res1.port).toBeGreaterThan(0);
    expect(res2.port).toBeGreaterThan(0);
    expect(runtime.getSnapshot().connectionState).toBe("listening");
    expect(runtime.getSnapshot().port).toBe(res2.port);

    await runtime.startPairing("claude-code");
    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port: res2.port,
    });
    clients.push(client);
    await client.connect();

    const effects = await client.request<Record<string, never>, { totalCount: number }>(
      AE_METHODS.LIST_EFFECTS,
      {},
      { tier: "read" },
    );
    expect(effects.totalCount).toBe(INITIAL_EFFECTS.length);
  });

  it("gates spoofed tier: read on ae.create_comp and ae.apply_effect through Confirm Mode with tier mutate", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const seenCtxTiers: Array<{ method: string; tier: string }> = [];
    const adapter = createMockAdapter({
      onExecute: async (method, params, ctx) => {
        seenCtxTiers.push({ method, tier: ctx.tier });
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        if (method === AE_METHODS.CREATE_COMP) {
          return {
            comp: {
              id: 9,
              name: (params as { name?: string }).name ?? "Spoofed",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 0,
            },
          };
        }
        return {
          compName: "Main",
          layerIndex: 1,
          effectName: "Glow",
          effectMatchName: "ADBE Glo2",
          effectIndex: 1,
        };
      },
    });
    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 5_000,
      liveContextPollMs: 0,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // Spoofed tier: "read" on ae.create_comp must still trigger Confirm Mode as "mutate".
    const createPromise = client.request(
      AE_METHODS.CREATE_COMP,
      { name: "SpoofedComp" },
      { tier: "read" },
    );
    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    expect(runtime.getSnapshot().pendingApproval?.method).toBe(AE_METHODS.CREATE_COMP);
    expect(runtime.getSnapshot().pendingApproval?.tier).toBe("mutate");
    runtime.resolveApproval(runtime.getSnapshot().pendingApproval!.requestId, "approve");
    await createPromise;

    // Spoofed tier: "read" on ae.apply_effect must also be gated as "mutate" and rejected cleanly.
    const applyPromise = client
      .request(AE_METHODS.APPLY_EFFECT, { matchName: "ADBE Glo2" }, { tier: "read" })
      .catch((err: unknown) => err);
    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    expect(runtime.getSnapshot().pendingApproval?.method).toBe(AE_METHODS.APPLY_EFFECT);
    expect(runtime.getSnapshot().pendingApproval?.tier).toBe("mutate");
    runtime.resolveApproval(runtime.getSnapshot().pendingApproval!.requestId, "reject");
    const applyOutcome = await applyPromise;
    expect(applyOutcome).toBeInstanceOf(PulseError);
    expect((applyOutcome as PulseError).code).toBe("ERR_PERMISSION_DENIED");

    expect(seenCtxTiers).toEqual([
      { method: AE_METHODS.LIST_EFFECTS, tier: "read" },
      { method: AE_METHODS.CREATE_COMP, tier: "mutate" },
    ]);
    const createLog = runtime
      .getSnapshot()
      .actionLogs.find((e) => e.method === AE_METHODS.CREATE_COMP);
    const applyLog = runtime
      .getSnapshot()
      .actionLogs.find((e) => e.method === AE_METHODS.APPLY_EFFECT);
    expect(createLog?.tier).toBe("mutate");
    expect(createLog?.status).toBe("success");
    expect(applyLog?.tier).toBe("mutate");
    expect(applyLog?.status).toBe("blocked");
  });

  it("tracks live connectedClients, transitions connectionState listening/connected, and clears approveAllUntil on revokeClient", async () => {
    const nowMs = 1_700_000_000_000;
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new AePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      now: () => nowMs,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    expect(runtime.getSnapshot().connectionState).toBe("listening");
    expect(runtime.getSnapshot().connectedClients).toEqual([]);

    await runtime.startPairing("claude-code");
    await runtime.startPairing("codex");
    runtime.setConfirmMutations(true);

    const claudeClient = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    const codexClient = new PulseAgentClient({
      app: "after-effects",
      clientId: "codex",
      secretStore,
      port,
    });
    clients.push(claudeClient, codexClient);
    await codexClient.connect();

    await codexClient.request(AE_METHODS.LIST_EFFECTS, {}, { tier: "read" });
    await waitFor(() => runtime.getSnapshot().connectionState === "connected");
    expect(runtime.getSnapshot().connectedClients).toEqual(["codex"]);

    await claudeClient.connect();
    const approve5m = claudeClient.request(
      AE_METHODS.CREATE_COMP,
      { name: "Window" },
      { tier: "mutate" },
    );
    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    expect(runtime.getSnapshot().connectedClients).toEqual(["claude-code", "codex"]);
    runtime.resolveApproval(runtime.getSnapshot().pendingApproval!.requestId, "approve_5m");
    await approve5m;
    expect(runtime.getSnapshot().approveAllUntil).toBe(nowMs + 5 * 60 * 1000);

    await runtime.revokeClient("codex");
    expect(runtime.getSnapshot().approveAllUntil).toBeNull();
    expect(runtime.getSnapshot().connectedClients).toEqual(["claude-code"]);
    expect(runtime.getSnapshot().connectionState).toBe("connected");

    await claudeClient.disconnect();
    await waitFor(() => runtime.getSnapshot().connectedClients.length === 0);
    expect(runtime.getSnapshot().connectionState).toBe("listening");
  });

  it("serializes rescanEffects and undoLast through PulsePanelServer FIFO queue alongside in-flight AI RPC", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let activeCount = 0;
    let maxActive = 0;
    const order: string[] = [];
    let releaseAi!: () => void;
    const aiBlocked = new Promise<void>((resolve) => {
      releaseAi = resolve;
    });
    let aiEntered!: () => void;
    const aiStarted = new Promise<void>((resolve) => {
      aiEntered = resolve;
    });

    const adapter = createMockAdapter({
      onExecute: async (method) => {
        activeCount += 1;
        maxActive = Math.max(maxActive, activeCount);
        order.push(`start:${method}`);
        try {
          if (method === AE_METHODS.CREATE_COMP) {
            aiEntered();
            await aiBlocked;
            return {
              comp: {
                id: 5,
                name: "InFlight",
                width: 1920,
                height: 1080,
                frameRate: 30,
                duration: 10,
                numLayers: 0,
              },
            };
          }
          if (method === AE_METHODS.LIST_EFFECTS) {
            return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
          }
          return { undone: true };
        } finally {
          order.push(`end:${method}`);
          activeCount -= 1;
        }
      },
    });
    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 0,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    order.length = 0; // ignore initial startup rescan
    await runtime.startPairing("claude-code");

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const aiPromise = client.request(
      AE_METHODS.CREATE_COMP,
      { name: "InFlight" },
      { tier: "mutate" },
    );
    await aiStarted;

    const rescanPromise = runtime.rescanEffects();
    const undoPromise = runtime.undoLast();

    // Give microtasks a chance to expose any overlap if unserialized.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(order).toEqual(["start:ae.create_comp"]);

    releaseAi();
    await Promise.all([aiPromise, rescanPromise, undoPromise]);

    expect(maxActive).toBe(1);
    expect(order).toEqual([
      "start:ae.create_comp",
      "end:ae.create_comp",
      "start:ae.list_effects",
      "end:ae.list_effects",
      "start:ae.undo_last",
      "end:ae.undo_last",
    ]);
  });

  it("cancels lingering pendingApproval banner when client mutate request times out", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new AePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 60_000,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const timedOut = client
      .request(AE_METHODS.CREATE_COMP, { name: "TimeoutBanner" }, { tier: "mutate", timeoutMs: 60 })
      .catch((err: unknown) => err);

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    const outcome = await timedOut;
    expect(outcome).toBeInstanceOf(PulseError);
    expect((outcome as PulseError).code).toBe("ERR_TIMEOUT");

    await waitFor(() => runtime.getSnapshot().pendingApproval === null);
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
  });

  it("polls ae.get_live_context cleanly without Action Log spam, skips overlapping/locked ticks, swallows errors, and stops cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let pollCalls = 0;
    let releaseSlowPoll: (() => void) | null = null;
    let throwNext = false;
    let currentTimecode = "00:00:02:15";

    const adapter = createMockAdapter({
      onExecute: async (method) => {
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        if (method === AE_METHODS.GET_LIVE_CONTEXT) {
          pollCalls += 1;
          if (throwNext) {
            throwNext = false;
            throw new PulseError("ERR_HOST_EXECUTION", "AE modal dialog open");
          }
          if (pollCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSlowPoll = resolve;
            });
          }
          return {
            hasActiveComp: true,
            comp: {
              id: 11,
              name: "Title Intro",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 3,
            },
            projectPath: "D:\\Projects\\intro.aep",
            playheadSec: 2.5,
            timecode: currentTimecode,
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: [
              { index: 1, name: "Headline", layerType: "text" },
              { index: 2, name: "Accent Shape", layerType: "shape" },
            ],
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 1_500,
    });
    runtimes.push(runtime);
    await runtime.start();

    // Tick 1: populates liveContext without pushing to actionLogs
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(1);
    expect(runtime.getSnapshot().actionLogs).toHaveLength(0);
    expect(runtime.getSnapshot().liveContext).toMatchObject({
      app: "after-effects",
      hasActiveTarget: true,
      targetName: "Title Intro",
      timecode: "00:00:02:15",
      selectionCount: 2,
      selectionLabels: ["Headline", "Accent Shape"],
    });

    // Tick 2 starts a slow poll; ticks 3 & 4 must be skipped while in-flight
    currentTimecode = "00:00:04:00";
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pollCalls).toBe(2);

    releaseSlowPoll!();
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:04:00");

    // Transient host error swallowed cleanly without overwriting lastError
    throwNext = true;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(3);
    expect(runtime.getSnapshot().lastError).toBeNull();
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:04:00");

    // Locking pauses polling completely
    await runtime.toggleLock();
    expect(runtime.getSnapshot().connectionState).toBe("locked");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pollCalls).toBe(3);

    // Unlocking resumes polling
    await runtime.toggleLock();
    currentTimecode = "00:00:06:00";
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(4);
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:06:00");

    // stop() clears timer deterministically — zero host calls after stop()
    await runtime.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls).toBe(4);
    expect(runtime.getSnapshot().actionLogs).toHaveLength(0);
  });

  it("applies adaptive idle backoff (base -> 2x -> max), resets on material change / manual refresh / undoLast, pauses when hidden, wakes on visible, and cleans up visibility listener on stop()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    let visibilityState: "visible" | "hidden" = "visible";
    const visibilityListeners = new Set<() => void>();
    const unsubscribeSpy = vi.fn();
    const visibilitySource: VisibilitySource = {
      getVisibilityState: () => visibilityState,
      subscribe: (listener) => {
        visibilityListeners.add(listener);
        return () => {
          visibilityListeners.delete(listener);
          unsubscribeSpy();
        };
      },
    };
    const setVisibility = (next: "visible" | "hidden") => {
      visibilityState = next;
      for (const listener of visibilityListeners) {
        listener();
      }
    };

    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let pollCalls = 0;
    let currentTimecode = "00:00:01:00";

    const adapter = createMockAdapter({
      onExecute: async (method) => {
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        if (method === AE_METHODS.UNDO_LAST) {
          return { undone: true, message: "Undid last" };
        }
        if (method === AE_METHODS.GET_LIVE_CONTEXT) {
          pollCalls += 1;
          return {
            hasActiveComp: true,
            comp: {
              id: 11,
              name: "Adaptive Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 1,
            },
            projectPath: "D:\\Projects\\adaptive.aep",
            playheadSec: 1,
            timecode: currentTimecode,
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: [],
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 1_500,
      liveContextIdleMaxPollMs: 5_000,
      visibilitySource,
    });
    runtimes.push(runtime);
    await runtime.start();
    expect(visibilityListeners.size).toBe(1);

    // Poll 1 at base (1500ms): null -> active (material change) -> next poll stays at base (1500ms)
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(1);

    // Poll 2 at +1500ms: unchanged #1 -> backs off to 2*base (3000ms)
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(2);

    // Advancing 1500ms does NOT fire; advancing remaining 1500ms (total 3000ms) fires Poll 3
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(3);

    // Poll 3 was unchanged #2 -> backs off to max (5000ms)
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pollCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(pollCalls).toBe(3);

    // On Poll 4 at +5000ms, timecode changes -> resets immediately back to base (1500ms)
    currentTimecode = "00:00:02:00";
    await vi.advanceTimersByTimeAsync(1);
    expect(pollCalls).toBe(4);
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:02:00");

    // Next poll fires at base (1500ms)
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(5);

    // Poll 5 was unchanged -> backed off to 3000ms; manual refreshLiveContext() resets to base (1500ms)
    await runtime.refreshLiveContext();
    expect(pollCalls).toBe(6);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(7);

    // Poll 7 was unchanged -> backed off to 3000ms; undoLast() wakes immediately and resets to base (1500ms)
    await runtime.undoLast();
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(pollCalls).toBe(8);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(9);

    // Poll 9 was unchanged -> backed off to 3000ms; hiding panel pauses polling completely
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pollCalls).toBe(9);

    // Returning to visible triggers an immediate wake refresh AND restarts timer at base (1500ms)
    setVisibility("visible");
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(pollCalls).toBe(10);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(11);

    // stop() unsubscribes visibility listener and clears timer
    await runtime.stop();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(visibilityListeners.size).toBe(0);
    setVisibility("hidden");
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls).toBe(11);
  });

  it("resets backed-off adaptive poll interval back to base after a mutating MCP RPC completes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let pollCalls = 0;

    const adapter = createMockAdapter({
      onExecute: async (method, params) => {
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        if (method === AE_METHODS.GET_LIVE_CONTEXT) {
          pollCalls += 1;
          return {
            hasActiveComp: true,
            comp: {
              id: 11,
              name: "Main Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 1,
            },
            projectPath: "D:\\Projects\\main.aep",
            playheadSec: 2,
            timecode: "00:00:02:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: [],
          };
        }
        if (method === AE_METHODS.CREATE_COMP) {
          return {
            comp: {
              id: 22,
              name: (params as { name?: string }).name ?? "Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 0,
            },
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 1_500,
      liveContextIdleMaxPollMs: 5_000,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    // Drive backoff up to max (5000ms): poll 1 (1500) -> poll 2 (1500, unchanged #1) -> poll 3 (3000, unchanged #2)
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.advanceTimersByTimeAsync(1_500);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pollCalls).toBe(3);

    // Connect client & execute a mutating RPC while timer is waiting on 5000ms
    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(AE_METHODS.CREATE_COMP, { name: "ResetBackoffComp" }, { tier: "mutate" });

    // Allow post-mutation wake refresh to complete
    for (let i = 0; i < 15; i += 1) {
      await Promise.resolve();
    }
    expect(pollCalls).toBe(4);

    // Next scheduled poll must fire at base (1500ms), NOT 5000ms
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(5);
  });

  it("refreshes liveContext after mutating RPC and guards stale in-flight writes across stop/start", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let releaseStalePoll: (() => void) | null = null;
    let pollPhase: "stale" | "post-mutation" = "stale";

    const adapter = createMockAdapter({
      onExecute: async (method, params) => {
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        if (method === AE_METHODS.CREATE_COMP) {
          return {
            comp: {
              id: 21,
              name: (params as { name?: string }).name ?? "New Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 0,
            },
          };
        }
        if (method === AE_METHODS.GET_LIVE_CONTEXT) {
          if (pollPhase === "stale") {
            await new Promise<void>((resolve) => {
              releaseStalePoll = resolve;
            });
            return {
              hasActiveComp: true,
              comp: {
                id: 1,
                name: "Stale Comp",
                width: 1920,
                height: 1080,
                frameRate: 30,
                duration: 5,
                numLayers: 0,
              },
              playheadSec: 0,
              timecode: "00:00:00:00",
              workAreaStartSec: 0,
              workAreaDurationSec: 5,
              selectedLayers: [],
            };
          }
          return {
            hasActiveComp: true,
            comp: {
              id: 21,
              name: "New Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 1,
            },
            playheadSec: 1.5,
            timecode: "00:00:01:15",
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: [{ index: 1, name: "Title", layerType: "text" }],
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 60_000,
    });
    runtimes.push(runtime);
    await runtime.start();

    const stalePollPromise = runtime.refreshLiveContext();
    await waitFor(() => releaseStalePoll !== null);
    await runtime.stop();
    const restartPromise = runtime.start();

    // Resolving stale poll (which holds FIFO queue until done) must NOT overwrite snapshot
    releaseStalePoll!();
    await stalePollPromise;
    const { port } = await restartPromise;
    expect(runtime.getSnapshot().liveContext).toBeNull();

    pollPhase = "post-mutation";
    await runtime.startPairing("claude-code");
    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(AE_METHODS.CREATE_COMP, { name: "New Comp" }, { tier: "mutate" });

    await waitFor(() => runtime.getSnapshot().liveContext?.targetName === "New Comp");
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:01:15");
    expect(runtime.getSnapshot().liveContext?.selectionLabels).toEqual(["Title"]);
    expect(runtime.getSnapshot().actionLogs.map((e) => e.method)).toEqual([AE_METHODS.CREATE_COMP]);
  });

  it("serializes refreshLiveContext() and post-mutation refreshes strictly through PulsePanelServer FIFO queue (maxActive === 1, zero poll logs)", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();

    let activeCount = 0;
    let maxActive = 0;
    let liveContextCalls = 0;
    let releaseFirstRpc!: () => void;
    const firstRpcBlocked = new Promise<void>((resolve) => {
      releaseFirstRpc = resolve;
    });
    let firstRpcEntered!: () => void;
    const firstRpcStarted = new Promise<void>((resolve) => {
      firstRpcEntered = resolve;
    });

    const adapter = createMockAdapter({
      onExecute: async (method, params) => {
        activeCount += 1;
        maxActive = Math.max(maxActive, activeCount);
        try {
          if (method === AE_METHODS.LIST_EFFECTS) {
            return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
          }
          if (method === AE_METHODS.CREATE_COMP) {
            const name = (params as { name?: string }).name ?? "Comp";
            if (name === "FirstRpc") {
              firstRpcEntered();
              await firstRpcBlocked;
            } else {
              await new Promise((resolve) => setTimeout(resolve, 15));
            }
            return {
              comp: {
                id: 31,
                name,
                width: 1920,
                height: 1080,
                frameRate: 30,
                duration: 10,
                numLayers: 0,
              },
            };
          }
          if (method === AE_METHODS.GET_LIVE_CONTEXT) {
            liveContextCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 15));
            return {
              hasActiveComp: true,
              comp: {
                id: 31,
                name: `Live Comp #${liveContextCalls}`,
                width: 1920,
                height: 1080,
                frameRate: 30,
                duration: 10,
                numLayers: 1,
              },
              playheadSec: liveContextCalls,
              timecode: `00:00:0${liveContextCalls}:00`,
              workAreaStartSec: 0,
              workAreaDurationSec: 10,
              selectedLayers: [],
            };
          }
          throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
        } finally {
          activeCount -= 1;
        }
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 30,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // Launch an in-flight mutating RPC, trigger manual refresh + background ticks while it is active
    const rpc1 = client.request(AE_METHODS.CREATE_COMP, { name: "FirstRpc" }, { tier: "mutate" });
    try {
      await firstRpcStarted;
      const callsBeforeFirstRpc = liveContextCalls;

      const manualRefresh = runtime.refreshLiveContext();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Poll must wait in FIFO queue while FirstRpc holds the host
      expect(liveContextCalls).toBe(callsBeforeFirstRpc);

      // Queue a second back-to-back mutating RPC before releasing FirstRpc
      const rpc2 = client.request(
        AE_METHODS.CREATE_COMP,
        { name: "SecondRpc" },
        { tier: "mutate" },
      );
      releaseFirstRpc();

      await Promise.all([rpc1, manualRefresh, rpc2]);
      await waitFor(() => liveContextCalls >= callsBeforeFirstRpc + 2);
      await runtime.stop();

      expect(maxActive).toBe(1);
      expect(liveContextCalls).toBeGreaterThanOrEqual(callsBeforeFirstRpc + 2);
      expect(
        runtime
          .getSnapshot()
          .actionLogs.every((entry) => entry.method !== AE_METHODS.GET_LIVE_CONTEXT),
      ).toBe(true);
      expect(runtime.getSnapshot().actionLogs.map((entry) => entry.method)).toEqual([
        AE_METHODS.CREATE_COMP,
        AE_METHODS.CREATE_COMP,
      ]);
    } finally {
      releaseFirstRpc();
    }
  });

  it("broadcasts PULSE_EVENTS.LIVE_CONTEXT_UPDATED when liveContext changes materially and suppresses duplicate pushes", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let currentTime = 1_700_000_000_000;
    let timecode = "00:00:01:00";
    let playheadSec = 1;
    let selectedNames: string[] = ["Headline"];

    const adapter = createMockAdapter({
      onExecute: async (method) => {
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        if (method === AE_METHODS.GET_LIVE_CONTEXT) {
          return {
            hasActiveComp: true,
            comp: {
              id: 11,
              name: "Title Intro",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 2,
            },
            projectPath: "D:\\Projects\\intro.aep",
            playheadSec,
            timecode,
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: selectedNames.map((name, idx) => ({
              index: idx + 1,
              name,
              layerType: "text",
            })),
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 0,
      now: () => {
        currentTime += 1000;
        return currentTime;
      },
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const received: RpcNotification[] = [];
    const unsubscribe = client.onNotification((notif) => {
      received.push(notif);
    });

    // 1. First refresh -> transitions from null to active summary -> broadcasts once
    await runtime.refreshLiveContext();
    await waitFor(() => received.length === 1);
    expect(received[0]?.method).toBe(PULSE_EVENTS.LIVE_CONTEXT_UPDATED);
    expect(received[0]?.params).toMatchObject({
      liveContext: {
        app: "after-effects",
        hasActiveTarget: true,
        targetName: "Title Intro",
        timecode: "00:00:01:00",
        selectionCount: 1,
        selectionLabels: ["Headline"],
      },
    });

    // 2. Second refresh with identical target/timecode/selection (only updatedAt changes) -> NO duplicate broadcast
    await runtime.refreshLiveContext();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(received).toHaveLength(1);

    // 3. Playhead moves -> material change -> broadcasts 2nd notification
    timecode = "00:00:05:15";
    playheadSec = 5.5;
    await runtime.refreshLiveContext();
    await waitFor(() => received.length === 2);
    expect(received[1]?.method).toBe(PULSE_EVENTS.LIVE_CONTEXT_UPDATED);
    expect(received[1]?.params).toMatchObject({
      liveContext: {
        timecode: "00:00:05:15",
        selectionCount: 1,
      },
    });

    // 4. Selection changes -> material change -> broadcasts 3rd notification
    selectedNames = ["Headline", "Subhead"];
    await runtime.refreshLiveContext();
    await waitFor(() => received.length === 3);
    expect(received[2]?.params).toMatchObject({
      liveContext: {
        selectionCount: 2,
        selectionLabels: ["Headline", "Subhead"],
      },
    });

    unsubscribe();
  });

  it("blocks ae.batch_execute with $step reference in ae.modify_layer action when allowDestructive is false", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const executedMethods: string[] = [];
    const adapter = createMockAdapter({
      onExecute: async (method) => {
        executedMethods.push(method);
        if (method === AE_METHODS.LIST_EFFECTS) {
          return { effects: INITIAL_EFFECTS, totalCount: INITIAL_EFFECTS.length };
        }
        return { ok: true };
      },
    });

    const runtime = new AePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 0,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    expect(runtime.getSnapshot().allowDestructive).toBe(false);

    const client = new PulseAgentClient({
      app: "after-effects",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    executedMethods.length = 0;

    await expect(
      client.request(
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [
            { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "delete" } },
            {
              method: AE_METHODS.MODIFY_LAYER,
              params: { layerIndex: 1, action: "$s0.name" },
            },
          ],
        },
        { tier: "mutate" },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    await expect(
      client.request(
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [
            { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "delete" } },
            {
              method: AE_METHODS.MODIFY_LAYER,
              params: { layerIndex: 1, action: "$steps[0].layer.name" },
            },
          ],
        },
        { tier: "mutate" },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );

    expect(executedMethods).toEqual([]);
  });
});

describe("CEP 12 After Effects 3-extension build bundle (Review Focus #4)", () => {
  it("builds 1.5.0 3-extension manifest, classic Chrome 99 entrypoints (index/keepalive/approval), and panel-runtime.cjs exporting KeepAliveIpcHost", async () => {
    const vitePackageJson = requireFromTest.resolve("vite/package.json");
    const viteBin = path.join(path.dirname(vitePackageJson), "bin", "vite.js");
    execFileSync(process.execPath, [viteBin, "build"], {
      cwd: pluginRoot,
      env: { ...process.env, NODE_ENV: "production" },
      stdio: "pipe",
    });

    const cepDir = path.join(pluginRoot, "dist", "cep");
    const assetFiles = await fs.readdir(path.join(cepDir, "assets"));

    // 1. All 3 HTML entrypoints must load classic deferred scripts without type="module" or crossorigin
    for (const htmlFile of ["index.html", "keepalive.html", "approval.html"]) {
      const html = await fs.readFile(path.join(cepDir, htmlFile), "utf8");
      expect(html).toMatch(/<script\b[^>]*\bdefer\b[^>]*\bsrc="\.\/assets\/[^"]+\.js"[^>]*>/i);
      expect(html).not.toMatch(/\btype=["']module["']/i);
      expect(html).not.toMatch(/\bcrossorigin\b/i);

      const scriptMatches = [...html.matchAll(/src="\.\/assets\/([^"]+\.js)"/gi)];
      expect(scriptMatches.length).toBeGreaterThan(0);
      for (const match of scriptMatches) {
        expect(assetFiles).toContain(match[1]);
      }

      const cssMatches = [...html.matchAll(/href="\.\/assets\/([^"]+\.css)"/gi)];
      for (const match of cssMatches) {
        expect(assetFiles).toContain(match[1]);
      }
    }

    // 2. dist/cep/CSXS/manifest.xml: version 1.5.0, 3 extensions (keepalive Custom 1x1, panel Panel, approval Modeless)
    const manifest = await fs.readFile(path.join(cepDir, "CSXS", "manifest.xml"), "utf8");
    expect(manifest).toContain('ExtensionBundleId="com.pulse.ae"');
    expect(manifest).toContain('ExtensionBundleVersion="1.5.0"');
    expect(manifest).toContain('<Host Name="AEFT" Version="[24.0,99.9]" />');
    expect(manifest).toContain('<Extension Id="com.pulse.ae.keepalive" Version="1.5.0" />');
    expect(manifest).toContain('<Extension Id="com.pulse.ae.panel" Version="1.5.0" />');
    expect(manifest).toContain('<Extension Id="com.pulse.ae.approval" Version="1.5.0" />');

    const extractDispatchBlock = (extId: string): string => {
      const pattern = new RegExp(
        `<Extension\\s+Id="${extId.replace(/\./g, "\\.")}">([\\s\\S]*?)<\\/Extension>`,
      );
      const match = manifest.match(pattern);
      expect(match?.[1]).toBeDefined();
      return match![1]!;
    };

    const keepaliveBlock = extractDispatchBlock("com.pulse.ae.keepalive");
    expect(keepaliveBlock).toContain("<MainPath>./keepalive.html</MainPath>");
    expect(keepaliveBlock).toContain("<ScriptPath>./host/pulse-ae-host.jsx</ScriptPath>");
    expect(keepaliveBlock).toContain("<AutoVisible>false</AutoVisible>");
    expect(keepaliveBlock).toContain("<Event>applicationActivate</Event>");
    expect(keepaliveBlock).toContain("<Type>Custom</Type>");
    expect(keepaliveBlock).toContain("<Height>1</Height>");
    expect(keepaliveBlock).toContain("<Width>1</Width>");
    expect(keepaliveBlock).not.toContain("<Menu>");

    const panelBlock = extractDispatchBlock("com.pulse.ae.panel");
    expect(panelBlock).toContain("<MainPath>./index.html</MainPath>");
    expect(panelBlock).not.toContain("<ScriptPath>");
    expect(panelBlock).toContain("<AutoVisible>true</AutoVisible>");
    expect(panelBlock).toContain("<Type>Panel</Type>");
    expect(panelBlock).toContain("<Menu>Shanying — After Effects</Menu>");

    const approvalBlock = extractDispatchBlock("com.pulse.ae.approval");
    expect(approvalBlock).toContain("<MainPath>./approval.html</MainPath>");
    expect(approvalBlock).not.toContain("<ScriptPath>");
    expect(approvalBlock).toContain("<AutoVisible>false</AutoVisible>");
    expect(approvalBlock).toContain("<Type>Modeless</Type>");
    expect(approvalBlock).not.toContain("<Menu>");

    // 3. dist/cep/panel-runtime.cjs exports KeepAliveIpcHost alongside AE runtime & adapter
    const runtimeBundlePath = path.join(cepDir, "panel-runtime.cjs");
    const resolvedBundle = requireFromTest.resolve(runtimeBundlePath);
    delete requireFromTest.cache[resolvedBundle];
    const runtimeBundle = requireFromTest(resolvedBundle) as Record<string, unknown>;

    expect(typeof runtimeBundle.AeCepHostAdapter).toBe("function");
    expect(typeof runtimeBundle.AePanelRuntime).toBe("function");
    expect(typeof runtimeBundle.KeepAliveIpcHost).toBe("function");
    expect(typeof runtimeBundle.createAdobeCepEventBus).toBe("function");
    expect(runtimeBundle.CEP_EXTENSION_IDS).toBeDefined();
  }, 30_000);
});
