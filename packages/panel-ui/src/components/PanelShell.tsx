import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { PulseAppId } from "@pulse/protocol";
import type { ConnectionState, PanelShellProps, PanelTab } from "../types.js";
import { LiveContextBar } from "./LiveContextBar.js";

const CONNECTION_META: Record<
  ConnectionState,
  { label: string; tone: "success" | "info" | "warning" | "danger" }
> = {
  connected: { label: "Connected", tone: "success" },
  listening: { label: "Listening", tone: "info" },
  locked: { label: "Locked", tone: "warning" },
  pairing_required: { label: "Pair required", tone: "warning" },
  error: { label: "Error", tone: "danger" },
};

const TAB_ORDER: Array<{ id: PanelTab; label: string }> = [
  { id: "activity", label: "Activity" },
  { id: "plugins", label: "Plugins" },
  { id: "security", label: "Security" },
];

function LockIcon({ locked }: { locked: boolean }) {
  if (locked) {
    return (
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <rect
          x="3.5"
          y="7"
          width="9"
          height="6.5"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path
          d="M5.5 7V5a2.5 2.5 0 015 0v2"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M5.5 7V5a2.5 2.5 0 014.8-1"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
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

type CopyStatus = "idle" | "copied" | "failed";

/** Builds a secret-free MCP client config JSON snippet for the given host app. */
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
  lockedRefusedCount = 0,
  mcpConfigJson,
  isRefreshingContext = false,
  onRefreshContext,
  onQuickAction,
  quickActionLabel,
  onResolveApproval,
  onToggleLock,
  activityAlertCount = 0,
  effectCount,
  children,
}: PanelShellProps) {
  const tabRefs = useRef<Record<PanelTab, HTMLButtonElement | null>>({
    activity: null,
    plugins: null,
    security: null,
  });
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");
  const copyTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  const approvalTitleId = useId();
  const approvalDescId = useId();
  const mcpModalTitleId = useId();

  const approveAllRemainingMs = useActiveCountdownMs(approveAllUntil);
  const status = CONNECTION_META[connectionState];
  const isLocked = connectionState === "locked";
  const effectiveMcpConfigJson = mcpConfigJson ?? buildDefaultMcpConfigSnippet(app);
  const showContextBar =
    activeTab !== "security" &&
    (liveContext !== undefined || onRefreshContext != null || onQuickAction != null);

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
                strokeWidth="1.35"
                strokeLinejoin="round"
              />
              <path
                d="M6.8 6.8L11.2 11.2M11.2 6.8L6.8 11.2"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
              />
            </svg>
            <h1 className="pulse-title">Shanying</h1>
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

          <div className="pulse-header-actions">
            {onToggleLock ? (
              <button
                type="button"
                className={`pulse-icon-btn${isLocked ? " pulse-icon-btn--locked" : ""}`}
                aria-label={isLocked ? "Unlock bridge" : "Lock bridge"}
                aria-pressed={isLocked}
                title={isLocked ? "Unlock bridge" : "Lock bridge"}
                onClick={onToggleLock}
              >
                <LockIcon locked={isLocked} />
              </button>
            ) : null}
          </div>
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

      {showContextBar ? (
        <LiveContextBar
          app={app}
          context={liveContext ?? null}
          isRefreshing={isRefreshingContext}
          onRefresh={onRefreshContext}
          onQuickAction={onQuickAction}
          quickActionLabel={quickActionLabel}
        />
      ) : null}

      <nav className="pulse-tabs" role="tablist" aria-label="Shanying panel sections">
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
              <span>{tab.label}</span>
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

        {activeTab === "security" ? (
          <footer className="pulse-footer-meta">
            <span className="pulse-mono">
              {port != null ? `:${port}` : "local"} · {connectedClients.length} live
            </span>
            <button type="button" className="pulse-link-btn" onClick={() => setShowMcpModal(true)}>
              Copy MCP config
            </button>
          </footer>
        ) : null}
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
