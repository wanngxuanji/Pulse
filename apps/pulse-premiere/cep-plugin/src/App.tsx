import {
  CEP_EXTENSION_IDS,
  CepIpcPanelController,
  PulsePanelApp,
  createAdobeCepEventBus,
  type AdobeCepEventBridge,
} from "@pulse/panel-ui";
import type { AeEffectInfo, ApprovalDecision, LiveContextSummary } from "@pulse/protocol";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { PremierePanelRuntimeSnapshot } from "./panel-runtime.js";

export interface PanelRuntimeController {
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
  setVisible?(visible: boolean): void;
  startPairing(clientId: string): Promise<unknown>;
  revokeClient(clientId: string): Promise<void>;
  rescanEffects(): Promise<AeEffectInfo[]>;
  refreshLiveContext(): Promise<LiveContextSummary | null>;
  createCheckpoint(label?: string): Promise<void>;
  resolveApproval(requestId: string, decision: ApprovalDecision): void;
  setConfirmMutations(enabled: boolean): void;
  setAllowDestructive(enabled: boolean): void;
  toggleLock(): Promise<void>;
  undoLast(): Promise<void>;
  getSnapshot(): PremierePanelRuntimeSnapshot;
  subscribe(listener: () => void): () => void;
}

interface CepWindow extends Window {
  __adobe_cep__?: AdobeCepEventBridge;
}

function isCepEnvironment(): boolean {
  return typeof window !== "undefined" && "__adobe_cep__" in window;
}

function createInitialSnapshot(): PremierePanelRuntimeSnapshot {
  return {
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
    confirmMutations: false,
    allowDestructive: false,
    approveAllUntil: null,
    activePairing: null,
    lastKnownUndoStackIndex: null,
    lastError: null,
  };
}

function createPreviewController(): PanelRuntimeController {
  const listeners = new Set<() => void>();
  let snapshot = createInitialSnapshot();

  const update = (patch: Partial<PremierePanelRuntimeSnapshot>): void => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    async start() {
      return { port: 0 };
    },
    async stop() {
      return undefined;
    },
    async startPairing() {
      throw new Error("Pairing is only available inside Adobe Premiere Pro CEP 12.");
    },
    async revokeClient() {
      return undefined;
    },
    async rescanEffects() {
      return [];
    },
    async refreshLiveContext() {
      return snapshot.liveContext;
    },
    async createCheckpoint() {
      throw new Error("Snapshot is only available inside Adobe Premiere Pro CEP 12.");
    },
    resolveApproval() {
      update({ pendingApproval: null });
    },
    setConfirmMutations(enabled) {
      update({ confirmMutations: enabled });
    },
    setAllowDestructive(enabled) {
      update({ allowDestructive: enabled });
    },
    async toggleLock() {
      update({
        connectionState: snapshot.connectionState === "locked" ? "pairing_required" : "locked",
      });
    },
    async undoLast() {
      throw new Error("Undo is only available inside Adobe Premiere Pro CEP 12.");
    },
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createCepIpcController(): { controller: PanelRuntimeController; error: string | null } {
  const cep = (window as CepWindow).__adobe_cep__;
  if (!cep) {
    return {
      controller: createPreviewController(),
      error: "Adobe CEP bridge (__adobe_cep__) is unavailable.",
    };
  }

  const bus = createAdobeCepEventBus(cep, CEP_EXTENSION_IDS.premiere.panel);
  const controller = new CepIpcPanelController<PremierePanelRuntimeSnapshot>({
    app: "premiere",
    bus,
    initialSnapshot: createInitialSnapshot(),
    role: "panel",
  });
  return { controller, error: null };
}

function downloadActionLogs(snapshot: PremierePanelRuntimeSnapshot): void {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    return;
  }
  const blob = new Blob([JSON.stringify(snapshot.actionLogs, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "pulse-premiere-action-log.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export interface AppProps {
  runtime?: PanelRuntimeController;
}

export function App({ runtime: injectedRuntime }: AppProps) {
  const [state] = useState<{
    controller: PanelRuntimeController;
    isPreview: boolean;
    initError: string | null;
  }>(() => {
    if (injectedRuntime) {
      return { controller: injectedRuntime, isPreview: false, initError: null };
    }
    if (!isCepEnvironment()) {
      return { controller: createPreviewController(), isPreview: true, initError: null };
    }
    const created = createCepIpcController();
    return { controller: created.controller, isPreview: false, initError: created.error };
  });

  const [startupError, setStartupError] = useState<string | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => state.controller.subscribe(listener),
    [state.controller],
  );
  const getSnapshot = useCallback(() => state.controller.getSnapshot(), [state.controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    let active = true;
    state.controller.setVisible?.(
      typeof document === "undefined" ? true : document.visibilityState !== "hidden",
    );
    void state.controller.start().catch((err: unknown) => {
      if (active) {
        setStartupError(err instanceof Error ? err.message : String(err));
      }
    });

    const handleVisibilityChange = () => {
      state.controller.setVisible?.(document.visibilityState !== "hidden");
    };
    const handleBeforeUnload = () => {
      void state.controller.stop().catch(() => undefined);
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("beforeunload", handleBeforeUnload);
      void state.controller.stop().catch(() => undefined);
    };
  }, [state.controller]);

  const errorBanner = state.initError ?? startupError ?? snapshot.lastError;

  return (
    <div style={{ minHeight: "100vh", backgroundColor: "#0f0f10" }}>
      {state.isPreview ? (
        <div
          className="pulse-notice"
          role="status"
          style={{ borderRadius: 0, borderLeft: "none", borderRight: "none", borderTop: "none" }}
        >
          Browser preview — open inside Adobe Premiere Pro CEP 12 to start the live bridge.
        </div>
      ) : null}

      {errorBanner ? (
        <div
          className="pulse-error-box"
          role="alert"
          style={{ borderRadius: 0, borderLeft: "none", borderRight: "none", borderTop: "none" }}
        >
          {errorBanner}
        </div>
      ) : null}

      <PulsePanelApp
        app="premiere"
        connectionState={snapshot.connectionState}
        port={snapshot.port}
        connectedClients={snapshot.connectedClients}
        pairedClients={snapshot.pairedClients}
        capabilities={snapshot.capabilities}
        actionLogs={snapshot.actionLogs}
        effects={snapshot.effects}
        isScanningEffects={snapshot.isScanningEffects}
        liveContext={snapshot.liveContext}
        isRefreshingContext={snapshot.isRefreshingContext}
        onRefreshContext={async () => {
          await state.controller.refreshLiveContext();
        }}
        onQuickAction={async () => {
          await state.controller.createCheckpoint("panel");
        }}
        quickActionLabel="Snapshot"
        pendingApproval={snapshot.pendingApproval}
        confirmMutations={snapshot.confirmMutations}
        allowDestructive={snapshot.allowDestructive}
        approveAllUntil={snapshot.approveAllUntil}
        activePairing={snapshot.activePairing}
        onStartPairing={async (clientId) => {
          await state.controller.startPairing(clientId);
        }}
        onRevokeClient={(clientId) => state.controller.revokeClient(clientId)}
        onToggleConfirmMutations={(enabled) => state.controller.setConfirmMutations(enabled)}
        onToggleAllowDestructive={(enabled) => state.controller.setAllowDestructive(enabled)}
        onResolveApproval={(requestId, decision) =>
          state.controller.resolveApproval(requestId, decision)
        }
        onRescanEffects={async () => {
          await state.controller.rescanEffects();
        }}
        onUndoAction={() => state.controller.undoLast()}
        onExportLogs={() => downloadActionLogs(snapshot)}
        onToggleLock={() => {
          void state.controller.toggleLock().catch((err: unknown) => {
            setStartupError(err instanceof Error ? err.message : String(err));
          });
        }}
      />
    </div>
  );
}
