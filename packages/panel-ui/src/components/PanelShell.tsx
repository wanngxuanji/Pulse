import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { PulseAppId } from "@pulse/protocol";
import type { ConnectionState, PanelShellProps, PanelTab } from "../types.js";

const APP_TITLES: Record<PulseAppId, string> = {
  "after-effects": "Pulse · After Effects",
  premiere: "Pulse · Premiere Pro",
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

export function PanelShell({
  app,
  connectionState,
  port,
  connectedClients,
  activeTab,
  onTabChange,
  pendingApproval,
  approveAllUntil,
  onResolveApproval,
  onToggleLock,
  activityAlertCount = 0,
  effectCount,
  children,
}: PanelShellProps) {
  const gradientId = useId();
  const approvalTitleId = useId();
  const approvalDescId = useId();
  const tabRefs = useRef<Partial<Record<PanelTab, HTMLButtonElement | null>>>({});

  const approveAllRemainingMs = useActiveCountdownMs(approveAllUntil);
  const status = CONNECTION_META[connectionState];
  const isLocked = connectionState === "locked";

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
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="24" y2="24">
                  <stop offset="0%" stopColor="#9D7BFF" />
                  <stop offset="100%" stopColor="#FF7A59" />
                </linearGradient>
              </defs>
              <rect
                x="1"
                y="1"
                width="22"
                height="22"
                rx="6"
                fill={`url(#${gradientId})`}
                fillOpacity="0.18"
                stroke={`url(#${gradientId})`}
                strokeWidth="1.5"
              />
              <path
                d="M5 12h3.2l2-4.5 3.1 9 2.2-4.5H19"
                stroke={`url(#${gradientId})`}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <h1 className="pulse-title">{APP_TITLES[app]}</h1>
          </div>

          <div className="pulse-header-actions">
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
          <span className={`pulse-status-pill pulse-status-pill--${status.tone}`} role="status">
            <span className="pulse-status-dot" aria-hidden="true" />
            {status.label}
          </span>

          <span className="pulse-endpoint">
            {port != null ? `127.0.0.1:${port}` : "Loopback"} · {connectedClients.length} connected
          </span>
        </div>

        {approveAllRemainingMs > 0 ? (
          <div className="pulse-approve-all-pill" role="status" aria-live="polite">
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
              Approval Required
            </h2>
            <span
              className={`pulse-badge ${
                pendingApproval.tier === "destructive"
                  ? "pulse-badge--danger"
                  : pendingApproval.tier === "mutate"
                    ? "pulse-badge--warning"
                    : "pulse-badge--info"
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
              className="pulse-btn pulse-btn--sm pulse-btn--success"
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
      </main>
    </div>
  );
}
