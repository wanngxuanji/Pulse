import type { ActivePairingDisplay, ConnectionState } from "@pulse/panel-ui";
import {
  PREMIERE_METHODS,
  PulseError,
  type ActionLogEntry,
  type AeEffectInfo,
  type ApprovalDecision,
  type ApprovalRequest,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type PermissionTier,
  type PremiereAssetKind,
  type PremiereInstalledAsset,
  type PremiereListInstalledAssetsResult,
} from "@pulse/protocol";
import {
  DEFAULT_PORTS,
  PulsePanelServer,
  createPairingBundle,
  type SecretStore,
} from "@pulse/security";
import { resolvePremiereMethodTier } from "./premiere-host-adapter.js";

const APP_ID = "premiere" as const;
const DEFAULT_MAX_ACTION_LOGS = 500;

const PREMIERE_ASSET_CATEGORIES: Record<PremiereAssetKind, string> = {
  video_effect: "Video Effects",
  audio_effect: "Audio Effects",
  video_transition: "Video Transitions",
  audio_transition: "Audio Transitions",
  mogrt: "Graphics Templates (.mogrt)",
  lut: "Lumetri LUTs",
  preset: "Presets (.prfpset · read-only)",
};

function projectAssetsToEffectInfo(assets: PremiereInstalledAsset[]): AeEffectInfo[] {
  const seenKeys = new Map<string, number>();
  return assets.map((asset) => {
    const baseKey = asset.path
      ? `${asset.kind}:${asset.path}:${asset.name}`
      : `${asset.kind}:${asset.matchName ?? asset.name}`;
    const count = (seenKeys.get(baseKey) ?? 0) + 1;
    seenKeys.set(baseKey, count);
    const matchName = count === 1 ? baseKey : `${baseKey}#${count}`;
    const isThirdParty =
      asset.source === "filesystem" && !(asset.path && /[\\/]Program Files[\\/]/i.test(asset.path));

    return {
      displayName: asset.name,
      matchName,
      category: PREMIERE_ASSET_CATEGORIES[asset.kind],
      version: "",
      isThirdParty,
    };
  });
}

export interface PremierePanelRuntimeOptions {
  adapter: HostAdapter;
  secretStore: SecretStore;
  port?: number;
  discoveryFilePath?: string;
  approvalTimeoutMs?: number;
  maxActionLogs?: number;
  now?: () => number;
}

export interface PremierePanelRuntimeSnapshot {
  connectionState: ConnectionState;
  port: number | null;
  connectedClients: string[];
  pairedClients: string[];
  capabilities: HostCapabilities | null;
  actionLogs: ActionLogEntry[];
  effects: AeEffectInfo[];
  isScanningEffects: boolean;
  pendingApproval: ApprovalRequest | null;
  confirmMutations: boolean;
  allowDestructive: boolean;
  approveAllUntil: number | null;
  activePairing: ActivePairingDisplay | null;
  lastKnownUndoStackIndex: number | null;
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

function extractUndoStackIndex(result: unknown): number | null {
  if (typeof result !== "object" || result === null) {
    return null;
  }
  const record = result as Record<string, unknown>;
  const candidate =
    "currentUndoStackIndex" in record ? record.currentUndoStackIndex : record.undoStackIndex;
  if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0) {
    return candidate;
  }
  return null;
}

/**
 * Coordinates the Premiere Pro `PulsePanelServer` (`127.0.0.1:19421`), DPAPI/injected
 * secret store, pairing lifecycle, Confirm Mode approval queue, guarded undo stack
 * tracking, and immutable UI snapshots for React.
 */
export class PremierePanelRuntime {
  private readonly adapter: HostAdapter;
  private readonly secretStore: SecretStore;
  private readonly server: PulsePanelServer;
  private readonly maxActionLogs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<() => void>();
  private readonly approvalQueue: DeferredApproval[] = [];

  private unsubscribeLogs: (() => void) | null = null;
  private unsubscribeClients: (() => void) | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private lifecycleEpoch = 0;
  private running = false;
  private locked = false;
  private lastKnownUndoStackIndex: number | null = null;
  private snapshot: PremierePanelRuntimeSnapshot;

  constructor(options: PremierePanelRuntimeOptions) {
    this.adapter = options.adapter;
    this.secretStore = options.secretStore;
    this.maxActionLogs = normalizeMaxActionLogs(options.maxActionLogs);
    this.now = options.now ?? (() => Date.now());

    const observedAdapter: HostAdapter = {
      getCapabilities: () => this.adapter.getCapabilities(),
      execute: async <TParams, TResult>(
        method: string,
        params: TParams,
        ctx: ExecutionContext,
      ): Promise<TResult> => {
        const result = await this.adapter.execute<TParams, TResult>(method, params, ctx);
        this.observeUndoStackIndex(result);
        return result;
      },
    };

    const adapterWithResolver = this.adapter as HostAdapter & {
      resolveMethodTier?: (method: string, params?: unknown) => PermissionTier;
    };

    this.server = new PulsePanelServer({
      app: APP_ID,
      adapter: observedAdapter,
      secretStore: this.secretStore,
      port: options.port ?? DEFAULT_PORTS.premiere,
      discoveryFilePath: options.discoveryFilePath,
      approvalTimeoutMs: options.approvalTimeoutMs,
      approvalGate: (request) => this.enqueueApproval(request),
      resolveMethodTier: (method, params) =>
        typeof adapterWithResolver.resolveMethodTier === "function"
          ? adapterWithResolver.resolveMethodTier(method, params)
          : resolvePremiereMethodTier(method, params),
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
      pendingApproval: null,
      confirmMutations: policy.confirmMutations,
      allowDestructive: policy.allowDestructive,
      approveAllUntil: policy.approveAllUntil,
      activePairing: null,
      lastKnownUndoStackIndex: null,
      lastError: null,
    };
  }

  readonly getSnapshot = (): PremierePanelRuntimeSnapshot => {
    return this.snapshot;
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private updateSnapshot(patch: Partial<PremierePanelRuntimeSnapshot>): void {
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

  private observeUndoStackIndex(result: unknown): number | null {
    const index = extractUndoStackIndex(result);
    if (index !== null) {
      this.lastKnownUndoStackIndex = index;
      if (this.snapshot.lastKnownUndoStackIndex !== index) {
        this.updateSnapshot({ lastKnownUndoStackIndex: index });
      }
    }
    return index;
  }

  private syncPolicyPatch(): Pick<
    PremierePanelRuntimeSnapshot,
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
        this.unsubscribeLogs?.();
        this.unsubscribeLogs = null;
        this.unsubscribeClients?.();
        this.unsubscribeClients = null;
        this.running = false;
        this.updateSnapshot({
          connectionState: "error",
          port: null,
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
      effects: [],
      isScanningEffects: false,
      lastError,
      ...this.syncPolicyPatch(),
    });

    return { port };
  }

  stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.stopInternal());
  }

  private async stopInternal(): Promise<void> {
    this.lifecycleEpoch += 1;
    this.running = false;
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

  /**
   * Enumerates Premiere Pro QE effects/transitions plus local `.mogrt` templates, Lumetri LUTs,
   * and read-only `.prfpset` presets and projects them onto `AeEffectInfo[]` for the Plugins tab.
   */
  async rescanEffects(): Promise<AeEffectInfo[]> {
    const epoch = this.lifecycleEpoch;
    this.updateSnapshot({ isScanningEffects: true });

    try {
      const result = await this.runOnHost(() =>
        this.adapter.execute<Record<string, never>, PremiereListInstalledAssetsResult>(
          PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
          {},
          {
            requestId: `rescan-${this.now()}`,
            clientId: "panel-ui",
            tier: "read",
          },
        ),
      );
      const rawAssets = Array.isArray(result?.assets) ? result.assets : [];
      const effects = projectAssetsToEffectInfo(rawAssets);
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

  async undoLast(): Promise<void> {
    await this.runOnHost(async () => {
      let expectedUndoStackIndex = this.lastKnownUndoStackIndex;

      try {
        const timeline = await this.adapter.execute<Record<string, never>, unknown>(
          PREMIERE_METHODS.GET_TIMELINE_STATE,
          {},
          {
            requestId: `undo-state-${this.now()}`,
            clientId: "panel-ui",
            tier: "read",
          },
        );
        const freshIndex = this.observeUndoStackIndex(timeline);
        if (freshIndex !== null) {
          expectedUndoStackIndex = freshIndex;
        }
      } catch {
        // Fall back to lastKnownUndoStackIndex if timeline state query fails.
      }

      if (expectedUndoStackIndex === null) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          "Cannot undo: Premiere Pro undoStackIndex is unavailable (open a sequence or run a timeline/health query first)",
        );
      }

      const undoResult = await this.adapter.execute<
        { action: "undo"; steps: number; expectedUndoStackIndex: number },
        unknown
      >(
        PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
        {
          action: "undo",
          steps: 1,
          expectedUndoStackIndex,
        },
        {
          requestId: `undo-${this.now()}`,
          clientId: "panel-ui",
          tier: "destructive",
        },
      );
      this.observeUndoStackIndex(undoResult);
    });
  }
}
