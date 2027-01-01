import type {
  AeEffectInfo,
  ApprovalDecision,
  ApprovalRequest,
  LiveContextSummary,
  PulseAppId,
} from "@pulse/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CEP_EXTENSION_IDS,
  CepIpcPanelController,
  KeepAliveIpcHost,
  createAdobeCepEventBus,
  getCepIpcEventTypes,
  type CepEventBus,
  type CepIpcEventLike,
  type KeepAliveBaseSnapshot,
  type KeepAliveRuntimeLike,
} from "../src/cep-ipc.js";

function createInitialSnapshot(
  overrides: Partial<KeepAliveBaseSnapshot> = {},
): KeepAliveBaseSnapshot {
  return {
    connectionState: "listening",
    port: 19422,
    connectedClients: [],
    pairedClients: ["claude-code"],
    capabilities: null,
    actionLogs: [],
    effects: [],
    isScanningEffects: false,
    liveContext: null,
    isRefreshingContext: false,
    pendingApproval: null,
    confirmMutations: false,
    allowDestructive: false,
    approveAllUntil: null,
    activePairing: null,
    lastError: null,
    ...overrides,
  };
}

function createApprovalRequest(requestId: string, method = "ae.create_comp"): ApprovalRequest {
  return {
    requestId,
    clientId: "claude-code",
    method,
    tier: "mutate",
    summary: `Execute ${method}`,
    paramsPreview: '{"name":"Intro"}',
    requestedAt: 1_700_000_000_000,
  };
}

interface MockCepBus extends CepEventBus {
  requestOpenExtension: ReturnType<typeof vi.fn<(extensionId: string, params?: string) => void>>;
  closeExtension: ReturnType<typeof vi.fn<() => void>>;
  dispatchedEvents: CepIpcEventLike[];
  listenerCount(type: string): number;
}

function createMockCepBus(): MockCepBus {
  const listenersByType = new Map<string, Set<(event: CepIpcEventLike) => void>>();
  const dispatchedEvents: CepIpcEventLike[] = [];
  const requestOpenExtension = vi.fn<(extensionId: string, params?: string) => void>();
  const closeExtension = vi.fn<() => void>();

  return {
    dispatchedEvents,
    requestOpenExtension,
    closeExtension,
    addEventListener(type, listener) {
      let set = listenersByType.get(type);
      if (!set) {
        set = new Set();
        listenersByType.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listenersByType.get(type)?.delete(listener);
    },
    dispatchEvent(event) {
      dispatchedEvents.push(event);
      const set = listenersByType.get(event.type);
      if (!set) {
        return;
      }
      for (const listener of [...set]) {
        listener(event);
      }
    },
    listenerCount(type) {
      return listenersByType.get(type)?.size ?? 0;
    },
  };
}

interface MockRuntimeHandle {
  runtime: KeepAliveRuntimeLike<KeepAliveBaseSnapshot>;
  setSnapshot(patch: Partial<KeepAliveBaseSnapshot>): void;
  emitCurrentSnapshot(): void;
  mocks: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    startPairing: ReturnType<typeof vi.fn>;
    revokeClient: ReturnType<typeof vi.fn>;
    rescanEffects: ReturnType<typeof vi.fn>;
    refreshLiveContext: ReturnType<typeof vi.fn>;
    createCheckpoint: ReturnType<typeof vi.fn>;
    resolveApproval: ReturnType<typeof vi.fn>;
    setConfirmMutations: ReturnType<typeof vi.fn>;
    setAllowDestructive: ReturnType<typeof vi.fn>;
    toggleLock: ReturnType<typeof vi.fn>;
    undoLast: ReturnType<typeof vi.fn>;
  };
}

function createMockRuntime(
  initial: Partial<KeepAliveBaseSnapshot> = {},
  options?: { includeCheckpoint?: boolean },
): MockRuntimeHandle {
  let snapshot = createInitialSnapshot(initial);
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const setSnapshot = (patch: Partial<KeepAliveBaseSnapshot>): void => {
    snapshot = { ...snapshot, ...patch };
    notify();
  };

  const mocks = {
    start: vi.fn(async () => ({ port: snapshot.port ?? 19422 })),
    stop: vi.fn(async () => undefined),
    startPairing: vi.fn(async (clientId: string) => {
      const pairing = {
        clientId,
        pin: "123456",
        pairingKey: "pulse-pair-v1.mock",
        expiresAt: 1_700_000_300_000,
      };
      setSnapshot({ activePairing: pairing });
      return pairing;
    }),
    revokeClient: vi.fn(async (clientId: string) => {
      setSnapshot({
        pairedClients: snapshot.pairedClients.filter((id) => id !== clientId),
      });
    }),
    rescanEffects: vi.fn(async (): Promise<AeEffectInfo[]> => {
      const effects: AeEffectInfo[] = [
        {
          displayName: "Gaussian Blur",
          matchName: "ADBE Gaussian Blur 2",
          category: "Blur",
          version: "2.0",
          isThirdParty: false,
        },
      ];
      setSnapshot({ effects });
      return effects;
    }),
    refreshLiveContext: vi.fn(async (): Promise<LiveContextSummary | null> => {
      const liveContext: LiveContextSummary = {
        app: "after-effects",
        hasActiveTarget: true,
        targetName: "Main Comp",
        timecode: "00:00:01:00",
        playheadSec: 1,
        selectionCount: 1,
        selectionLabels: ["Title"],
        updatedAt: 1_700_000_000_000,
      };
      setSnapshot({ liveContext });
      return liveContext;
    }),
    createCheckpoint: vi.fn(async (_label?: string) => undefined),
    resolveApproval: vi.fn((requestId: string, _decision: ApprovalDecision) => {
      if (snapshot.pendingApproval?.requestId === requestId) {
        setSnapshot({ pendingApproval: null });
      }
    }),
    setConfirmMutations: vi.fn((enabled: boolean) => {
      setSnapshot({ confirmMutations: enabled });
    }),
    setAllowDestructive: vi.fn((enabled: boolean) => {
      setSnapshot({ allowDestructive: enabled });
    }),
    toggleLock: vi.fn(async () => {
      setSnapshot({
        connectionState: snapshot.connectionState === "locked" ? "listening" : "locked",
      });
    }),
    undoLast: vi.fn(async () => undefined),
  };

  const runtime: KeepAliveRuntimeLike<KeepAliveBaseSnapshot> = {
    start: mocks.start,
    stop: mocks.stop,
    startPairing: mocks.startPairing,
    revokeClient: mocks.revokeClient,
    rescanEffects: mocks.rescanEffects,
    refreshLiveContext: mocks.refreshLiveContext,
    ...(options?.includeCheckpoint ? { createCheckpoint: mocks.createCheckpoint } : {}),
    resolveApproval: mocks.resolveApproval,
    setConfirmMutations: mocks.setConfirmMutations,
    setAllowDestructive: mocks.setAllowDestructive,
    toggleLock: mocks.toggleLock,
    undoLast: mocks.undoLast,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    runtime,
    setSnapshot,
    emitCurrentSnapshot: notify,
    mocks,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CEP IPC constants, event types, and Adobe CEP bus wrapper", () => {
  it("exports canonical extension IDs and event type namespaces for AE and Premiere", () => {
    expect(CEP_EXTENSION_IDS).toEqual({
      "after-effects": {
        bundle: "com.pulse.ae",
        keepalive: "com.pulse.ae.keepalive",
        panel: "com.pulse.ae.panel",
        approval: "com.pulse.ae.approval",
      },
      premiere: {
        bundle: "com.pulse.premiere",
        keepalive: "com.pulse.premiere.keepalive",
        panel: "com.pulse.premiere.panel",
        approval: "com.pulse.premiere.approval",
      },
    });

    expect(getCepIpcEventTypes("after-effects")).toEqual({
      command: "com.pulse.ae.ipc.command",
      response: "com.pulse.ae.ipc.response",
      state: "com.pulse.ae.ipc.state",
      presence: "com.pulse.ae.ipc.presence",
    });

    expect(getCepIpcEventTypes("premiere")).toEqual({
      command: "com.pulse.premiere.ipc.command",
      response: "com.pulse.premiere.ipc.response",
      state: "com.pulse.premiere.ipc.state",
      presence: "com.pulse.premiere.ipc.presence",
    });
  });

  it("wraps window.__adobe_cep__ via createAdobeCepEventBus with APPLICATION scope and JSON serialization", () => {
    const dispatched: unknown[] = [];
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const requestOpenExtension = vi.fn();
    const closeExtension = vi.fn();

    const bus = createAdobeCepEventBus(
      {
        addEventListener,
        removeEventListener,
        dispatchEvent: (evt) => dispatched.push(evt),
        requestOpenExtension,
        closeExtension,
        getHostEnvironment: () => JSON.stringify({ appId: "AEFT" }),
      },
      "com.pulse.ae.panel",
    );

    const listener = vi.fn();
    bus.addEventListener("com.pulse.ae.ipc.state", listener);
    expect(addEventListener).toHaveBeenCalledWith("com.pulse.ae.ipc.state", listener);

    bus.dispatchEvent({
      type: "com.pulse.ae.ipc.command",
      data: { app: "after-effects", requestId: "r1", command: "sync_state" },
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      type: "com.pulse.ae.ipc.command",
      scope: "APPLICATION",
      appId: "AEFT",
      extensionId: "com.pulse.ae.panel",
      data: JSON.stringify({ app: "after-effects", requestId: "r1", command: "sync_state" }),
    });

    bus.requestOpenExtension?.("com.pulse.ae.keepalive", "");
    expect(requestOpenExtension).toHaveBeenCalledWith("com.pulse.ae.keepalive", "");

    bus.closeExtension?.();
    expect(closeExtension).toHaveBeenCalledTimes(1);

    bus.removeEventListener("com.pulse.ae.ipc.state", listener);
    expect(removeEventListener).toHaveBeenCalledWith("com.pulse.ae.ipc.state", listener);
  });
});

describe("Review Focus #1 — Single-Owner Process Boundary", () => {
  it("keeps runtime exclusively owned by KeepAliveIpcHost across Panel connect, commands, hide, and dispose", async () => {
    const bus = createMockCepBus();
    const mock = createMockRuntime(
      {
        connectionState: "connected",
        port: 19422,
        connectedClients: ["claude-code"],
      },
      { includeCheckpoint: true },
    );

    const host = new KeepAliveIpcHost({
      app: "after-effects",
      runtime: mock.runtime,
      bus,
    });
    host.start();
    expect(host.isAnyPanelVisible()).toBe(false);

    const panel = new CepIpcPanelController({
      app: "after-effects",
      bus,
      initialSnapshot: createInitialSnapshot({
        connectionState: "pairing_required",
        port: null,
        connectedClients: [],
      }),
      panelId: "panel-1",
      role: "panel",
    });

    const snapshots: KeepAliveBaseSnapshot[] = [];
    const unsubscribe = panel.subscribe(() => {
      snapshots.push(panel.getSnapshot());
    });

    await panel.start();

    // Panel boots keepalive extension, announces presence, and hydrates state
    expect(bus.requestOpenExtension).toHaveBeenCalledWith("com.pulse.ae.keepalive", "");
    expect(host.isAnyPanelVisible()).toBe(true);
    expect(panel.getSnapshot().connectionState).toBe("connected");
    expect(panel.getSnapshot().port).toBe(19422);
    expect(panel.getSnapshot().connectedClients).toEqual(["claude-code"]);

    // Async & sync commands relay cleanly to the sole runtime
    const pairing = await panel.startPairing("antigravity");
    expect(mock.mocks.startPairing).toHaveBeenCalledWith("antigravity");
    expect(pairing).toMatchObject({ clientId: "antigravity", pin: "123456" });
    expect(panel.getSnapshot().activePairing?.clientId).toBe("antigravity");

    const effects = await panel.rescanEffects();
    expect(mock.mocks.rescanEffects).toHaveBeenCalledTimes(1);
    expect(effects).toHaveLength(1);
    expect(panel.getSnapshot().effects).toHaveLength(1);

    const ctx = await panel.refreshLiveContext();
    expect(mock.mocks.refreshLiveContext).toHaveBeenCalledTimes(1);
    expect(ctx?.targetName).toBe("Main Comp");

    await panel.createCheckpoint("before-grade");
    expect(mock.mocks.createCheckpoint).toHaveBeenCalledWith("before-grade");

    panel.setConfirmMutations(true);
    expect(mock.mocks.setConfirmMutations).toHaveBeenCalledWith(true);
    expect(panel.getSnapshot().confirmMutations).toBe(true);

    panel.setAllowDestructive(true);
    expect(mock.mocks.setAllowDestructive).toHaveBeenCalledWith(true);
    expect(panel.getSnapshot().allowDestructive).toBe(true);

    await panel.toggleLock();
    expect(mock.mocks.toggleLock).toHaveBeenCalledTimes(1);
    expect(panel.getSnapshot().connectionState).toBe("locked");

    await panel.undoLast();
    expect(mock.mocks.undoLast).toHaveBeenCalledTimes(1);

    await panel.revokeClient("claude-code");
    expect(mock.mocks.revokeClient).toHaveBeenCalledWith("claude-code");
    expect(panel.getSnapshot().pairedClients).toEqual([]);

    // Hiding the panel updates visibility without stopping the runtime
    panel.setVisible(false);
    expect(host.isAnyPanelVisible()).toBe(false);
    expect(mock.mocks.stop).not.toHaveBeenCalled();

    // Disposing the panel cleans up panel listeners and keeps KeepAliveIpcHost running
    panel.setVisible(true);
    expect(host.isAnyPanelVisible()).toBe(true);
    await panel.stop();
    unsubscribe();

    expect(host.isAnyPanelVisible()).toBe(false);
    expect(mock.mocks.stop).not.toHaveBeenCalled();
    expect(snapshots.length).toBeGreaterThan(0);

    // A second panel can connect later and hydrate the live state from the same keepalive host
    const panel2 = new CepIpcPanelController({
      app: "after-effects",
      bus,
      initialSnapshot: createInitialSnapshot({ connectionState: "pairing_required", port: null }),
      panelId: "panel-2",
      role: "panel",
    });
    await panel2.start();
    expect(panel2.getSnapshot().connectionState).toBe("locked");
    expect(panel2.getSnapshot().confirmMutations).toBe(true);
    await panel2.stop();

    host.stop();
    const events = getCepIpcEventTypes("after-effects");
    expect(bus.listenerCount(events.command)).toBe(0);
    expect(bus.listenerCount(events.presence)).toBe(0);
    expect(bus.listenerCount(events.state)).toBe(0);
    expect(bus.listenerCount(events.response)).toBe(0);
  });
});

describe("Review Focus #2 — Conditional Modeless Approval Pop-Up & Deduplication", () => {
  it("does NOT pop Modeless approval when a Panel is visible", async () => {
    const bus = createMockCepBus();
    const mock = createMockRuntime();
    const host = new KeepAliveIpcHost({
      app: "after-effects",
      runtime: mock.runtime,
      bus,
    });
    host.start();

    const panel = new CepIpcPanelController({
      app: "after-effects",
      bus,
      initialSnapshot: createInitialSnapshot(),
      panelId: "panel-visible",
      role: "panel",
    });
    await panel.start();
    bus.requestOpenExtension.mockClear();

    mock.setSnapshot({ pendingApproval: createApprovalRequest("req-visible-1") });

    expect(host.isAnyPanelVisible()).toBe(true);
    expect(bus.requestOpenExtension).not.toHaveBeenCalled();
    expect(panel.getSnapshot().pendingApproval?.requestId).toBe("req-visible-1");

    await panel.stop();
    host.stop();
  });

  it("pops Modeless ONCE when hidden, deduplicates repeated emissions, resolves via Modeless IPC, and re-arms for a new requestId", async () => {
    const cases: Array<{ app: PulseAppId; approvalId: string }> = [
      { app: "after-effects", approvalId: "com.pulse.ae.approval" },
      { app: "premiere", approvalId: "com.pulse.premiere.approval" },
    ];

    for (const { app, approvalId } of cases) {
      const bus = createMockCepBus();
      const mock = createMockRuntime();
      const host = new KeepAliveIpcHost({
        app,
        runtime: mock.runtime,
        bus,
      });
      host.start();

      // 1. No panel ever connected -> hidden -> must pop Modeless ONCE
      mock.setSnapshot({ pendingApproval: createApprovalRequest("req-1") });
      expect(bus.requestOpenExtension).toHaveBeenCalledTimes(1);
      expect(bus.requestOpenExtension).toHaveBeenCalledWith(approvalId, "");

      // 2. Repeated snapshot updates for the SAME requestId -> MUST NOT re-pop
      mock.emitCurrentSnapshot();
      mock.setSnapshot({ isRefreshingContext: true });
      expect(bus.requestOpenExtension).toHaveBeenCalledTimes(1);

      // 3. Modeless approval client connects (role: "approval" does NOT count as visible panel)
      const approvalClient = new CepIpcPanelController({
        app,
        bus,
        initialSnapshot: createInitialSnapshot(),
        panelId: "approval-1",
        role: "approval",
      });
      await approvalClient.start();
      expect(host.isAnyPanelVisible()).toBe(false);
      expect(approvalClient.getSnapshot().pendingApproval?.requestId).toBe("req-1");

      // Also attach a hidden panel to confirm cleared state broadcasts to all listeners
      const hiddenPanel = new CepIpcPanelController({
        app,
        bus,
        initialSnapshot: createInitialSnapshot(),
        panelId: "panel-hidden",
        role: "panel",
      });
      await hiddenPanel.start();
      hiddenPanel.setVisible(false);
      expect(host.isAnyPanelVisible()).toBe(false);

      // 4. Resolve approval from Modeless client -> calls runtime.resolveApproval and broadcasts cleared null
      approvalClient.resolveApproval("req-1", "approve");
      expect(mock.mocks.resolveApproval).toHaveBeenCalledWith("req-1", "approve");
      expect(approvalClient.getSnapshot().pendingApproval).toBeNull();
      expect(hiddenPanel.getSnapshot().pendingApproval).toBeNull();

      // 5. A NEW requestId arrives while panel is still hidden -> MUST pop Modeless again!
      bus.requestOpenExtension.mockClear();
      mock.setSnapshot({ pendingApproval: createApprovalRequest("req-2") });
      expect(bus.requestOpenExtension).toHaveBeenCalledTimes(1);
      expect(bus.requestOpenExtension).toHaveBeenCalledWith(approvalId, "");

      // Duplicate snapshot for req-2 still deduplicated
      mock.emitCurrentSnapshot();
      expect(bus.requestOpenExtension).toHaveBeenCalledTimes(1);

      await approvalClient.stop();
      await hiddenPanel.stop();
      host.stop();
    }
  });
});

describe("Review Focus #3 — Malformed CSEvent Resilience & Command Correlation", () => {
  it("ignores malformed JSON, non-object payloads, and wrong-app events without crashing", () => {
    const bus = createMockCepBus();
    const mock = createMockRuntime();
    const host = new KeepAliveIpcHost({
      app: "after-effects",
      runtime: mock.runtime,
      bus,
    });
    host.start();

    const events = getCepIpcEventTypes("after-effects");
    const responseListener = vi.fn();
    bus.addEventListener(events.response, responseListener);

    // Malformed payloads on command and presence channels
    const badPayloads: unknown[] = [
      "{not-valid-json",
      "null",
      "42",
      "[1,2,3]",
      undefined,
      null,
      123,
      JSON.stringify({ app: "premiere", requestId: "wrong-app", command: "sync_state" }),
      JSON.stringify({ app: "after-effects", command: "sync_state" }), // missing requestId
    ];

    for (const data of badPayloads) {
      expect(() => bus.dispatchEvent({ type: events.command, data })).not.toThrow();
      expect(() => bus.dispatchEvent({ type: events.presence, data })).not.toThrow();
    }

    expect(responseListener).not.toHaveBeenCalled();
    expect(host.isAnyPanelVisible()).toBe(false);

    // Valid presence with non-boolean visible or wrong app must not flip visibility
    bus.dispatchEvent({
      type: events.presence,
      data: JSON.stringify({ app: "premiere", panelId: "p1", visible: true }),
    });
    bus.dispatchEvent({
      type: events.presence,
      data: JSON.stringify({ app: "after-effects", panelId: "p1", visible: "yes" }),
    });
    expect(host.isAnyPanelVisible()).toBe(false);

    host.stop();
  });

  it("replies with correlated error responses for unknown commands and rejecting async commands with zero unhandled rejections", async () => {
    const bus = createMockCepBus();
    const mock = createMockRuntime();
    mock.mocks.startPairing.mockRejectedValueOnce(new Error("DPAPI unavailable"));
    const host = new KeepAliveIpcHost({
      app: "after-effects",
      runtime: mock.runtime,
      bus,
    });
    host.start();

    const events = getCepIpcEventTypes("after-effects");
    const responses: Array<Record<string, unknown>> = [];
    bus.addEventListener(events.response, (evt) => {
      if (typeof evt.data === "string") {
        responses.push(JSON.parse(evt.data) as Record<string, unknown>);
      }
    });

    // 1. Unknown command sent over raw CSEvent -> correlated error response
    bus.dispatchEvent({
      type: events.command,
      data: JSON.stringify({
        app: "after-effects",
        requestId: "req-unknown-1",
        command: "destroy_universe",
      }),
    });

    // Wait a microtask tick for async command handler
    await Promise.resolve();
    expect(responses).toContainEqual({
      app: "after-effects",
      requestId: "req-unknown-1",
      ok: false,
      error: "Unknown IPC command: destroy_universe",
    });

    // 2. Rejecting async command through CepIpcPanelController rejects cleanly instead of hanging
    const panel = new CepIpcPanelController({
      app: "after-effects",
      bus,
      initialSnapshot: createInitialSnapshot(),
      panelId: "panel-err",
      role: "panel",
    });
    await panel.start();

    await expect(panel.startPairing("claude-code")).rejects.toThrow("DPAPI unavailable");

    // 3. Unsupported createCheckpoint on AE runtime rejects cleanly
    await expect(panel.createCheckpoint("snap")).rejects.toThrow(
      /createCheckpoint is not supported/i,
    );

    // 4. Subsequent commands still work cleanly after earlier failures
    mock.mocks.startPairing.mockResolvedValueOnce({
      clientId: "codex",
      pin: "654321",
      pairingKey: "pulse-pair-v1.ok",
      expiresAt: 1_700_000_999_000,
    });
    const okPairing = await panel.startPairing("codex");
    expect(okPairing).toMatchObject({ clientId: "codex", pin: "654321" });

    await panel.stop();
    host.stop();
  });

  it("recovers panel presence on late-boot hydration so Modeless stays suppressed, and rejects in-flight commands on stop()", async () => {
    vi.useFakeTimers();
    const bus = createMockCepBus();

    // Start panel BEFORE keepalive host exists (initial presence & sync_state are dropped)
    const panel = new CepIpcPanelController({
      app: "premiere",
      bus,
      initialSnapshot: createInitialSnapshot({ connectionState: "pairing_required", port: null }),
      panelId: "panel-late",
      role: "panel",
      commandTimeoutMs: 5_000,
    });

    await panel.start();
    expect(panel.getSnapshot().connectionState).toBe("pairing_required");

    // Keepalive boots 150ms later and broadcasts initial state -> panel hydrates and re-announces presence
    const mock = createMockRuntime({ connectionState: "listening", port: 19421 });
    const host = new KeepAliveIpcHost({
      app: "premiere",
      runtime: mock.runtime,
      bus,
    });
    vi.advanceTimersByTime(150);
    host.start();

    expect(panel.getSnapshot().connectionState).toBe("listening");
    expect(panel.getSnapshot().port).toBe(19421);
    expect(host.isAnyPanelVisible()).toBe(true);

    // Confirm Modeless approval is suppressed because the open Panel recovered its presence
    bus.requestOpenExtension.mockClear();
    mock.setSnapshot({ pendingApproval: createApprovalRequest("req-late-visible") });
    expect(bus.requestOpenExtension).not.toHaveBeenCalled();

    // Stopping host leaves an in-flight command hanging until panel.stop() rejects it cleanly
    host.stop();
    const pendingPromise = panel.rescanEffects();
    const stopPromise = panel.stop();
    await expect(pendingPromise).rejects.toThrow(/stopped/i);
    await stopPromise;
  });

  it("fires the 300ms retry timer with both presence and sync_state when keepalive initial broadcast is missed", async () => {
    vi.useFakeTimers();
    const bus = createMockCepBus();
    const events = getCepIpcEventTypes("premiere");

    const panel = new CepIpcPanelController({
      app: "premiere",
      bus,
      initialSnapshot: createInitialSnapshot({ connectionState: "pairing_required", port: null }),
      panelId: "panel-retry",
      role: "panel",
      commandTimeoutMs: 5_000,
    });

    await panel.start();
    const countDispatched = (type: string) =>
      bus.dispatchedEvents.filter((evt) => evt.type === type).length;

    expect(countDispatched(events.command)).toBe(1);
    expect(countDispatched(events.presence)).toBe(1);
    expect(panel.getSnapshot().connectionState).toBe("pairing_required");

    // Host boots at t=200ms while its initial state broadcast is missed/dropped (panel remains unhydrated)
    vi.advanceTimersByTime(200);
    const mock = createMockRuntime({ connectionState: "listening", port: 19421 });
    let dropStateBroadcasts = true;
    const hostBus: CepEventBus = {
      addEventListener: (type, listener) => bus.addEventListener(type, listener),
      removeEventListener: (type, listener) => bus.removeEventListener(type, listener),
      dispatchEvent: (event) => {
        if (dropStateBroadcasts && event.type === events.state) {
          return;
        }
        bus.dispatchEvent(event);
      },
      requestOpenExtension: (id, params) => bus.requestOpenExtension(id, params),
      closeExtension: () => bus.closeExtension(),
    };
    const host = new KeepAliveIpcHost({
      app: "premiere",
      runtime: mock.runtime,
      bus: hostBus,
    });
    host.start();
    dropStateBroadcasts = false;

    // Before 300ms: still unhydrated and host has not yet seen panel presence
    vi.advanceTimersByTime(99);
    expect(panel.getSnapshot().connectionState).toBe("pairing_required");
    expect(host.isAnyPanelVisible()).toBe(false);
    expect(countDispatched(events.command)).toBe(1);

    // At t=300ms: retry timer fires -> re-announces presence + retries sync_state -> hydrates panel & registers presence
    vi.advanceTimersByTime(1);
    expect(countDispatched(events.command)).toBe(2);
    expect(countDispatched(events.presence)).toBeGreaterThanOrEqual(2);
    expect(panel.getSnapshot().connectionState).toBe("listening");
    expect(panel.getSnapshot().port).toBe(19421);
    expect(host.isAnyPanelVisible()).toBe(true);

    // Confirm Modeless approval is suppressed after 300ms retry recovery
    bus.requestOpenExtension.mockClear();
    mock.setSnapshot({ pendingApproval: createApprovalRequest("req-retry-visible") });
    expect(bus.requestOpenExtension).not.toHaveBeenCalled();

    await panel.stop();
    host.stop();
  });

  it("ignores malformed or partial IPC snapshots on state events and sync_state until a valid snapshot arrives", async () => {
    const bus = createMockCepBus();
    const events = getCepIpcEventTypes("after-effects");
    const initial = createInitialSnapshot({
      connectionState: "pairing_required",
      port: null,
      connectedClients: [],
      pendingApproval: null,
    });

    const panel = new CepIpcPanelController({
      app: "after-effects",
      bus,
      initialSnapshot: initial,
      panelId: "panel-validate",
      role: "panel",
      commandTimeoutMs: 5_000,
    });

    const listener = vi.fn();
    const unsubscribe = panel.subscribe(listener);

    // Intercept initial sync_state and return a malformed snapshot response
    let syncRequestId: string | null = null;
    const syncSpy = (evt: CepIpcEventLike) => {
      if (typeof evt.data === "string") {
        const parsed = JSON.parse(evt.data) as Record<string, unknown>;
        if (parsed.command === "sync_state" && typeof parsed.requestId === "string") {
          syncRequestId = parsed.requestId;
        }
      }
    };
    bus.addEventListener(events.command, syncSpy);

    await panel.start();
    bus.removeEventListener(events.command, syncSpy);

    expect(syncRequestId).not.toBeNull();
    bus.dispatchEvent({
      type: events.response,
      data: JSON.stringify({
        app: "after-effects",
        requestId: syncRequestId,
        ok: true,
        result: { broken: true },
      }),
    });
    await Promise.resolve();

    expect(panel.getSnapshot()).toEqual(initial);
    expect(listener).not.toHaveBeenCalled();

    const presenceBefore = bus.dispatchedEvents.filter(
      (evt) => evt.type === events.presence,
    ).length;

    // Dispatch malformed/partial state events -> all must be ignored cleanly
    const badSnapshots: unknown[] = [
      { broken: true },
      { connectionState: "bogus_state", pendingApproval: null, connectedClients: [] },
      { connectionState: "listening", connectedClients: [] }, // missing pendingApproval
      { connectionState: "listening", pendingApproval: null, connectedClients: "not-an-array" },
    ];
    for (const bad of badSnapshots) {
      bus.dispatchEvent({
        type: events.state,
        data: JSON.stringify({ app: "after-effects", snapshot: bad }),
      });
    }

    expect(panel.getSnapshot()).toEqual(initial);
    expect(listener).not.toHaveBeenCalled();
    expect(bus.dispatchedEvents.filter((evt) => evt.type === events.presence).length).toBe(
      presenceBefore,
    );

    // Now dispatch a valid snapshot -> panel hydrates, updates state, notifies, and re-announces presence
    const valid = createInitialSnapshot({
      connectionState: "connected",
      port: 19422,
      connectedClients: ["claude-code"],
      pendingApproval: null,
    });
    bus.dispatchEvent({
      type: events.state,
      data: JSON.stringify({ app: "after-effects", snapshot: valid }),
    });

    expect(panel.getSnapshot()).toEqual(valid);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(bus.dispatchedEvents.filter((evt) => evt.type === events.presence).length).toBe(
      presenceBefore + 1,
    );

    // Subsequent malformed snapshot must NOT overwrite the valid snapshot
    bus.dispatchEvent({
      type: events.state,
      data: JSON.stringify({ app: "after-effects", snapshot: { broken: true } }),
    });
    expect(panel.getSnapshot()).toEqual(valid);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    await panel.stop();
  });
});
