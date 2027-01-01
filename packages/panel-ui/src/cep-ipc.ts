import type {
  ActionLogEntry,
  AeEffectInfo,
  ApprovalDecision,
  ApprovalRequest,
  HostCapabilities,
  LiveContextSummary,
  PulseAppId,
} from "@pulse/protocol";
import type { ActivePairingDisplay, ConnectionState } from "./types.js";

export const CEP_EXTENSION_IDS = {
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
} as const;

export interface CepIpcEventTypes {
  command: string;
  response: string;
  state: string;
  presence: string;
}

export function getCepIpcEventTypes(app: PulseAppId): CepIpcEventTypes {
  const prefix = app === "after-effects" ? "com.pulse.ae.ipc" : "com.pulse.premiere.ipc";
  return {
    command: `${prefix}.command`,
    response: `${prefix}.response`,
    state: `${prefix}.state`,
    presence: `${prefix}.presence`,
  };
}

export interface CepIpcEventLike {
  type: string;
  scope?: string;
  appId?: string;
  extensionId?: string;
  data?: unknown;
}

export interface CepEventBus {
  addEventListener(type: string, listener: (event: CepIpcEventLike) => void): void;
  removeEventListener(type: string, listener: (event: CepIpcEventLike) => void): void;
  dispatchEvent(event: CepIpcEventLike): void;
  requestOpenExtension?(extensionId: string, params?: string): void;
  closeExtension?(): void;
}

export interface AdobeCepEventBridge {
  addEventListener(type: string, listener: (event: CepIpcEventLike) => void): void;
  removeEventListener(type: string, listener: (event: CepIpcEventLike) => void): void;
  dispatchEvent(event: unknown): void;
  requestOpenExtension?(extensionId: string, params?: string): void;
  closeExtension?(): void;
  getHostEnvironment?(): string;
}

type NativeCSEventConstructor = new (
  type: string,
  scope: string,
  appId: string,
  extensionId: string,
) => {
  type: string;
  scope: string;
  appId: string;
  extensionId: string;
  data: string;
};

function resolveHostAppId(cepBridge: AdobeCepEventBridge): string {
  if (typeof cepBridge.getHostEnvironment !== "function") {
    return "";
  }
  try {
    const raw = cepBridge.getHostEnvironment();
    if (typeof raw === "string" && raw.length > 0) {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && typeof parsed.appId === "string") {
        return parsed.appId;
      }
    }
  } catch {
    // Fallback to empty appId when host environment JSON is unavailable.
  }
  return "";
}

/**
 * Wraps `window.__adobe_cep__` as a typed `CepEventBus` that serializes event payloads
 * to JSON strings with `APPLICATION` scope for Adobe CEP 12 (Chrome 99) cross-extension IPC.
 */
export function createAdobeCepEventBus(
  cepBridge: AdobeCepEventBridge,
  extensionId: string,
): CepEventBus {
  const defaultAppId = resolveHostAppId(cepBridge);

  return {
    addEventListener(type, listener) {
      cepBridge.addEventListener(type, listener);
    },
    removeEventListener(type, listener) {
      cepBridge.removeEventListener(type, listener);
    },
    dispatchEvent(event) {
      const scope = event.scope ?? "APPLICATION";
      const appId = event.appId ?? defaultAppId;
      const extId = event.extensionId ?? extensionId;
      const dataStr =
        typeof event.data === "string" ? event.data : JSON.stringify(event.data ?? null);

      const maybeNative = (globalThis as { CSEvent?: unknown }).CSEvent;
      if (typeof maybeNative === "function") {
        const Ctor = maybeNative as NativeCSEventConstructor;
        const nativeEvt = new Ctor(event.type, scope, appId, extId);
        nativeEvt.data = dataStr;
        cepBridge.dispatchEvent(nativeEvt);
        return;
      }

      cepBridge.dispatchEvent({
        type: event.type,
        scope,
        appId,
        extensionId: extId,
        data: dataStr,
      });
    },
    requestOpenExtension:
      typeof cepBridge.requestOpenExtension === "function"
        ? (targetExtensionId: string, params = "") => {
            cepBridge.requestOpenExtension?.(targetExtensionId, params);
          }
        : undefined,
    closeExtension:
      typeof cepBridge.closeExtension === "function"
        ? () => {
            cepBridge.closeExtension?.();
          }
        : undefined,
  };
}

export interface KeepAliveBaseSnapshot {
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

export interface KeepAliveRuntimeLike<
  TSnapshot extends KeepAliveBaseSnapshot = KeepAliveBaseSnapshot,
> {
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
  startPairing(clientId: string): Promise<unknown>;
  revokeClient(clientId: string): Promise<void>;
  rescanEffects(): Promise<AeEffectInfo[]>;
  refreshLiveContext(): Promise<LiveContextSummary | null>;
  createCheckpoint?(label?: string): Promise<void>;
  resolveApproval(requestId: string, decision: ApprovalDecision): void;
  setConfirmMutations(enabled: boolean): void;
  setAllowDestructive(enabled: boolean): void;
  toggleLock(): Promise<void>;
  undoLast(): Promise<void>;
  getSnapshot(): TSnapshot;
  subscribe(listener: () => void): () => void;
}

export interface KeepAliveIpcHostOptions<TSnapshot extends KeepAliveBaseSnapshot> {
  app: PulseAppId;
  runtime: KeepAliveRuntimeLike<TSnapshot>;
  bus: CepEventBus;
  approvalExtensionId?: string;
}

export interface CepIpcPanelControllerOptions<TSnapshot extends KeepAliveBaseSnapshot> {
  app: PulseAppId;
  bus: CepEventBus;
  initialSnapshot: TSnapshot;
  panelId?: string;
  role?: "panel" | "approval";
  commandTimeoutMs?: number;
}

interface PendingIpcCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const INITIAL_SYNC_RETRY_MS = 300;
const VALID_APPROVAL_DECISIONS = new Set<string>(["approve", "approve_5m", "reject"]);
const VALID_CONNECTION_STATES = new Set<string>([
  "listening",
  "connected",
  "locked",
  "pairing_required",
  "error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidSnapshotShape(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.connectionState === "string" &&
    VALID_CONNECTION_STATES.has(value.connectionState) &&
    "pendingApproval" in value &&
    Array.isArray(value.connectedClients)
  );
}

function parseEventPayload(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    if (raw.trim().length === 0) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(raw) ? raw : null;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return String(err);
}

function safeDispatch(bus: CepEventBus, type: string, payload: unknown): void {
  try {
    bus.dispatchEvent({
      type,
      scope: "APPLICATION",
      data: JSON.stringify(payload),
    });
  } catch {
    // Isolate CEP dispatch errors so host/client state transitions remain stable.
  }
}

/**
 * Runs inside the hidden `1x1` `<Type>Custom</Type>` keep-alive extension (`com.pulse.<app>.keepalive`).
 * Sole owner of the host runtime & `PulsePanelServer`; relays snapshots and commands over `CSEvent` IPC,
 * tracks visible Panel presence, and conditionally pops the `Modeless` approval window when hidden.
 */
export class KeepAliveIpcHost<TSnapshot extends KeepAliveBaseSnapshot = KeepAliveBaseSnapshot> {
  private readonly app: PulseAppId;
  private readonly runtime: KeepAliveRuntimeLike<TSnapshot>;
  private readonly bus: CepEventBus;
  private readonly approvalExtensionId: string;
  private readonly events: CepIpcEventTypes;
  private readonly panelVisibility = new Map<string, boolean>();

  private started = false;
  private unsubscribeRuntime: (() => void) | null = null;
  private lastPoppedApprovalId: string | null = null;

  constructor(options: KeepAliveIpcHostOptions<TSnapshot>) {
    this.app = options.app;
    this.runtime = options.runtime;
    this.bus = options.bus;
    this.approvalExtensionId =
      options.approvalExtensionId ?? CEP_EXTENSION_IDS[options.app].approval;
    this.events = getCepIpcEventTypes(options.app);
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.bus.addEventListener(this.events.command, this.handleCommandEvent);
    this.bus.addEventListener(this.events.presence, this.handlePresenceEvent);
    this.unsubscribeRuntime = this.runtime.subscribe(this.handleSnapshotUpdate);
    this.handleSnapshotUpdate();
  }

  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.unsubscribeRuntime?.();
    this.unsubscribeRuntime = null;
    this.bus.removeEventListener(this.events.command, this.handleCommandEvent);
    this.bus.removeEventListener(this.events.presence, this.handlePresenceEvent);
    this.panelVisibility.clear();
    this.lastPoppedApprovalId = null;
  }

  isAnyPanelVisible(): boolean {
    for (const visible of this.panelVisibility.values()) {
      if (visible) {
        return true;
      }
    }
    return false;
  }

  private readonly handleSnapshotUpdate = (): void => {
    if (!this.started) {
      return;
    }
    const snapshot = this.runtime.getSnapshot();
    this.broadcastState(snapshot);

    const pending = snapshot.pendingApproval;
    if (pending === null) {
      this.lastPoppedApprovalId = null;
      return;
    }

    if (!this.isAnyPanelVisible() && this.lastPoppedApprovalId !== pending.requestId) {
      this.lastPoppedApprovalId = pending.requestId;
      try {
        this.bus.requestOpenExtension?.(this.approvalExtensionId, "");
      } catch {
        // Isolate CEP extension-open failures so runtime processing never crashes.
      }
    }
  };

  private broadcastState(snapshot: TSnapshot): void {
    safeDispatch(this.bus, this.events.state, {
      app: this.app,
      snapshot,
    });
  }

  private sendResponse(
    requestId: string,
    body: { ok: true; result?: unknown } | { ok: false; error: string },
  ): void {
    safeDispatch(this.bus, this.events.response, {
      app: this.app,
      requestId,
      ...body,
    });
  }

  private readonly handlePresenceEvent = (event: CepIpcEventLike): void => {
    if (!this.started) {
      return;
    }
    const payload = parseEventPayload(event?.data);
    if (payload === null || payload.app !== this.app) {
      return;
    }
    const panelId = payload.panelId;
    const visible = payload.visible;
    if (
      typeof panelId !== "string" ||
      panelId.trim().length === 0 ||
      typeof visible !== "boolean"
    ) {
      return;
    }
    if (visible) {
      this.panelVisibility.set(panelId, true);
    } else {
      this.panelVisibility.delete(panelId);
    }
  };

  private readonly handleCommandEvent = (event: CepIpcEventLike): void => {
    if (!this.started) {
      return;
    }
    const payload = parseEventPayload(event?.data);
    if (payload === null || payload.app !== this.app) {
      return;
    }
    const requestId = payload.requestId;
    if (typeof requestId !== "string" || requestId.length === 0) {
      return;
    }
    const command = payload.command;
    if (typeof command !== "string" || command.length === 0) {
      this.sendResponse(requestId, { ok: false, error: "Invalid IPC command" });
      return;
    }
    const args = isRecord(payload.args) ? payload.args : {};
    void this.executeCommand(requestId, command, args);
  };

  private async executeCommand(
    requestId: string,
    command: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    try {
      let result: unknown;
      switch (command) {
        case "sync_state": {
          const snapshot = this.runtime.getSnapshot();
          this.broadcastState(snapshot);
          result = snapshot;
          break;
        }
        case "startPairing": {
          const clientId = args.clientId;
          if (typeof clientId !== "string" || clientId.trim().length === 0) {
            throw new Error("startPairing requires a non-empty clientId");
          }
          result = await this.runtime.startPairing(clientId);
          break;
        }
        case "revokeClient": {
          const clientId = args.clientId;
          if (typeof clientId !== "string" || clientId.trim().length === 0) {
            throw new Error("revokeClient requires a non-empty clientId");
          }
          await this.runtime.revokeClient(clientId);
          result = undefined;
          break;
        }
        case "rescanEffects": {
          result = await this.runtime.rescanEffects();
          break;
        }
        case "refreshLiveContext": {
          result = await this.runtime.refreshLiveContext();
          break;
        }
        case "createCheckpoint": {
          if (typeof this.runtime.createCheckpoint !== "function") {
            throw new Error(`createCheckpoint is not supported for app '${this.app}'`);
          }
          const label = args.label;
          if (label !== undefined && typeof label !== "string") {
            throw new Error("createCheckpoint label must be a string when provided");
          }
          await this.runtime.createCheckpoint(label);
          result = undefined;
          break;
        }
        case "resolveApproval": {
          const approvalRequestId = args.requestId;
          const decision = args.decision;
          if (typeof approvalRequestId !== "string" || approvalRequestId.length === 0) {
            throw new Error("resolveApproval requires a non-empty requestId");
          }
          if (typeof decision !== "string" || !VALID_APPROVAL_DECISIONS.has(decision)) {
            throw new Error("resolveApproval requires a valid decision");
          }
          this.runtime.resolveApproval(approvalRequestId, decision as ApprovalDecision);
          result = undefined;
          break;
        }
        case "setConfirmMutations": {
          if (typeof args.enabled !== "boolean") {
            throw new Error("setConfirmMutations requires a boolean enabled flag");
          }
          this.runtime.setConfirmMutations(args.enabled);
          result = undefined;
          break;
        }
        case "setAllowDestructive": {
          if (typeof args.enabled !== "boolean") {
            throw new Error("setAllowDestructive requires a boolean enabled flag");
          }
          this.runtime.setAllowDestructive(args.enabled);
          result = undefined;
          break;
        }
        case "toggleLock": {
          await this.runtime.toggleLock();
          result = undefined;
          break;
        }
        case "undoLast": {
          await this.runtime.undoLast();
          result = undefined;
          break;
        }
        default: {
          this.sendResponse(requestId, {
            ok: false,
            error: `Unknown IPC command: ${command}`,
          });
          return;
        }
      }

      this.sendResponse(requestId, { ok: true, ...(result !== undefined ? { result } : {}) });
    } catch (err) {
      this.sendResponse(requestId, {
        ok: false,
        error: formatErrorMessage(err),
      });
    }
  }
}

/**
 * UI-side controller used by both `<Type>Panel</Type>` (`index.html`) and `<Type>Modeless</Type>`
 * (`approval.html`). Never binds TCP ports, reads secrets, or executes `evalScript`; communicates
 * strictly with `KeepAliveIpcHost` over `CSEvent` IPC.
 */
export class CepIpcPanelController<
  TSnapshot extends KeepAliveBaseSnapshot = KeepAliveBaseSnapshot,
> {
  private readonly app: PulseAppId;
  private readonly bus: CepEventBus;
  private readonly events: CepIpcEventTypes;
  private readonly panelId: string;
  private readonly role: "panel" | "approval";
  private readonly commandTimeoutMs: number;
  private readonly listeners = new Set<() => void>();
  private readonly pendingCommands = new Map<string, PendingIpcCommand>();

  private snapshot: TSnapshot;
  private started = false;
  private hydrated = false;
  private visible = true;
  private requestSeq = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: CepIpcPanelControllerOptions<TSnapshot>) {
    this.app = options.app;
    this.bus = options.bus;
    this.snapshot = options.initialSnapshot;
    this.role = options.role ?? "panel";
    this.panelId =
      options.panelId ??
      `${this.role}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.commandTimeoutMs =
      typeof options.commandTimeoutMs === "number" && options.commandTimeoutMs > 0
        ? options.commandTimeoutMs
        : DEFAULT_COMMAND_TIMEOUT_MS;
    this.events = getCepIpcEventTypes(options.app);
  }

  readonly getSnapshot = (): TSnapshot => {
    return this.snapshot;
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  async start(): Promise<{ port: number }> {
    if (this.started) {
      return { port: this.snapshot.port ?? 0 };
    }
    this.started = true;
    this.hydrated = false;

    this.bus.addEventListener(this.events.state, this.handleStateEvent);
    this.bus.addEventListener(this.events.response, this.handleResponseEvent);

    try {
      this.bus.requestOpenExtension?.(CEP_EXTENSION_IDS[this.app].keepalive, "");
    } catch {
      // Non-fatal if keepalive is already open or host refuses duplicate open.
    }

    if (this.role === "panel") {
      this.announcePresence(this.visible);
    }

    this.triggerSyncState();

    if (this.started && !this.hydrated) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (this.started && !this.hydrated) {
          if (this.role === "panel") {
            this.announcePresence(this.visible);
          }
          this.triggerSyncState();
        }
      }, INITIAL_SYNC_RETRY_MS);
    }

    return { port: this.snapshot.port ?? 0 };
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.clearRetryTimer();

    if (this.role === "panel") {
      this.announcePresence(false);
    }

    this.bus.removeEventListener(this.events.state, this.handleStateEvent);
    this.bus.removeEventListener(this.events.response, this.handleResponseEvent);

    const stopError = new Error("CEP IPC controller stopped");
    for (const [requestId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(requestId);
      pending.reject(stopError);
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (this.started && this.role === "panel") {
      this.announcePresence(visible);
    }
  }

  startPairing(clientId: string): Promise<unknown> {
    return this.sendCommand("startPairing", { clientId });
  }

  async revokeClient(clientId: string): Promise<void> {
    await this.sendCommand<void>("revokeClient", { clientId });
  }

  rescanEffects(): Promise<AeEffectInfo[]> {
    return this.sendCommand<AeEffectInfo[]>("rescanEffects");
  }

  refreshLiveContext(): Promise<LiveContextSummary | null> {
    return this.sendCommand<LiveContextSummary | null>("refreshLiveContext");
  }

  async createCheckpoint(label?: string): Promise<void> {
    await this.sendCommand<void>("createCheckpoint", label !== undefined ? { label } : {});
  }

  resolveApproval(requestId: string, decision: ApprovalDecision): void {
    void this.sendCommand<void>("resolveApproval", { requestId, decision }).catch(() => undefined);
  }

  setConfirmMutations(enabled: boolean): void {
    void this.sendCommand<void>("setConfirmMutations", { enabled }).catch(() => undefined);
  }

  setAllowDestructive(enabled: boolean): void {
    void this.sendCommand<void>("setAllowDestructive", { enabled }).catch(() => undefined);
  }

  async toggleLock(): Promise<void> {
    await this.sendCommand<void>("toggleLock");
  }

  async undoLast(): Promise<void> {
    await this.sendCommand<void>("undoLast");
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private announcePresence(visible: boolean): void {
    safeDispatch(this.bus, this.events.presence, {
      app: this.app,
      panelId: this.panelId,
      visible,
    });
  }

  private applySnapshot(nextSnapshot: TSnapshot): void {
    const wasHydrated = this.hydrated;
    this.hydrated = true;
    this.clearRetryTimer();
    this.snapshot = nextSnapshot;
    if (!wasHydrated && this.role === "panel") {
      this.announcePresence(this.visible);
    }
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate React/subscriber errors from IPC state updates.
      }
    }
  }

  private triggerSyncState(): void {
    void this.sendCommand<unknown>("sync_state")
      .then((result) => {
        if (this.started && !this.hydrated && isValidSnapshotShape(result)) {
          this.applySnapshot(result as unknown as TSnapshot);
        }
      })
      .catch(() => undefined);
  }

  private sendCommand<TResult>(command: string, args?: Record<string, unknown>): Promise<TResult> {
    if (!this.started) {
      return Promise.reject(new Error("CEP IPC controller is not started"));
    }

    const requestId = `${this.panelId}-req-${++this.requestSeq}`;
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(requestId);
        reject(new Error(`IPC command '${command}' timed out after ${this.commandTimeoutMs}ms`));
      }, this.commandTimeoutMs);

      this.pendingCommands.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        this.bus.dispatchEvent({
          type: this.events.command,
          scope: "APPLICATION",
          data: JSON.stringify({
            app: this.app,
            requestId,
            command,
            ...(args !== undefined ? { args } : {}),
          }),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCommands.delete(requestId);
        reject(err instanceof Error ? err : new Error(formatErrorMessage(err)));
      }
    });
  }

  private readonly handleStateEvent = (event: CepIpcEventLike): void => {
    if (!this.started) {
      return;
    }
    const payload = parseEventPayload(event?.data);
    if (payload === null || payload.app !== this.app || !isValidSnapshotShape(payload.snapshot)) {
      return;
    }
    this.applySnapshot(payload.snapshot as unknown as TSnapshot);
  };

  private readonly handleResponseEvent = (event: CepIpcEventLike): void => {
    if (!this.started) {
      return;
    }
    const payload = parseEventPayload(event?.data);
    if (payload === null || payload.app !== this.app || typeof payload.requestId !== "string") {
      return;
    }
    const pending = this.pendingCommands.get(payload.requestId);
    if (!pending) {
      return;
    }
    this.pendingCommands.delete(payload.requestId);
    clearTimeout(pending.timer);

    if (payload.ok === true) {
      pending.resolve(payload.result);
    } else {
      const errorMessage =
        typeof payload.error === "string" && payload.error.trim().length > 0
          ? payload.error
          : "CEP IPC command failed";
      pending.reject(new Error(errorMessage));
    }
  };
}
