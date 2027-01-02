import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { PulseAppId } from "@pulse/protocol";
import type { ConnectionState, PanelShellProps, PanelTab } from "../types.js";
import { LiveContextBar } from "./LiveContextBar.js";

const APP_TITLES: Record<PulseAppId, string> = {
  "after-effects": "Shanying · After Effects",
  premiere: "Shanying · Premiere Pro",
};

const CONNECTION_META: Record<
  ConnectionState,
  { label: string; tone: "success" | "info" | "warning" | "danger" }
> = {
  connected: { label: "Connected · Encrypted", tone: "success" },
  listening: { label: "Listening", tone: "info" },
  locked: { label: "Locked", tone: "warning" },
  pairing_required: { label: "Pairing Required", tone: "warning" },
  error: { label: "Error", tone: "danger" },
};

const TAB_ORDER: Array<{ id: PanelTab; label: string }> = [
  { id: "activity", label: "Activity Log" },
  { id: "plugins", label: "Plugins" },
  { id: "security", label: "Security" },
];

function TabIcon({ id }: { id: PanelTab }) {
  if (id === "activity") {
    return (
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <path
          d="M2 8.5h2.5l1.7-4 2.6 7 1.8-3H14"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (id === "plugins") {
    return (
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <path
          d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle cx="6" cy="4.5" r="1.4" fill="currentColor" />
        <circle cx="10.5" cy="8" r="1.4" fill="currentColor" />
        <circle cx="7" cy="11.5" r="1.4" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M8 2l5 2v3.8c0 3-2 5.4-5 6.2-3-.8-5-3.2-5-6.2V4l5-2z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function useActiveCountdownMs(targetTimestamp: number | null | undefined): number {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (targetTimestamp == null || targetTimestamp <= Date.now()) {
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      setTick((value) => value + 1);
      if (Date.now() >= targetTimestamp) {
        window.clearInterval(intervalId);
      }
    }, 1000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [targetTimestamp]);

  if (targetTimestamp == null) {
    return 0;
  }
  return Math.max(0, targetTimestamp - Date.now());
}

type ReadinessStatus = "pass" | "warn" | "fail";
type CopyStatus = "idle" | "copied" | "failed";

/** Builds a secret-free MCP client config JSON snippet for the given Pulse host app. */
export function buildDefaultMcpConfigSnippet(app: PulseAppId): string {
  const serverKey = app === "after-effects" ? "pulse-ae" : "pulse-premiere";
  const serverEntryPath =
    app === "after-effects"
      ? "<path-to-pulse>/apps/pulse-ae/mcp-server/dist/cli.js"
      : "<path-to-pulse>/apps/pulse-premiere/mcp-server/dist/cli.js";

  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          command: "node",
          args: [serverEntryPath],
          env: {
            PULSE_CLIENT_ID: "antigravity",
          },
        },
      },
    },
    null,
    2,
  );
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand for CEP file:// webviews.
    }
  }
  return copyWithExecCommand(text);
}

export function PanelShell({
  app,
  connectionState,
  port,
  connectedClients,
  activeTab,
  onTabChange,
  pendingApproval,
  approveAllUntil,
  liveContext,
  hasActiveProject,
  lockedRefusedCount = 0,
  mcpConfigJson,
  isRefreshingContext,
  onRefreshContext,
  onQuickAction,
  quickActionLabel,
  onResolveApproval,
  onToggleLock,
  activityAlertCount = 0,
  effectCount,
  children,
}: PanelShellProps) {
  const approvalTitleId = useId();
  const approvalDescId = useId();
  const mcpModalTitleId = useId();
  const tabRefs = useRef<Partial<Record<PanelTab, HTMLButtonElement | null>>>({});
  const copyTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  const [showMcpModal, setShowMcpModal] = useState(false);
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");

  const approveAllRemainingMs = useActiveCountdownMs(approveAllUntil);
  const status = CONNECTION_META[connectionState];
  const isLocked = connectionState === "locked";
  const effectiveMcpConfigJson = mcpConfigJson ?? buildDefaultMcpConfigSnippet(app);

  const bridgeReadiness: ReadinessStatus =
    connectionState === "connected" || connectionState === "listening"
      ? "pass"
      : connectionState === "error"
        ? "fail"
        : "warn";
  const projectReadiness: ReadinessStatus =
    hasActiveProject === true || liveContext?.hasActiveTarget === true ? "pass" : "warn";
  const targetReadiness: ReadinessStatus = liveContext?.hasActiveTarget === true ? "pass" : "warn";

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!showMcpModal) {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopyStatus("idle");
      return undefined;
    }

    function handleWindowKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setShowMcpModal(false);
      }
    }

    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", handleWindowKeyDown);
    };
  }, [showMcpModal]);

  useEffect(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyStatus("idle");
  }, [effectiveMcpConfigJson]);

  async function handleCopyMcpConfig() {
    const ok = await copyTextWithFallback(effectiveMcpConfigJson);
    if (!isMountedRef.current) {
      return;
    }
    setCopyStatus(ok ? "copied" : "failed");
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (isMountedRef.current) {
        setCopyStatus("idle");
      }
      copyTimerRef.current = null;
    }, 1500);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % TAB_ORDER.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = TAB_ORDER.length - 1;
    }

    if (nextIndex !== null) {
      const target = TAB_ORDER[nextIndex];
      if (!target) return;
      event.preventDefault();
      onTabChange(target.id);
      tabRefs.current[target.id]?.focus();
    }
  }

  return (
    <div className="pulse-panel" data-app={app}>
      <header className="pulse-header">
        <div className="pulse-header-top">
          <div className="pulse-brand">
            <svg
              className="pulse-brand-mark"
              viewBox="0 0 18 18"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M9 1.2L10.9 5.6L14.5 3.5L12.4 7.1L16.8 9L12.4 10.9L14.5 14.5L10.9 12.4L9 16.8L7.1 12.4L3.5 14.5L5.6 10.9L1.2 9L5.6 7.1L3.5 3.5L7.1 5.6Z"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <path
                d="M6.8 6.8L11.2 11.2M11.2 6.8L6.8 11.2"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
              />
            </svg>
            <h1 className="pulse-title">{APP_TITLES[app]}</h1>
          </div>

          <div className="pulse-header-actions">
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--ghost"
              onClick={() => setShowMcpModal(true)}
            >
              MCP Config
            </button>
            {onToggleLock ? (
              <button
                type="button"
                className="pulse-btn pulse-btn--sm pulse-btn--ghost"
                aria-label={isLocked ? "Unlock bridge" : "Lock bridge"}
                aria-pressed={isLocked}
                onClick={onToggleLock}
              >
                {isLocked ? "Unlock" : "Lock"}
              </button>
            ) : null}
          </div>
        </div>

        <div className="pulse-header-meta">
          <div className="pulse-header-status-group">
            <span className={`pulse-status pulse-status--${status.tone}`} role="status">
              <span className="pulse-status-dot" aria-hidden="true" />
              <span>{status.label}</span>
            </span>

            {isLocked && lockedRefusedCount > 0 ? (
              <span className="pulse-refused-badge" data-testid="lock-refused-count">
                {lockedRefusedCount} refused
              </span>
            ) : null}
          </div>

          <span className="pulse-endpoint">
            {port != null ? `:${port}` : "local"} · {connectedClients.length} live
          </span>
        </div>

        <div className="pulse-readiness" role="group" aria-label="Readiness checks">
          <span
            className={`pulse-readiness-pill pulse-readiness-pill--${bridgeReadiness}`}
            data-readiness-check="bridge"
            data-status={bridgeReadiness}
          >
            <span className="pulse-readiness-dot" aria-hidden="true" />
            <span>Bridge</span>
          </span>
          <span
            className={`pulse-readiness-pill pulse-readiness-pill--${projectReadiness}`}
            data-readiness-check="project"
            data-status={projectReadiness}
          >
            <span className="pulse-readiness-dot" aria-hidden="true" />
            <span>Project</span>
          </span>
          <span
            className={`pulse-readiness-pill pulse-readiness-pill--${targetReadiness}`}
            data-readiness-check="target"
            data-status={targetReadiness}
          >
            <span className="pulse-readiness-dot" aria-hidden="true" />
            <span>Active Target</span>
          </span>
        </div>

        {approveAllRemainingMs > 0 ? (
          <div className="pulse-approve-all-pill" aria-live="off">
            Approve All active · {formatCountdown(approveAllRemainingMs)}
          </div>
        ) : null}
      </header>

      {pendingApproval ? (
        <section
          className={`pulse-approval-banner${
            pendingApproval.tier === "destructive" ? " pulse-approval-banner--destructive" : ""
          }`}
          role="alertdialog"
          aria-labelledby={approvalTitleId}
          aria-describedby={approvalDescId}
        >
          <div className="pulse-approval-header">
            <h2 id={approvalTitleId} className="pulse-approval-title">
              Approval required
            </h2>
            <span
              className={`pulse-tag ${
                pendingApproval.tier === "destructive"
                  ? "pulse-tag--danger"
                  : pendingApproval.tier === "mutate"
                    ? "pulse-tag--warning"
                    : "pulse-tag--info"
              }`}
            >
              {pendingApproval.tier}
            </span>
          </div>

          <div className="pulse-approval-meta">
            <span className="pulse-mono">{pendingApproval.clientId}</span>
            <span aria-hidden="true">·</span>
            <span className="pulse-mono">{pendingApproval.method}</span>
          </div>

          <p id={approvalDescId} className="pulse-approval-summary">
            {pendingApproval.summary}
          </p>

          {pendingApproval.paramsPreview ? (
            <pre className="pulse-approval-preview">{pendingApproval.paramsPreview}</pre>
          ) : null}

          <div className="pulse-approval-actions">
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--primary"
              onClick={() => onResolveApproval(pendingApproval.requestId, "approve")}
            >
              Approve
            </button>
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--warning"
              onClick={() => onResolveApproval(pendingApproval.requestId, "approve_5m")}
            >
              Approve All (5m)
            </button>
            <button
              type="button"
              className="pulse-btn pulse-btn--sm pulse-btn--danger"
              onClick={() => onResolveApproval(pendingApproval.requestId, "reject")}
            >
              Reject
            </button>
          </div>
        </section>
      ) : null}

      {liveContext !== undefined || onRefreshContext || onQuickAction ? (
        <LiveContextBar
          app={app}
          context={liveContext ?? null}
          isRefreshing={isRefreshingContext}
          onRefresh={onRefreshContext}
          onQuickAction={onQuickAction}
          quickActionLabel={quickActionLabel}
        />
      ) : null}

      <nav className="pulse-tabs" role="tablist" aria-label="Pulse panel sections">
        {TAB_ORDER.map((tab, index) => {
          const isSelected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={(node) => {
                tabRefs.current[tab.id] = node;
              }}
              id={`pulse-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={`pulse-tabpanel-${tab.id}`}
              tabIndex={isSelected ? 0 : -1}
              className="pulse-tab"
              onClick={() => onTabChange(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <TabIcon id={tab.id} />
              <span className="pulse-tab-label">{tab.label}</span>
              {tab.id === "activity" && activityAlertCount > 0 ? (
                <span className="pulse-tab-count pulse-tab-count--alert">{activityAlertCount}</span>
              ) : null}
              {tab.id === "plugins" && effectCount != null && effectCount > 0 ? (
                <span className="pulse-tab-count">{effectCount}</span>
              ) : null}
            </button>
          );
        })}
      </nav>

      <main
        id={`pulse-tabpanel-${activeTab}`}
        className="pulse-tabpanel"
        role="tabpanel"
        aria-labelledby={`pulse-tab-${activeTab}`}
      >
        {children}
      </main>

      {showMcpModal ? (
        <div
          className="pulse-modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setShowMcpModal(false);
            }
          }}
        >
          <div
            className="pulse-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={mcpModalTitleId}
          >
            <div className="pulse-modal-header">
              <h2 id={mcpModalTitleId} className="pulse-modal-title">
                MCP Client Config
              </h2>
            </div>

            <pre className="pulse-modal-code">{effectiveMcpConfigJson}</pre>

            <div className="pulse-modal-actions">
              <button
                type="button"
                className="pulse-btn pulse-btn--sm pulse-btn--primary"
                onClick={() => {
                  void handleCopyMcpConfig();
                }}
              >
                {copyStatus === "copied"
                  ? "Copied"
                  : copyStatus === "failed"
                    ? "Copy failed"
                    : "Copy JSON"}
              </button>
              <button
                type="button"
                className="pulse-btn pulse-btn--sm pulse-btn--ghost"
                onClick={() => setShowMcpModal(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
