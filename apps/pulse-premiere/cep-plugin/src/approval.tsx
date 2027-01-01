import {
  CEP_EXTENSION_IDS,
  CepIpcPanelController,
  createAdobeCepEventBus,
  type AdobeCepEventBridge,
  type CepEventBus,
} from "@pulse/panel-ui";
import type { ApprovalDecision } from "@pulse/protocol";
import {
  StrictMode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createRoot } from "react-dom/client";
import type { PremierePanelRuntimeSnapshot } from "./panel-runtime.js";

interface CepWindow extends Window {
  __adobe_cep__?: AdobeCepEventBridge;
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

function createFallbackBus(): CepEventBus {
  return {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => undefined,
    closeExtension: () => {
      if (typeof window !== "undefined") {
        window.close();
      }
    },
  };
}

export function PremiereApprovalApp() {
  const titleId = useId();
  const descId = useId();
  const seenApprovalRef = useRef(false);

  const [state] = useState(() => {
    const cep = typeof window !== "undefined" ? (window as CepWindow).__adobe_cep__ : undefined;
    const bus = cep
      ? createAdobeCepEventBus(cep, CEP_EXTENSION_IDS.premiere.approval)
      : createFallbackBus();
    const controller = new CepIpcPanelController<PremierePanelRuntimeSnapshot>({
      app: "premiere",
      bus,
      initialSnapshot: createInitialSnapshot(),
      role: "approval",
    });
    return { bus, controller };
  });

  const subscribe = useCallback(
    (listener: () => void) => state.controller.subscribe(listener),
    [state.controller],
  );
  const getSnapshot = useCallback(() => state.controller.getSnapshot(), [state.controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    void state.controller.start().catch(() => undefined);
    const handleUnload = () => {
      void state.controller.stop().catch(() => undefined);
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      void state.controller.stop().catch(() => undefined);
    };
  }, [state.controller]);

  useEffect(() => {
    if (snapshot.pendingApproval !== null) {
      seenApprovalRef.current = true;
      return;
    }
    if (seenApprovalRef.current) {
      state.bus.closeExtension?.();
    }
  }, [snapshot.pendingApproval, state.bus]);

  const handleDecision = useCallback(
    (decision: ApprovalDecision) => {
      const pending = snapshot.pendingApproval;
      if (!pending) {
        state.bus.closeExtension?.();
        return;
      }
      state.controller.resolveApproval(pending.requestId, decision);
    },
    [snapshot.pendingApproval, state.bus, state.controller],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (snapshot.pendingApproval) {
          handleDecision("reject");
        } else {
          state.bus.closeExtension?.();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleDecision, snapshot.pendingApproval, state.bus]);

  const pending = snapshot.pendingApproval;

  return (
    <div className="pulse-panel" data-app="premiere">
      <header className="pulse-header">
        <div className="pulse-header-top">
          <div className="pulse-brand">
            <h1 className="pulse-title">Pulse · Premiere Pro</h1>
          </div>
          <span className="pulse-tag pulse-tag--warning">Confirm Mode</span>
        </div>
      </header>

      {pending ? (
        <section
          className={`pulse-approval-banner${
            pending.tier === "destructive" ? " pulse-approval-banner--destructive" : ""
          }`}
          role="alertdialog"
          aria-labelledby={titleId}
          aria-describedby={descId}
        >
          <div className="pulse-approval-header">
            <h2 id={titleId} className="pulse-approval-title">
              Approval required
            </h2>
            <span
              className={`pulse-tag ${
                pending.tier === "destructive"
                  ? "pulse-tag--danger"
                  : pending.tier === "mutate"
                    ? "pulse-tag--warning"
                    : "pulse-tag--info"
              }`}
            >
              {pending.tier}
            </span>
          </div>

          <div className="pulse-approval-meta">
            <span className="pulse-mono">{pending.clientId}</span>
            <span aria-hidden="true">·</span>
            <span className="pulse-mono">{pending.method}</span>
          </div>

          <p id={descId} className="pulse-approval-summary">
            {pending.summary}
          </p>

          {pending.paramsPreview ? (
            <pre className="pulse-approval-preview">{pending.paramsPreview}</pre>
          ) : null}

          <div className="pulse-approval-actions">
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--primary"
              onClick={() => handleDecision("approve")}
            >
              Approve
            </button>
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--warning"
              onClick={() => handleDecision("approve_5m")}
            >
              Approve All (5m)
            </button>
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--danger"
              onClick={() => handleDecision("reject")}
            >
              Reject
            </button>
          </div>
        </section>
      ) : (
        <section className="pulse-card" role="status">
          <p className="pulse-approval-summary">No pending approval request.</p>
          <div className="pulse-approval-actions">
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--ghost"
              onClick={() => state.bus.closeExtension?.()}
            >
              Dismiss
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PremiereApprovalApp />
    </StrictMode>,
  );
}
