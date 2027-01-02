import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PREMIERE_METHODS,
  PULSE_EVENTS,
  PulseError,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type RpcNotification,
} from "@pulse/protocol";
import {
  DEFAULT_PORTS,
  MemorySecretStore,
  PulseAgentClient,
  readEndpointDiscovery,
  redeemPairingBundle,
} from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PremierePanelRuntime, type VisibilitySource } from "../src/panel-runtime.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const requireFromTest = createRequire(import.meta.url);

const BASE_CAPABILITIES: HostCapabilities = {
  app: "premiere",
  hostVersion: "25.1.0",
  adapterKind: "cep-es3",
  supportsAtomicUndoGroup: false,
  supportsSequenceSnapshot: true,
  canEnumerateInstalledEffects: true,
  canCaptureFrame: true,
};

function createMockTimelineResult(undoStackIndex: number | null) {
  return {
    sequence: {
      sequenceId: "seq-1",
      name: "Main Edit",
      width: 1920,
      height: 1080,
      frameRate: 30,
      timebaseTicks: "8467200000",
      durationSec: 10,
      videoTrackCount: 1,
      audioTrackCount: 1,
    },
    playheadSec: 2.5,
    playheadTicks: "635040000000",
    videoTracks: [],
    audioTracks: [],
    markers: [],
    undoStackIndex,
  };
}

function createMockAdapter(overrides?: {
  undoStackIndex?: number | null;
  onExecute?: (method: string, params: unknown, ctx: ExecutionContext) => Promise<unknown>;
}): HostAdapter {
  let undoIndex: number | null =
    overrides && "undoStackIndex" in overrides ? (overrides.undoStackIndex ?? null) : 5;

  const execute = vi.fn(
    async (method: string, params: unknown, ctx: ExecutionContext): Promise<unknown> => {
      if (overrides?.onExecute) {
        return overrides.onExecute(method, params, ctx);
      }
      if (method === PREMIERE_METHODS.HEALTH_CHECK) {
        return {
          ok: true,
          appVersion: "25.1.0",
          qeEnabled: true,
          hasActiveProject: true,
          activeSequenceName: "Main Edit",
          activeSequenceId: "seq-1",
          undoStackIndex: undoIndex,
        };
      }
      if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
        return createMockTimelineResult(undoIndex);
      }
      if (method === PREMIERE_METHODS.CREATE_SEQUENCE) {
        return {
          sequence: {
            sequenceId: "seq-2",
            name: (params as { name?: string }).name ?? "Sequence",
            width: 1920,
            height: 1080,
            frameRate: 30,
            timebaseTicks: "8467200000",
            durationSec: 0,
            videoTrackCount: 1,
            audioTrackCount: 1,
          },
          mode: "clone",
        };
      }
      if (method === PREMIERE_METHODS.EDIT_CLIPS) {
        return {
          sequenceId: "seq-1",
          action: (params as { action?: string }).action ?? "remove",
          verified: true,
          clip: null,
          warnings: [],
        };
      }
      if (method === PREMIERE_METHODS.MANAGE_MARKERS) {
        return {
          sequenceId: "seq-1",
          action: (params as { action?: string }).action ?? "list",
          markers: [],
          marker: null,
        };
      }
      if (method === PREMIERE_METHODS.LIST_INSTALLED_ASSETS) {
        return {
          assets: [
            {
              kind: "video_effect",
              name: "Lumetri Color",
              matchName: "Lumetri Color",
              category: "Video Effects",
              source: "qe",
              readOnly: false,
            },
            {
              kind: "audio_effect",
              name: "Parametric Equalizer",
              matchName: "Parametric Equalizer",
              category: "Audio Effects",
              source: "qe",
              readOnly: false,
            },
            {
              kind: "video_transition",
              name: "Cross Dissolve",
              matchName: "Cross Dissolve",
              category: "Video Transitions",
              source: "qe",
              readOnly: false,
            },
            {
              kind: "audio_transition",
              name: "Constant Power",
              matchName: "Constant Power",
              category: "Audio Transitions",
              source: "qe",
              readOnly: false,
            },
            {
              kind: "mogrt",
              name: "Lower Third VN",
              category: "Graphics Templates (.mogrt)",
              path: "C:\\Users\\Editor\\AppData\\Roaming\\Adobe\\Common\\Motion Graphics Templates\\lower-third.mogrt",
              source: "filesystem",
              readOnly: false,
            },
            {
              kind: "lut",
              name: "SLOG3_Rec709",
              category: "Lumetri LUTs",
              path: "C:\\Users\\Editor\\AppData\\Roaming\\Adobe\\Common\\LUTs\\SLOG3_Rec709.cube",
              source: "filesystem",
              readOnly: false,
            },
            {
              kind: "preset",
              name: "Zoom Pop",
              category: "Presets (.prfpset · read-only)",
              path: "C:\\Users\\Editor\\Documents\\Adobe\\Premiere Pro\\25.0\\Profile-Editor\\Effect Presets and Custom Items.prfpset",
              source: "filesystem",
              readOnly: true,
            },
          ],
          totalCount: 7,
          warnings: [],
        };
      }
      if (method === PREMIERE_METHODS.CHECKPOINT_SEQUENCE) {
        const p = params as { action: string; steps?: number; expectedUndoStackIndex?: number };
        if (p.action === "undo") {
          const prev = undoIndex ?? p.expectedUndoStackIndex ?? 0;
          const steps = p.steps ?? 1;
          undoIndex = Math.max(0, prev - steps);
          return {
            action: "undo",
            undoneSteps: steps,
            previousUndoStackIndex: prev,
            currentUndoStackIndex: undoIndex,
          };
        }
        return {
          action: "create",
          sourceSequenceId: "seq-1",
          checkpointSequenceId: "seq-cp-1",
          checkpointName: "Main Edit [CP]",
          videoTrackCount: 1,
          audioTrackCount: 1,
          clipCount: 1,
          undoStackIndex: undoIndex,
        };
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
const runtimes: PremierePanelRuntime[] = [];
const clients: PulseAgentClient[] = [];

async function makeDiscoveryPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-premiere-runtime-test-"));
  tempDirs.push(dir);
  return path.join(dir, "endpoints.json");
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.disconnect().catch(() => undefined)));
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop().catch(() => undefined)));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("PremierePanelRuntime", () => {
  it("starts loopback server, writes premiere discovery record, loads capabilities, and populates effects on rescanEffects()", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const adapter = createMockAdapter();
    const runtime = new PremierePanelRuntime({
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
    expect(after.capabilities?.canEnumerateInstalledEffects).toBe(true);
    expect(after.effects).toEqual([]);
    expect(after.isScanningEffects).toBe(false);
    expect(after.pairedClients).toEqual([]);
    expect(after.lastError).toBeNull();

    const rescanned = await runtime.rescanEffects();
    expect(rescanned).toHaveLength(7);
    expect(runtime.getSnapshot().effects).toEqual(rescanned);
    expect(runtime.getSnapshot().isScanningEffects).toBe(false);
    expect(rescanned.map((e) => e.category)).toEqual([
      "Video Effects",
      "Audio Effects",
      "Video Transitions",
      "Audio Transitions",
      "Graphics Templates (.mogrt)",
      "Lumetri LUTs",
      "Presets (.prfpset · read-only)",
    ]);
    // Every matchName must be unique so React list keys in PluginCatalogView never collide
    expect(new Set(rescanned.map((e) => e.matchName)).size).toBe(rescanned.length);

    const discovery = await readEndpointDiscovery(discoveryFilePath, "premiere");
    expect(discovery).not.toBeNull();
    expect(discovery?.app).toBe("premiere");
    expect(discovery?.host).toBe("127.0.0.1");
    expect(discovery?.port).toBe(port);

    unsubscribe();
  });

  it("pairs a client with a 5-min TTL encrypted bundle for premiere, stores secret, and revokes cleanly", async () => {
    const nowMs = 1_700_000_000_000;
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new PremierePanelRuntime({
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
    expect(redeemed.app).toBe("premiere");
    expect(redeemed.clientId).toBe("claude-code");

    const storedSecret = await secretStore.getAgentSecret("premiere", "claude-code");
    expect(storedSecret).not.toBeNull();
    expect(storedSecret?.equals(redeemed.secret)).toBe(true);

    expect(runtime.getSnapshot().activePairing).toEqual(pairing);
    expect(runtime.getSnapshot().pairedClients).toEqual(["claude-code"]);

    await runtime.revokeClient("claude-code");
    expect(await secretStore.getAgentSecret("premiere", "claude-code")).toBeNull();
    expect(runtime.getSnapshot().pairedClients).toEqual([]);
    expect(runtime.getSnapshot().activePairing).toBeNull();
  });

  it("enforces Confirm Mode for approve, reject, approve_5m, timeout, and streams ActionLogEntry", async () => {
    const nowMs = 1_700_000_000_000;
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new PremierePanelRuntime({
      adapter: createMockAdapter(),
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
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // 1. Approve flow
    const approvePromise = client.request<
      { name: string; mode: string },
      { sequence: { name: string } }
    >(PREMIERE_METHODS.CREATE_SEQUENCE, { name: "ApprovedSeq", mode: "clone" }, { tier: "mutate" });

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    const pendingApprove = runtime.getSnapshot().pendingApproval;
    expect(pendingApprove?.clientId).toBe("claude-code");
    expect(pendingApprove?.method).toBe(PREMIERE_METHODS.CREATE_SEQUENCE);
    expect(pendingApprove?.tier).toBe("mutate");

    runtime.resolveApproval(pendingApprove!.requestId, "approve");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    const approvedRes = await approvePromise;
    expect(approvedRes.sequence.name).toBe("ApprovedSeq");
    await waitFor(() =>
      runtime.getSnapshot().actionLogs.some((entry) => entry.status === "success"),
    );
    const idsAfterApprove = runtime.getSnapshot().actionLogs.map((e) => e.id);
    expect(new Set(idsAfterApprove).size).toBe(idsAfterApprove.length);

    // 2. Reject flow
    const rejectPromise = client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "RejectedSeq", mode: "clone" },
      { tier: "mutate" },
    );

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    runtime.resolveApproval(runtime.getSnapshot().pendingApproval!.requestId, "reject");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    await expect(rejectPromise).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );
    await waitFor(() =>
      runtime
        .getSnapshot()
        .actionLogs.some(
          (entry) => entry.status === "blocked" && entry.errorCode === "ERR_PERMISSION_DENIED",
        ),
    );

    // 3. Approve All (5m) flow
    const approve5mPromise = client.request<
      { name: string; mode: string },
      { sequence: { name: string } }
    >(PREMIERE_METHODS.CREATE_SEQUENCE, { name: "WindowSeq1", mode: "clone" }, { tier: "mutate" });
    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    runtime.resolveApproval(runtime.getSnapshot().pendingApproval!.requestId, "approve_5m");
    await approve5mPromise;

    expect(runtime.getSnapshot().approveAllUntil).toBe(nowMs + 5 * 60 * 1000);
    const followUp = await client.request<
      { name: string; mode: string },
      { sequence: { name: string } }
    >(PREMIERE_METHODS.CREATE_SEQUENCE, { name: "WindowSeq2", mode: "clone" }, { tier: "mutate" });
    expect(followUp.sequence.name).toBe("WindowSeq2");
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
  });

  it("gates spoofed tier: read on mutating RPCs through Confirm Mode as mutate and enforces server approvalTimeoutMs", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new PremierePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 80,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);

    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // Spoofed tier: "read" on premiere.create_sequence must still trigger Confirm Mode as "mutate"
    const spoofedTimedOut = client
      .request(
        PREMIERE_METHODS.CREATE_SEQUENCE,
        { name: "SpoofedTimeout", mode: "clone" },
        { tier: "read" },
      )
      .catch((err: unknown) => err);

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    expect(runtime.getSnapshot().pendingApproval?.method).toBe(PREMIERE_METHODS.CREATE_SEQUENCE);
    expect(runtime.getSnapshot().pendingApproval?.tier).toBe("mutate");

    const outcome = await spoofedTimedOut;
    expect(outcome).toBeInstanceOf(PulseError);
    expect((outcome as PulseError).code).toBe("ERR_APPROVAL_TIMEOUT");

    await waitFor(() => runtime.getSnapshot().pendingApproval === null);
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
    expect(
      runtime
        .getSnapshot()
        .actionLogs.some(
          (entry) => entry.status === "blocked" && entry.errorCode === "ERR_APPROVAL_TIMEOUT",
        ),
    ).toBe(true);
  });

  it("executes premiere.manage_markers action=list immediately without approval under Confirm Mode and logs tier=read", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const adapter = createMockAdapter();
    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      approvalTimeoutMs: 5_000,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    runtime.setConfirmMutations(true);

    const seenPendingApprovals: Array<unknown> = [];
    const unsubscribe = runtime.subscribe(() => {
      if (runtime.getSnapshot().pendingApproval !== null) {
        seenPendingApprovals.push(runtime.getSnapshot().pendingApproval);
      }
    });

    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const res = await client.request<
      { action: "list" },
      { sequenceId: string; action: string; markers: unknown[] }
    >(PREMIERE_METHODS.MANAGE_MARKERS, { action: "list" }, { tier: "read" });

    unsubscribe();
    expect(res).toEqual({ sequenceId: "seq-1", action: "list", markers: [], marker: null });
    expect(seenPendingApprovals).toHaveLength(0);
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
    expect(adapter.execute).toHaveBeenCalledWith(
      PREMIERE_METHODS.MANAGE_MARKERS,
      { action: "list" },
      expect.objectContaining({ clientId: "claude-code", tier: "read" }),
    );

    const logEntry = runtime
      .getSnapshot()
      .actionLogs.find((entry) => entry.method === PREMIERE_METHODS.MANAGE_MARKERS);
    expect(logEntry).toBeDefined();
    expect(logEntry?.tier).toBe("read");
    expect(logEntry?.status).toBe("success");
  });

  it("blocks parameterized destructive Premiere RPCs with spoofed read/mutate tiers at PulsePanelServer when allowDestructive is false", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const adapter = createMockAdapter();
    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");
    expect(runtime.getSnapshot().allowDestructive).toBe(false);

    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const cases: Array<{
      method: string;
      params: Record<string, unknown>;
      spoofedTier: "read" | "mutate";
    }> = [
      {
        method: PREMIERE_METHODS.EDIT_CLIPS,
        params: {
          action: "remove",
          target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
        },
        spoofedTier: "read",
      },
      {
        method: PREMIERE_METHODS.MANAGE_TRACKS,
        params: {
          action: "delete",
          mediaType: "video",
          trackIndex: 1,
        },
        spoofedTier: "mutate",
      },
      {
        method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
        params: {
          action: "undo",
          steps: 1,
          expectedUndoStackIndex: 5,
        },
        spoofedTier: "read",
      },
    ];

    for (const testCase of cases) {
      await expect(
        client.request(testCase.method, testCase.params, { tier: testCase.spoofedTier }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
      );
    }

    // Blocked at PulsePanelServer before ever reaching adapter.execute.
    expect(adapter.execute).not.toHaveBeenCalled();

    const blockedLogs = runtime.getSnapshot().actionLogs;
    expect(blockedLogs).toHaveLength(cases.length);
    for (let i = 0; i < cases.length; i += 1) {
      expect(blockedLogs[i]?.method).toBe(cases[i]?.method);
      expect(blockedLogs[i]?.tier).toBe("destructive");
      expect(blockedLogs[i]?.status).toBe("blocked");
      expect(blockedLogs[i]?.errorCode).toBe("ERR_PERMISSION_DENIED");
    }
  });

  it("clears lingering pendingApproval banner when client mutate request times out and on stop()", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new PremierePanelRuntime({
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

    const client1 = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client1);
    await client1.connect();

    const timedOut = client1
      .request(
        PREMIERE_METHODS.CREATE_SEQUENCE,
        { name: "TimeoutBanner", mode: "clone" },
        { tier: "mutate", timeoutMs: 60 },
      )
      .catch((err: unknown) => err);

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    const outcome = await timedOut;
    expect(outcome).toBeInstanceOf(PulseError);
    expect((outcome as PulseError).code).toBe("ERR_TIMEOUT");

    await waitFor(() => runtime.getSnapshot().pendingApproval === null);
    expect(runtime.getSnapshot().pendingApproval).toBeNull();

    // Also verify stop() settles pending approvals cleanly without hanging
    const client2 = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client2);
    await client2.connect();

    const duringStop = client2
      .request(
        PREMIERE_METHODS.CREATE_SEQUENCE,
        { name: "DuringStop", mode: "clone" },
        { tier: "mutate" },
      )
      .catch((err: unknown) => err);

    await waitFor(() => runtime.getSnapshot().pendingApproval !== null);
    await runtime.stop();
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
    expect(await duringStop).toBeInstanceOf(PulseError);
  });

  it("toggles lock/unlock, tracks connectedClients, enforces maxActionLogs, and stops cleanly", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const runtime = new PremierePanelRuntime({
      adapter: createMockAdapter(),
      secretStore,
      port: 0,
      discoveryFilePath,
      maxActionLogs: 2,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" });
    await waitFor(() => runtime.getSnapshot().connectionState === "connected");
    expect(runtime.getSnapshot().connectedClients).toEqual(["claude-code"]);

    await client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "A", mode: "clone" },
      { tier: "mutate" },
    );
    await client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "B", mode: "clone" },
      { tier: "mutate" },
    );
    expect(runtime.getSnapshot().actionLogs).toHaveLength(2);

    await client.disconnect();
    await waitFor(() => runtime.getSnapshot().connectedClients.length === 0);
    expect(runtime.getSnapshot().connectionState).toBe("listening");

    runtime.setAllowDestructive(true);
    expect(runtime.getSnapshot().allowDestructive).toBe(true);
    runtime.setAllowDestructive(false);
    expect(runtime.getSnapshot().allowDestructive).toBe(false);

    await runtime.toggleLock();
    expect(runtime.getSnapshot().connectionState).toBe("locked");
    expect(runtime.getSnapshot().port).toBeNull();

    await runtime.toggleLock();
    expect(runtime.getSnapshot().connectionState).toBe("listening");
    expect(runtime.getSnapshot().port).toBeGreaterThan(0);
  });

  it("dispatches undoLast() via guarded premiere.checkpoint_sequence with fresh expectedUndoStackIndex", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const adapter = createMockAdapter({ undoStackIndex: 7 });
    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
    });
    runtimes.push(runtime);
    await runtime.start();

    await runtime.undoLast();

    expect(adapter.execute).toHaveBeenNthCalledWith(
      1,
      PREMIERE_METHODS.GET_TIMELINE_STATE,
      {},
      expect.objectContaining({ clientId: "panel-ui", tier: "read" }),
    );
    expect(adapter.execute).toHaveBeenNthCalledWith(
      2,
      PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      {
        action: "undo",
        steps: 1,
        expectedUndoStackIndex: 7,
      },
      expect.objectContaining({ clientId: "panel-ui", tier: "destructive" }),
    );
    expect(runtime.getSnapshot().lastKnownUndoStackIndex).toBe(6);
  });

  it("falls back to tracked lastKnownUndoStackIndex when timeline query fails, and throws clearly if unavailable", async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();

    // Case 1: health_check RPC seeds lastKnownUndoStackIndex, then get_timeline_state fails
    let failTimeline = false;
    const adapter = createMockAdapter({
      onExecute: async (method, params) => {
        if (method === PREMIERE_METHODS.HEALTH_CHECK) {
          return {
            ok: true,
            appVersion: "25.1.0",
            qeEnabled: true,
            hasActiveProject: true,
            activeSequenceName: "Main Edit",
            activeSequenceId: "seq-1",
            undoStackIndex: 9,
          };
        }
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          if (failTimeline) {
            throw new PulseError("ERR_HOST_EXECUTION", "Timeline temporarily busy");
          }
          return createMockTimelineResult(null);
        }
        if (method === PREMIERE_METHODS.CHECKPOINT_SEQUENCE) {
          const p = params as { expectedUndoStackIndex: number };
          return {
            action: "undo",
            undoneSteps: 1,
            previousUndoStackIndex: p.expectedUndoStackIndex,
            currentUndoStackIndex: p.expectedUndoStackIndex - 1,
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    // Before any undoStackIndex is known, undoLast() must throw a clear error
    await expect(runtime.undoLast()).rejects.toThrow(/undoStackIndex/i);

    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" });
    expect(runtime.getSnapshot().lastKnownUndoStackIndex).toBe(9);

    failTimeline = true;
    await runtime.undoLast();
    expect(adapter.execute).toHaveBeenCalledWith(
      PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      {
        action: "undo",
        steps: 1,
        expectedUndoStackIndex: 9,
      },
      expect.objectContaining({ clientId: "panel-ui", tier: "destructive" }),
    );
    expect(runtime.getSnapshot().lastKnownUndoStackIndex).toBe(8);
  });

  it("serializes undoLast() through PulsePanelServer FIFO queue alongside in-flight AI RPC", async () => {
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
          if (method === PREMIERE_METHODS.CREATE_SEQUENCE) {
            aiEntered();
            await aiBlocked;
            return {
              sequence: {
                sequenceId: "seq-in-flight",
                name: "InFlight",
                width: 1920,
                height: 1080,
                frameRate: 30,
                timebaseTicks: "8467200000",
                durationSec: 0,
                videoTrackCount: 1,
                audioTrackCount: 1,
              },
              mode: "clone",
            };
          }
          if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
            return createMockTimelineResult(4);
          }
          return {
            action: "undo",
            undoneSteps: 1,
            previousUndoStackIndex: 4,
            currentUndoStackIndex: 3,
          };
        } finally {
          order.push(`end:${method}`);
          activeCount -= 1;
        }
      },
    });

    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 0,
    });
    runtimes.push(runtime);
    const { port } = await runtime.start();
    await runtime.startPairing("claude-code");

    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    const aiPromise = client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "InFlight", mode: "clone" },
      { tier: "mutate" },
    );
    await aiStarted;

    const undoPromise = runtime.undoLast();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(order).toEqual(["start:premiere.create_sequence"]);

    releaseAi();
    await Promise.all([aiPromise, undoPromise]);

    expect(maxActive).toBe(1);
    expect(order).toEqual([
      "start:premiere.create_sequence",
      "end:premiere.create_sequence",
      "start:premiere.get_timeline_state",
      "end:premiere.get_timeline_state",
      "start:premiere.checkpoint_sequence",
      "end:premiere.checkpoint_sequence",
    ]);
  });

  it("polls premiere.get_live_context cleanly without Action Log spam, skips overlapping/locked ticks, swallows errors, and stops cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let pollCalls = 0;
    let releaseSlowPoll: (() => void) | null = null;
    let throwNext = false;
    let currentTimecode = "00:00:05:10";

    const adapter = createMockAdapter({
      onExecute: async (method) => {
        if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
          pollCalls += 1;
          if (throwNext) {
            throwNext = false;
            throw new PulseError("ERR_HOST_EXECUTION", "Premiere busy during modal dialog");
          }
          if (pollCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSlowPoll = resolve;
            });
          }
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Podcast Episode 4",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 60,
              videoTrackCount: 2,
              audioTrackCount: 2,
            },
            playheadSec: 5.333,
            playheadTicks: "1354666666667",
            timecode: currentTimecode,
            selectedVideoClips: [
              {
                mediaType: "video",
                trackIndex: 0,
                clipIndex: 0,
                name: "A-Cam.mp4",
                startSec: 0,
                endSec: 10,
                startTicks: "0",
                endTicks: "2540160000000",
                disabled: false,
                effects: [],
              },
            ],
            selectedAudioClips: [
              {
                mediaType: "audio",
                trackIndex: 0,
                clipIndex: 0,
                name: "Mic.wav",
                startSec: 0,
                endSec: 10,
                startTicks: "0",
                endTicks: "2540160000000",
                disabled: false,
                effects: [],
              },
            ],
            undoStackIndex: 12,
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 1_500,
    });
    runtimes.push(runtime);
    await runtime.start();

    // Tick 1: populates snapshot.liveContext with zero Action Log entries
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(1);
    expect(runtime.getSnapshot().actionLogs).toHaveLength(0);
    expect(runtime.getSnapshot().liveContext).toMatchObject({
      app: "premiere",
      hasActiveTarget: true,
      targetName: "Podcast Episode 4",
      timecode: "00:00:05:10",
      selectionCount: 2,
      selectionLabels: ["A-Cam.mp4", "Mic.wav"],
    });
    expect(runtime.getSnapshot().lastKnownUndoStackIndex).toBe(12);

    // Tick 2 starts a slow poll; ticks 3 & 4 must be skipped while in-flight
    currentTimecode = "00:00:08:00";
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pollCalls).toBe(2);

    releaseSlowPoll!();
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:08:00");

    // Transient background error must be swallowed without overwriting lastError
    throwNext = true;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(3);
    expect(runtime.getSnapshot().lastError).toBeNull();
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:08:00");

    // Locking pauses polling completely
    await runtime.toggleLock();
    expect(runtime.getSnapshot().connectionState).toBe("locked");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pollCalls).toBe(3);

    // Unlocking resumes polling
    await runtime.toggleLock();
    currentTimecode = "00:00:12:00";
    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(4);
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:12:00");

    // stop() clears timer deterministically — zero host calls after stop()
    await runtime.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls).toBe(4);
    expect(runtime.getSnapshot().actionLogs).toHaveLength(0);
  });

  it("applies adaptive idle backoff (base -> 2x -> max), resets on material change / manual refresh / mutation, pauses when hidden, and cleans up visibility listener on stop()", async () => {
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
        if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
          pollCalls += 1;
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Adaptive Seq",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 60,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec: 1,
            playheadTicks: "254016000000",
            timecode: currentTimecode,
            selectedVideoClips: [],
            selectedAudioClips: [],
            undoStackIndex: 5,
          };
        }
        if (method === PREMIERE_METHODS.CREATE_SEQUENCE) {
          return {
            sequence: {
              sequenceId: "seq-2",
              name: "Mutated Seq",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 10,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            mode: "clone",
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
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

    // Poll 7 was unchanged -> backed off to 3000ms; hiding panel pauses polling completely
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pollCalls).toBe(7);

    // Returning to visible triggers an immediate refresh AND restarts timer at base (1500ms)
    setVisibility("visible");
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    expect(pollCalls).toBe(8);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(pollCalls).toBe(9);

    // stop() unsubscribes visibility listener and clears timer
    await runtime.stop();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(visibilityListeners.size).toBe(0);
    setVisibility("hidden");
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pollCalls).toBe(9);
  });

  it("resets backed-off adaptive poll interval back to base after a mutating MCP RPC completes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    let pollCalls = 0;

    const adapter = createMockAdapter({
      onExecute: async (method, params) => {
        if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
          pollCalls += 1;
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 20,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec: 2,
            playheadTicks: "508032000000",
            timecode: "00:00:02:00",
            selectedVideoClips: [],
            selectedAudioClips: [],
            undoStackIndex: 5,
          };
        }
        if (method === PREMIERE_METHODS.CREATE_SEQUENCE) {
          return {
            sequence: {
              sequenceId: "seq-2",
              name: (params as { name?: string }).name ?? "Seq",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 10,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            mode: "clone",
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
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
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "ResetBackoffSeq", mode: "clone" },
      { tier: "mutate" },
    );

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
        if (method === PREMIERE_METHODS.CREATE_SEQUENCE) {
          return {
            sequence: {
              sequenceId: "seq-mut",
              name: (params as { name?: string }).name ?? "Edited Seq",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 15,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            mode: "clone",
          };
        }
        if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
          if (pollPhase === "stale") {
            await new Promise<void>((resolve) => {
              releaseStalePoll = resolve;
            });
            return {
              hasActiveSequence: true,
              sequence: {
                sequenceId: "seq-stale",
                name: "Stale Sequence",
                width: 1920,
                height: 1080,
                frameRate: 30,
                timebaseTicks: "8467200000",
                durationSec: 5,
                videoTrackCount: 1,
                audioTrackCount: 1,
              },
              playheadSec: 1,
              playheadTicks: "254016000000",
              timecode: "00:00:01:00",
              selectedVideoClips: [],
              selectedAudioClips: [],
            };
          }
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-mut",
              name: "Edited Seq",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 15,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec: 3,
            playheadTicks: "762048000000",
            timecode: "00:00:03:00",
            selectedVideoClips: [],
            selectedAudioClips: [],
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 60_000,
    });
    runtimes.push(runtime);
    await runtime.start();

    // Start manual poll, then stop() + start() before stale poll resolves
    const stalePollPromise = runtime.refreshLiveContext();
    await waitFor(() => releaseStalePoll !== null);
    await runtime.stop();
    const { port } = await runtime.start();

    // Resolving stale poll must NOT overwrite snapshot from new lifecycleEpoch
    releaseStalePoll!();
    await stalePollPromise;
    expect(runtime.getSnapshot().liveContext).toBeNull();

    // Mutating RPC must trigger immediate non-blocking refresh
    pollPhase = "post-mutation";
    await runtime.startPairing("claude-code");
    const client = new PulseAgentClient({
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    await client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "Edited Seq", mode: "clone" },
      { tier: "mutate" },
    );

    await waitFor(() => runtime.getSnapshot().liveContext?.targetName === "Edited Seq");
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:03:00");
    // Only CREATE_SEQUENCE should be in actionLogs — never GET_LIVE_CONTEXT
    expect(runtime.getSnapshot().actionLogs.map((e) => e.method)).toEqual([
      PREMIERE_METHODS.CREATE_SEQUENCE,
    ]);
  });

  it('createCheckpoint("panel") invokes silent _Pulse_Backups checkpoint and refreshes liveContext', async () => {
    const discoveryFilePath = await makeDiscoveryPath();
    const secretStore = new MemorySecretStore();
    const calls: Array<{ method: string; params: unknown; tier: string }> = [];

    const adapter = createMockAdapter({
      onExecute: async (method, params, ctx) => {
        calls.push({ method, params, tier: ctx.tier });
        if (method === PREMIERE_METHODS.CHECKPOINT_SEQUENCE) {
          return {
            action: "create",
            sourceSequenceId: "seq-1",
            checkpointSequenceId: "seq-cp-9",
            checkpointName: "Main Edit [panel]",
            videoTrackCount: 2,
            audioTrackCount: 2,
            clipCount: 4,
            undoStackIndex: 14,
            backupBinPath: "_Pulse_Backups",
          };
        }
        if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 20,
              videoTrackCount: 2,
              audioTrackCount: 2,
            },
            playheadSec: 4,
            playheadTicks: "1016064000000",
            timecode: "00:00:04:00",
            selectedVideoClips: [],
            selectedAudioClips: [],
            undoStackIndex: 14,
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
      adapter,
      secretStore,
      port: 0,
      discoveryFilePath,
      liveContextPollMs: 0,
    });
    runtimes.push(runtime);
    await runtime.start();

    await runtime.createCheckpoint("panel");

    expect(calls[0]).toEqual({
      method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      params: {
        action: "create",
        label: "panel",
        backupBinName: "_Pulse_Backups",
      },
      tier: "mutate",
    });
    expect(calls[1]?.method).toBe(PREMIERE_METHODS.GET_LIVE_CONTEXT);
    expect(calls[1]?.tier).toBe("read");
    expect(runtime.getSnapshot().liveContext?.targetName).toBe("Main Edit");
    expect(runtime.getSnapshot().liveContext?.timecode).toBe("00:00:04:00");
    expect(runtime.getSnapshot().lastKnownUndoStackIndex).toBe(14);
    expect(runtime.getSnapshot().actionLogs).toHaveLength(0);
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
          if (method === PREMIERE_METHODS.CREATE_SEQUENCE) {
            const name = (params as { name?: string }).name ?? "Seq";
            if (name === "FirstRpc") {
              firstRpcEntered();
              await firstRpcBlocked;
            } else {
              await new Promise((resolve) => setTimeout(resolve, 15));
            }
            return {
              sequence: {
                sequenceId: `seq-${name}`,
                name,
                width: 1920,
                height: 1080,
                frameRate: 30,
                timebaseTicks: "8467200000",
                durationSec: 10,
                videoTrackCount: 1,
                audioTrackCount: 1,
              },
              mode: "clone",
            };
          }
          if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
            liveContextCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 15));
            return {
              hasActiveSequence: true,
              sequence: {
                sequenceId: "seq-live",
                name: `Live #${liveContextCalls}`,
                width: 1920,
                height: 1080,
                frameRate: 30,
                timebaseTicks: "8467200000",
                durationSec: 10,
                videoTrackCount: 1,
                audioTrackCount: 1,
              },
              playheadSec: liveContextCalls,
              playheadTicks: String(liveContextCalls * 254016000000),
              timecode: `00:00:0${liveContextCalls}:00`,
              selectedVideoClips: [],
              selectedAudioClips: [],
            };
          }
          throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
        } finally {
          activeCount -= 1;
        }
      },
    });

    const runtime = new PremierePanelRuntime({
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
      app: "premiere",
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // Launch an in-flight mutating RPC, trigger manual refresh + background ticks while it is active
    const rpc1 = client.request(
      PREMIERE_METHODS.CREATE_SEQUENCE,
      { name: "FirstRpc", mode: "clone" },
      { tier: "mutate" },
    );
    try {
      await firstRpcStarted;
      const callsBeforeFirstRpc = liveContextCalls;

      const manualRefresh = runtime.refreshLiveContext();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Poll must wait in FIFO queue while FirstRpc holds the host
      expect(liveContextCalls).toBe(callsBeforeFirstRpc);

      // Queue a second back-to-back mutating RPC before releasing FirstRpc
      const rpc2 = client.request(
        PREMIERE_METHODS.CREATE_SEQUENCE,
        { name: "SecondRpc", mode: "clone" },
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
          .actionLogs.every((entry) => entry.method !== PREMIERE_METHODS.GET_LIVE_CONTEXT),
      ).toBe(true);
      expect(runtime.getSnapshot().actionLogs.map((entry) => entry.method)).toEqual([
        PREMIERE_METHODS.CREATE_SEQUENCE,
        PREMIERE_METHODS.CREATE_SEQUENCE,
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
    let selectedNames: string[] = ["ClipA.mp4"];

    const adapter = createMockAdapter({
      onExecute: async (method) => {
        if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 20,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec,
            playheadTicks: String(playheadSec * 254016000000),
            timecode,
            selectedVideoClips: selectedNames.map((name, idx) => ({
              mediaType: "video" as const,
              trackIndex: 0,
              clipIndex: idx,
              name,
              startSec: 0,
              endSec: 4,
              startTicks: "0",
              endTicks: "1016064000000",
              disabled: false,
              effects: [],
            })),
            selectedAudioClips: [],
            undoStackIndex: 5,
          };
        }
        throw new PulseError("ERR_INVALID_PARAMS", `Unhandled method: ${method}`);
      },
    });

    const runtime = new PremierePanelRuntime({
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
      app: "premiere",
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
        app: "premiere",
        hasActiveTarget: true,
        targetName: "Main Edit",
        timecode: "00:00:01:00",
        selectionCount: 1,
        selectionLabels: ["ClipA.mp4"],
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
    selectedNames = ["ClipA.mp4", "ClipB.mp4"];
    await runtime.refreshLiveContext();
    await waitFor(() => received.length === 3);
    expect(received[2]?.params).toMatchObject({
      liveContext: {
        selectionCount: 2,
        selectionLabels: ["ClipA.mp4", "ClipB.mp4"],
      },
    });

    unsubscribe();
  });
});

describe("CEP 12 Premiere Pro 3-extension build bundle (Review Focus #4)", () => {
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

    // 1. All 3 HTML entrypoints: classic deferred scripts without type="module" or crossorigin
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

    // 2. dist/cep/CSXS/manifest.xml: PPRO [24.0,99.9], 1.5.0, 3 extensions
    const manifest = await fs.readFile(path.join(cepDir, "CSXS", "manifest.xml"), "utf8");
    expect(manifest).toContain('ExtensionBundleId="com.pulse.premiere"');
    expect(manifest).toContain('ExtensionBundleVersion="1.5.0"');
    expect(manifest).toContain('<Host Name="PPRO" Version="[24.0,99.9]" />');
    expect(manifest).toContain("<Parameter>--enable-nodejs</Parameter>");
    expect(manifest).toContain("<Parameter>--mixed-context</Parameter>");
    expect(manifest).toContain('<Extension Id="com.pulse.premiere.keepalive" Version="1.5.0" />');
    expect(manifest).toContain('<Extension Id="com.pulse.premiere.panel" Version="1.5.0" />');
    expect(manifest).toContain('<Extension Id="com.pulse.premiere.approval" Version="1.5.0" />');

    const extractDispatchBlock = (extId: string): string => {
      const pattern = new RegExp(
        `<Extension\\s+Id="${extId.replace(/\./g, "\\.")}">([\\s\\S]*?)<\\/Extension>`,
      );
      const match = manifest.match(pattern);
      expect(match?.[1]).toBeDefined();
      return match![1]!;
    };

    const keepaliveBlock = extractDispatchBlock("com.pulse.premiere.keepalive");
    expect(keepaliveBlock).toContain("<MainPath>./keepalive.html</MainPath>");
    expect(keepaliveBlock).toContain("<ScriptPath>./host/pulse-premiere-host.jsx</ScriptPath>");
    expect(keepaliveBlock).toContain("<AutoVisible>false</AutoVisible>");
    expect(keepaliveBlock).toContain("<Event>applicationActivate</Event>");
    expect(keepaliveBlock).toContain("<Type>Custom</Type>");
    expect(keepaliveBlock).toContain("<Height>1</Height>");
    expect(keepaliveBlock).toContain("<Width>1</Width>");
    expect(keepaliveBlock).not.toContain("<Menu>");

    const panelBlock = extractDispatchBlock("com.pulse.premiere.panel");
    expect(panelBlock).toContain("<MainPath>./index.html</MainPath>");
    expect(panelBlock).not.toContain("<ScriptPath>");
    expect(panelBlock).toContain("<AutoVisible>true</AutoVisible>");
    expect(panelBlock).toContain("<Type>Panel</Type>");
    expect(panelBlock).toContain("<Menu>Shanying — Premiere Pro</Menu>");

    const approvalBlock = extractDispatchBlock("com.pulse.premiere.approval");
    expect(approvalBlock).toContain("<MainPath>./approval.html</MainPath>");
    expect(approvalBlock).not.toContain("<ScriptPath>");
    expect(approvalBlock).toContain("<AutoVisible>false</AutoVisible>");
    expect(approvalBlock).toContain("<Type>Modeless</Type>");
    expect(approvalBlock).not.toContain("<Menu>");

    // 3. dist/cep/panel-runtime.cjs: exports PremiereCepHostAdapter, PremierePanelRuntime, KeepAliveIpcHost, DEFAULT_PORTS, WindowsDpapiSecretStore
    const runtimeBundlePath = path.join(cepDir, "panel-runtime.cjs");
    const resolvedBundle = requireFromTest.resolve(runtimeBundlePath);
    delete requireFromTest.cache[resolvedBundle];
    const runtimeBundle = requireFromTest(resolvedBundle) as Record<string, unknown>;

    expect(typeof runtimeBundle.PremiereCepHostAdapter).toBe("function");
    expect(typeof runtimeBundle.PremierePanelRuntime).toBe("function");
    expect(typeof runtimeBundle.KeepAliveIpcHost).toBe("function");
    expect(typeof runtimeBundle.createAdobeCepEventBus).toBe("function");
    expect(runtimeBundle.CEP_EXTENSION_IDS).toBeDefined();
    expect(typeof runtimeBundle.WindowsDpapiSecretStore).toBe("function");
    expect(runtimeBundle.DEFAULT_PORTS).toEqual(DEFAULT_PORTS);
    expect((runtimeBundle.DEFAULT_PORTS as { premiere: number }).premiere).toBe(19421);

    // Confirm bundled adapter instantiates cleanly with an explicit hostJsxPath
    const AdapterCtor = runtimeBundle.PremiereCepHostAdapter as new (opts: {
      evalScript: (script: string) => Promise<string>;
      hostJsxPath: string;
    }) => { resolveMethodTier: (method: string, params?: unknown) => string };
    const bundledAdapter = new AdapterCtor({
      evalScript: async () => '{"ok":true,"data":{}}',
      hostJsxPath: path.join(cepDir, "host", "pulse-premiere-host.jsx"),
    });
    expect(bundledAdapter.resolveMethodTier(PREMIERE_METHODS.HEALTH_CHECK)).toBe("read");
    expect(
      bundledAdapter.resolveMethodTier(PREMIERE_METHODS.CHECKPOINT_SEQUENCE, { action: "undo" }),
    ).toBe("destructive");
  }, 30_000);
});
