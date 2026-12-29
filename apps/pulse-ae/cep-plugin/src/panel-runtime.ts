import type { ActivePairingDisplay, ConnectionState } from "@pulse/panel-ui";
import {
  AE_METHODS,
  PULSE_EVENTS,
  type ActionLogEntry,
  type AeEffectInfo,
  type AeGetLiveContextResult,
  type AeListEffectsResult,
  type ApprovalDecision,
  type ApprovalRequest,
  type HostAdapter,
  type HostCapabilities,
  type LiveContextSummary,
} from "@pulse/protocol";
import { PulsePanelServer, createPairingBundle, type SecretStore } from "@pulse/security";
import { resolveAeMethodTier } from "./ae-host-adapter.js";

const APP_ID = "after-effects" as const;
const DEFAULT_MAX_ACTION_LOGS = 500;
const DEFAULT_LIVE_CONTEXT_POLL_MS = 1_500;
const DEFAULT_LIVE_CONTEXT_IDLE_MAX_POLL_MS = 5_000;

export interface VisibilitySource {
  getVisibilityState(): "visible" | "hidden";
  subscribe(listener: () => void): () => void;
}

interface MinimalDocument {
  visibilityState?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

function getGlobalDocument(): MinimalDocument | undefined {
  const maybeDoc = (globalThis as { document?: unknown }).document;
  if (typeof maybeDoc === "object" && maybeDoc !== null) {
    return maybeDoc as MinimalDocument;
  }
  return undefined;
}

function createDefaultVisibilitySource(): VisibilitySource {
  return {
    getVisibilityState(): "visible" | "hidden" {
      const doc = getGlobalDocument();
      return doc?.visibilityState === "hidden" ? "hidden" : "visible";
    },
    subscribe(listener: () => void): () => void {
      const doc = getGlobalDocument();
      if (!doc || typeof doc.addEventListener !== "function") {
        return () => undefined;
      }
      doc.addEventListener("visibilitychange", listener);
      return () => {
        doc.removeEventListener?.("visibilitychange", listener);
      };
    },
  };
}

export interface AePanelRuntimeOptions {
  adapter: HostAdapter;
  secretStore: SecretStore;
  port?: number;
  discoveryFilePath?: string;
  approvalTimeoutMs?: number;
  maxActionLogs?: number;
  liveContextPollMs?: number;
  liveContextIdleMaxPollMs?: number;
  visibilitySource?: VisibilitySource;
  now?: () => number;
}

export interface AePanelRuntimeSnapshot {
  connectionState: ConnectionState;
  port: number | null;
  connectedClients: string[];
  pairedClients: string[];
  capabilities: HostCapabilities | null;
  actionLogs: ActionLogEntry[];
  effects: AeEffectInfo[];
  isScanningEffects: boolean;
  liveContext: LiveContextSummary | null;
  isRefreshingContext: boolean;
  pendingApproval: ApprovalRequest | null;
  confirmMutations: boolean;
  allowDestructive: boolean;
  approveAllUntil: number | null;
  activePairing: ActivePairingDisplay | null;
  lastError: string | null;
}

interface DeferredApproval {
  request: ApprovalRequest;
  settled: boolean;
  resolve: (decision: ApprovalDecision) => void;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return String(err);
}

function normalizeMaxActionLogs(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_ACTION_LOGS;
  }
  if (!Number.isInteger(value) || value <= 0) {
    return DEFAULT_MAX_ACTION_LOGS;
  }
  return value;
}

function normalizeLiveContextPollMs(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_LIVE_CONTEXT_POLL_MS;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function normalizeLiveContextIdleMaxPollMs(value: number | undefined, basePollMs: number): number {
  if (basePollMs <= 0) {
    return 0;
  }
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return Math.max(basePollMs, DEFAULT_LIVE_CONTEXT_IDLE_MAX_POLL_MS);
  }
  return Math.max(basePollMs, Math.floor(value));
}

function toAeLiveContextSummary(
  result: AeGetLiveContextResult,
  updatedAt: number,
): LiveContextSummary {
  const hasActiveTarget = Boolean(result?.hasActiveComp && result.comp);
  const selectedLayers = Array.isArray(result?.selectedLayers) ? result.selectedLayers : [];
  const selectionLabels = selectedLayers
    .map((layer) => (typeof layer?.name === "string" ? layer.name.trim() : ""))
    .filter((name) => name.length > 0)
    .slice(0, 10);

  return {
    app: APP_ID,
    hasActiveTarget,
    targetName: hasActiveTarget ? (result.comp?.name ?? null) : null,
    timecode: hasActiveTarget && typeof result.timecode === "string" ? result.timecode : null,
    playheadSec:
      hasActiveTarget &&
      typeof result.playheadSec === "number" &&
      Number.isFinite(result.playheadSec)
        ? Math.max(0, result.playheadSec)
        : null,
    selectionCount: selectedLayers.length,
    selectionLabels,
    updatedAt: Math.max(0, Math.floor(updatedAt)),
  };
}

function hasLiveContextChanged(prev: LiveContextSummary | null, next: LiveContextSummary): boolean {
  if (prev === null) {
    return true;
  }
  if (
    prev.hasActiveTarget !== next.hasActiveTarget ||
    prev.targetName !== next.targetName ||
    prev.timecode !== next.timecode ||
    prev.selectionCount !== next.selectionCount ||
    prev.selectionLabels.length !== next.selectionLabels.length
  ) {
    return true;
  }
  for (let i = 0; i < prev.selectionLabels.length; i += 1) {
    if (prev.selectionLabels[i] !== next.selectionLabels[i]) {
      return true;
    }
  }
  return false;
}

/**
 * Coordinates the After Effects `PulsePanelServer`, DPAPI/injected secret store,
 * pairing lifecycle, approval queue, and immutable UI snapshots for React.
 */
export class AePanelRuntime {
  private readonly adapter: HostAdapter;
  private readonly secretStore: SecretStore;
  private readonly server: PulsePanelServer;
  private readonly maxActionLogs: number;
  private readonly liveContextPollMs: number;
  private readonly liveContextIdleMaxPollMs: number;
  private readonly visibilitySource: VisibilitySource;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private readonly approvalQueue: DeferredApproval[] = [];

  private unsubscribeLogs: (() => void) | null = null;
  private unsubscribeClients: (() => void) | null = null;
  private unsubscribeVisibility: (() => void) | null = null;
  private liveContextTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveUnchangedPolls = 0;
  private resetBackoffAfterActivePoll = false;
  private lastVisibilityState: "visible" | "hidden" = "visible";
  private liveContextSeq = 0;
  private activeLiveContextToken: number | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private lifecycleEpoch = 0;
  private running = false;
  private locked = false;
  private snapshot: AePanelRuntimeSnapshot;

  constructor(options: AePanelRuntimeOptions) {
    this.adapter = options.adapter;
    this.secretStore = options.secretStore;
    this.maxActionLogs = normalizeMaxActionLogs(options.maxActionLogs);
    this.liveContextPollMs = normalizeLiveContextPollMs(options.liveContextPollMs);
    this.liveContextIdleMaxPollMs = normalizeLiveContextIdleMaxPollMs(
      options.liveContextIdleMaxPollMs,
      this.liveContextPollMs,
    );
    this.visibilitySource = options.visibilitySource ?? createDefaultVisibilitySource();
    this.now = options.now ?? (() => Date.now());

    this.server = new PulsePanelServer({
      app: APP_ID,
      adapter: this.adapter,
      secretStore: this.secretStore,
      port: options.port,
      discoveryFilePath: options.discoveryFilePath,
      approvalTimeoutMs: options.approvalTimeoutMs,
      approvalGate: (request) => this.enqueueApproval(request),
      resolveMethodTier: resolveAeMethodTier,
      now: this.now,
    });

    const policy = this.server.getSecurityPolicy();
    this.snapshot = {
      connectionState: "pairing_required",
      port: null,
      connectedClients: [],
      pairedClients: [],
      capabilities: null,
      actionLogs: [],
      effects: [],
      isScanningEffects: false,
      liveContext: null,
      isRefreshingContext: false,
      pendingApproval: null,
      confirmMutations: policy.confirmMutations,
      allowDestructive: policy.allowDestructive,
      approveAllUntil: policy.approveAllUntil,
      activePairing: null,
      lastError: null,
    };
  }

  readonly getSnapshot = (): AePanelRuntimeSnapshot => {
    return this.snapshot;
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private updateSnapshot(patch: Partial<AePanelRuntimeSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
    };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors from runtime state updates.
      }
    }
  }

  private syncPolicyPatch(): Pick<
    AePanelRuntimeSnapshot,
    "confirmMutations" | "allowDestructive" | "approveAllUntil"
  > {
    const policy = this.server.getSecurityPolicy();
    return {
      confirmMutations: policy.confirmMutations,
      allowDestructive: policy.allowDestructive,
      approveAllUntil: policy.approveAllUntil,
    };
  }

  private enqueueApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (!this.running || this.locked) {
      return Promise.resolve("reject");
    }

    return new Promise<ApprovalDecision>((resolve) => {
      const entry: DeferredApproval = {
        request,
        settled: false,
        resolve,
      };
      this.approvalQueue.push(entry);
      if (this.snapshot.pendingApproval === null) {
        this.stopLiveContextPoller();
        this.updateSnapshot({ pendingApproval: request });
      }
    });
  }

  private settleApprovalEntry(entry: DeferredApproval, decision: ApprovalDecision): void {
    if (entry.settled) {
      return;
    }
    entry.settled = true;
    entry.resolve(decision);
  }

  private dismissApprovals(predicate: (entry: DeferredApproval) => boolean): boolean {
    let removed = false;
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      const entry = this.approvalQueue[i];
      if (entry && predicate(entry)) {
        this.approvalQueue.splice(i, 1);
        this.settleApprovalEntry(entry, "reject");
        removed = true;
      }
    }
    return removed;
  }

  private clearAllApprovals(): void {
    const entries = this.approvalQueue.splice(0);
    for (const entry of entries) {
      this.settleApprovalEntry(entry, "reject");
    }
  }

  private handleConnectedClientsChange(clientIds: string[]): void {
    if (!this.running || this.locked) {
      return;
    }
    this.updateSnapshot({
      connectedClients: clientIds,
      connectionState: clientIds.length > 0 ? "connected" : "listening",
    });
  }

  private runOnHost<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running) {
      return this.server.runSerialized(fn);
    }
    return fn();
  }

  private handleActionLog(entry: ActionLogEntry): void {
    let nextPending = this.snapshot.pendingApproval;
    if (entry.status !== "running") {
      const removed = this.dismissApprovals((item) => item.request.requestId === entry.id);
      if (removed) {
        nextPending = this.approvalQueue[0]?.request ?? null;
      }
    }

    const existingIndex = this.snapshot.actionLogs.findIndex((item) => item.id === entry.id);
    let nextLogs: ActionLogEntry[];
    if (existingIndex >= 0) {
      nextLogs = [...this.snapshot.actionLogs];
      nextLogs[existingIndex] = entry;
    } else {
      nextLogs = [...this.snapshot.actionLogs, entry];
    }

    if (nextLogs.length > this.maxActionLogs) {
      nextLogs = nextLogs.slice(-this.maxActionLogs);
    }

    this.updateSnapshot({
      actionLogs: nextLogs,
      pendingApproval: nextPending,
      ...this.syncPolicyPatch(),
    });

    if (
      entry.status === "success" &&
      entry.tier !== "read" &&
      this.liveContextPollMs > 0 &&
      this.running &&
      !this.locked
    ) {
      this.resetLiveContextBackoff();
      if (this.canScheduleLiveContextPoll()) {
        this.stopLiveContextPoller();
        if (this.activeLiveContextToken === null) {
          void this.refreshLiveContextInternal("wake");
        }
      }
    } else if (nextPending === null && this.liveContextTimer === null) {
      this.scheduleNextLiveContextPoll(this.lifecycleEpoch);
    }
  }

  private canScheduleLiveContextPoll(epoch: number = this.lifecycleEpoch): boolean {
    return (
      this.liveContextPollMs > 0 &&
      this.running &&
      !this.locked &&
      epoch === this.lifecycleEpoch &&
      this.snapshot.pendingApproval === null &&
      this.visibilitySource.getVisibilityState() !== "hidden"
    );
  }

  private computeNextPollDelayMs(): number {
    if (this.consecutiveUnchangedPolls <= 0) {
      return this.liveContextPollMs;
    }
    if (this.consecutiveUnchangedPolls === 1) {
      return Math.min(this.liveContextIdleMaxPollMs, this.liveContextPollMs * 2);
    }
    return this.liveContextIdleMaxPollMs;
  }

  private resetLiveContextBackoff(): void {
    this.consecutiveUnchangedPolls = 0;
    if (this.activeLiveContextToken !== null) {
      this.resetBackoffAfterActivePoll = true;
    }
  }

  private handleVisibilityChange(): void {
    const nextState = this.visibilitySource.getVisibilityState();
    const prevState = this.lastVisibilityState;
    this.lastVisibilityState = nextState;

    if (!this.running || this.locked || this.liveContextPollMs <= 0) {
      return;
    }

    if (nextState === "hidden") {
      this.stopLiveContextPoller();
      return;
    }

    if (prevState === "hidden" && nextState === "visible") {
      this.resetLiveContextBackoff();
      this.stopLiveContextPoller();
      if (this.canScheduleLiveContextPoll()) {
        if (this.activeLiveContextToken === null) {
          void this.refreshLiveContextInternal("wake");
        } else {
          this.scheduleNextLiveContextPoll(this.lifecycleEpoch);
        }
      }
    }
  }

  private startLiveContextPoller(epoch: number): void {
    this.stopLiveContextPoller();
    this.consecutiveUnchangedPolls = 0;
    this.resetBackoffAfterActivePoll = false;
    this.lastVisibilityState = this.visibilitySource.getVisibilityState();
    this.unsubscribeVisibility?.();
    this.unsubscribeVisibility = null;

    if (
      this.liveContextPollMs <= 0 ||
      !this.running ||
      this.locked ||
      epoch !== this.lifecycleEpoch
    ) {
      return;
    }

    this.unsubscribeVisibility = this.visibilitySource.subscribe(() => {
      this.handleVisibilityChange();
    });

    this.scheduleNextLiveContextPoll(epoch);
  }

  private scheduleNextLiveContextPoll(epoch: number): void {
    this.stopLiveContextPoller();
    if (!this.canScheduleLiveContextPoll(epoch) || this.activeLiveContextToken !== null) {
      return;
    }

    const delayMs = this.computeNextPollDelayMs();
    const timer = setTimeout(() => {
      if (this.liveContextTimer === timer) {
        this.liveContextTimer = null;
      }
      if (!this.canScheduleLiveContextPoll(epoch) || this.activeLiveContextToken !== null) {
        return;
      }
      void this.refreshLiveContextInternal("background");
    }, delayMs);

    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    this.liveContextTimer = timer;
  }

  private stopLiveContextPoller(): void {
    if (this.liveContextTimer !== null) {
      clearTimeout(this.liveContextTimer);
      this.liveContextTimer = null;
    }
  }

  private async refreshLiveContextInternal(
    source: "manual" | "background" | "wake",
  ): Promise<LiveContextSummary | null> {
    if (source === "manual" || source === "wake") {
      this.resetLiveContextBackoff();
      if (this.liveContextTimer !== null) {
        this.stopLiveContextPoller();
      }
    }

    if (!this.running || this.locked || this.activeLiveContextToken !== null) {
      if (
        (source === "manual" || source === "wake") &&
        this.activeLiveContextToken === null &&
        this.canScheduleLiveContextPoll()
      ) {
        this.scheduleNextLiveContextPoll(this.lifecycleEpoch);
      }
      return this.snapshot.liveContext;
    }

    const epoch = this.lifecycleEpoch;
    const token = ++this.liveContextSeq;
    this.activeLiveContextToken = token;
    this.resetBackoffAfterActivePoll = false;
    if (source === "manual") {
      this.updateSnapshot({ isRefreshingContext: true });
    }

    try {
      const result = await this.runOnHost(async () => {
        if (epoch !== this.lifecycleEpoch || !this.running || this.locked) {
          return null;
        }
        return this.adapter.execute<Record<string, never>, AeGetLiveContextResult>(
          AE_METHODS.GET_LIVE_CONTEXT,
          {},
          {
            requestId: `live-context-${this.now()}-${token}`,
            clientId: "panel-ui",
            tier: "read",
          },
        );
      });
      if (result === null || epoch !== this.lifecycleEpoch || !this.running || this.locked) {
        return this.snapshot.liveContext;
      }
      const previousLiveContext = this.snapshot.liveContext;
      const summary = toAeLiveContextSummary(result, this.now());
      const changed = hasLiveContextChanged(previousLiveContext, summary);
      this.updateSnapshot({
        liveContext: summary,
        isRefreshingContext: false,
      });
      if (source === "manual" || source === "wake" || changed || this.resetBackoffAfterActivePoll) {
        this.consecutiveUnchangedPolls = 0;
      } else {
        this.consecutiveUnchangedPolls += 1;
      }
      if (changed) {
        void this.server
          .broadcastNotification(PULSE_EVENTS.LIVE_CONTEXT_UPDATED, { liveContext: summary })
          .catch(() => undefined);
      }
      return summary;
    } catch {
      if (epoch === this.lifecycleEpoch && this.snapshot.isRefreshingContext) {
        this.updateSnapshot({ isRefreshingContext: false });
      }
      return this.snapshot.liveContext;
    } finally {
      if (this.activeLiveContextToken === token) {
        this.activeLiveContextToken = null;
        this.resetBackoffAfterActivePoll = false;
        if (this.canScheduleLiveContextPoll(epoch)) {
          this.scheduleNextLiveContextPoll(epoch);
        }
      }
    }
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  start(): Promise<{ port: number }> {
    return this.enqueueLifecycle(() => this.startInternal());
  }

  private async startInternal(): Promise<{ port: number }> {
    if (this.running && !this.locked && this.snapshot.port !== null) {
      return { port: this.snapshot.port };
    }

    const epoch = ++this.lifecycleEpoch;
    this.locked = false;

    this.unsubscribeLogs?.();
    this.unsubscribeLogs = this.server.onActionLog((entry) => {
      this.handleActionLog(entry);
    });
    this.unsubscribeClients?.();
    this.unsubscribeClients = this.server.onConnectedClientsChange((clientIds) => {
      this.handleConnectedClientsChange(clientIds);
    });

    let port: number;
    try {
      const started = await this.server.start();
      port = started.port;
    } catch (err) {
      if (epoch === this.lifecycleEpoch) {
        this.stopLiveContextPoller();
        this.unsubscribeVisibility?.();
        this.unsubscribeVisibility = null;
        this.consecutiveUnchangedPolls = 0;
        this.resetBackoffAfterActivePoll = false;
        this.unsubscribeLogs?.();
        this.unsubscribeLogs = null;
        this.unsubscribeClients?.();
        this.unsubscribeClients = null;
        this.running = false;
        this.updateSnapshot({
          connectionState: "error",
          port: null,
          isRefreshingContext: false,
          lastError: formatErrorMessage(err),
        });
      }
      throw err;
    }

    this.running = true;

    let pairedClients: string[] = [];
    let capabilities: HostCapabilities | null = this.snapshot.capabilities;
    let lastError: string | null = null;

    try {
      pairedClients = await this.secretStore.listAgentIds(APP_ID);
    } catch (err) {
      lastError = formatErrorMessage(err);
    }

    try {
      capabilities = await this.adapter.getCapabilities();
    } catch (err) {
      capabilities = null;
      lastError = formatErrorMessage(err);
    }

    const connectedClients = this.server.getConnectedClientIds();
    this.updateSnapshot({
      connectionState: connectedClients.length > 0 ? "connected" : "listening",
      port,
      connectedClients,
      pairedClients,
      capabilities,
      lastError,
      ...this.syncPolicyPatch(),
    });

    try {
      await this.rescanEffects();
    } catch (err) {
      if (epoch === this.lifecycleEpoch) {
        this.updateSnapshot({
          lastError: formatErrorMessage(err),
        });
      }
    }

    this.startLiveContextPoller(epoch);

    return { port };
  }

  stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.stopInternal());
  }

  private async stopInternal(): Promise<void> {
    this.lifecycleEpoch += 1;
    this.running = false;
    this.stopLiveContextPoller();
    this.unsubscribeVisibility?.();
    this.unsubscribeVisibility = null;
    this.consecutiveUnchangedPolls = 0;
    this.resetBackoffAfterActivePoll = false;
    this.activeLiveContextToken = null;
    this.unsubscribeLogs?.();
    this.unsubscribeLogs = null;
    this.unsubscribeClients?.();
    this.unsubscribeClients = null;
    this.clearAllApprovals();
    this.server.clearFiveMinuteApproval();

    this.updateSnapshot({
      connectionState: "locked",
      port: null,
      connectedClients: [],
      pendingApproval: null,
      isScanningEffects: false,
      isRefreshingContext: false,
      ...this.syncPolicyPatch(),
    });

    await this.server.stop();
  }

  async startPairing(clientId: string): Promise<ActivePairingDisplay> {
    const bundle = await createPairingBundle({
      app: APP_ID,
      clientId,
      nowMs: this.now(),
    });

    try {
      await this.secretStore.saveAgentSecret(APP_ID, clientId, bundle.secret);
    } catch (err) {
      this.updateSnapshot({ lastError: formatErrorMessage(err) });
      throw err;
    } finally {
      bundle.secret.fill(0);
    }

    const pairedClients = await this.secretStore.listAgentIds(APP_ID);
    const activePairing: ActivePairingDisplay = {
      clientId,
      pin: bundle.pin,
      pairingKey: bundle.pairingKey,
      expiresAt: bundle.expiresAt,
    };

    this.updateSnapshot({
      pairedClients,
      activePairing,
      lastError: null,
    });

    return activePairing;
  }

  async revokeClient(clientId: string): Promise<void> {
    const removedApproval = this.dismissApprovals((entry) => entry.request.clientId === clientId);
    if (removedApproval) {
      this.updateSnapshot({
        pendingApproval: this.approvalQueue[0]?.request ?? null,
      });
    }

    try {
      await this.server.revokeClient(clientId);
    } finally {
      this.updateSnapshot(this.syncPolicyPatch());
      if (this.snapshot.pendingApproval === null && this.liveContextTimer === null) {
        this.scheduleNextLiveContextPoll(this.lifecycleEpoch);
      }
    }

    const pairedClients = await this.secretStore.listAgentIds(APP_ID);
    const connectedClients = this.server.getConnectedClientIds();
    const activePairing =
      this.snapshot.activePairing?.clientId === clientId ? null : this.snapshot.activePairing;
    const connectionState: ConnectionState =
      this.running && !this.locked
        ? connectedClients.length > 0
          ? "connected"
          : "listening"
        : this.snapshot.connectionState;

    this.updateSnapshot({
      connectionState,
      pairedClients,
      connectedClients,
      activePairing,
      pendingApproval: this.approvalQueue[0]?.request ?? null,
      lastError: null,
      ...this.syncPolicyPatch(),
    });
  }

  async rescanEffects(): Promise<AeEffectInfo[]> {
    const epoch = this.lifecycleEpoch;
    this.updateSnapshot({ isScanningEffects: true });

    try {
      const result = await this.runOnHost(() =>
        this.adapter.execute<Record<string, never>, AeListEffectsResult>(
          AE_METHODS.LIST_EFFECTS,
          {},
          {
            requestId: `rescan-${this.now()}`,
            clientId: "panel-ui",
            tier: "read",
          },
        ),
      );
      const effects = Array.isArray(result.effects) ? result.effects : [];
      if (epoch === this.lifecycleEpoch) {
        this.updateSnapshot({
          effects,
          isScanningEffects: false,
          lastError: null,
        });
      }
      return effects;
    } catch (err) {
      if (epoch === this.lifecycleEpoch) {
        this.updateSnapshot({
          isScanningEffects: false,
          lastError: formatErrorMessage(err),
        });
      }
      throw err;
    }
  }

  resolveApproval(requestId: string, decision: ApprovalDecision): void {
    const index = this.approvalQueue.findIndex((entry) => entry.request.requestId === requestId);
    if (index < 0) {
      return;
    }

    const [entry] = this.approvalQueue.splice(index, 1);
    if (!entry) {
      return;
    }

    this.settleApprovalEntry(entry, decision);
    this.updateSnapshot({
      pendingApproval: this.approvalQueue[0]?.request ?? null,
    });

    if (this.snapshot.pendingApproval === null && this.liveContextTimer === null) {
      this.scheduleNextLiveContextPoll(this.lifecycleEpoch);
    }
  }

  setConfirmMutations(enabled: boolean): void {
    this.server.setConfirmMutations(enabled);
    this.updateSnapshot(this.syncPolicyPatch());
  }

  setAllowDestructive(enabled: boolean): void {
    this.server.setAllowDestructive(enabled);
    this.updateSnapshot(this.syncPolicyPatch());
  }

  toggleLock(): Promise<void> {
    return this.enqueueLifecycle(async () => {
      if (this.locked || !this.running) {
        this.locked = false;
        await this.startInternal();
        return;
      }

      this.locked = true;
      await this.stopInternal();
    });
  }

  refreshLiveContext(): Promise<LiveContextSummary | null> {
    return this.refreshLiveContextInternal("manual");
  }

  async undoLast(): Promise<void> {
    await this.runOnHost(() =>
      this.adapter.execute(
        AE_METHODS.UNDO_LAST,
        {},
        {
          requestId: `undo-${this.now()}`,
          clientId: "panel-ui",
          tier: "mutate",
        },
      ),
    );
    if (this.liveContextPollMs > 0 && this.running && !this.locked) {
      this.resetLiveContextBackoff();
      if (this.canScheduleLiveContextPoll()) {
        this.stopLiveContextPoller();
        if (this.activeLiveContextToken === null) {
          void this.refreshLiveContextInternal("wake");
        }
      }
    }
  }
}
