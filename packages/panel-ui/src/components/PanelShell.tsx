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

function TabIcon({ id }: { id: PanelTab }) {
  if (id === "activity") {
    return (
      <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
        <path
          d="M2.5 10.5h3.2l2.1-5.2 3.1 9.4 2.3-4.2h4.3"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (id === "plugins") {
    return (
      <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
        <path
          d="M4 5.5h12M4 10h12M4 14.5h12"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="7.5" cy="5.5" r="1.8" fill="currentColor" />
        <circle cx="13" cy="10" r="1.8" fill="currentColor" />
        <circle cx="8.5" cy="14.5" r="1.8" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M10 2.6l6 2.5v4.6c0 3.7-2.5 6.8-6 7.8-3.5-1-6-4.1-6-7.8V5.1l6-2.5z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M7.6 10.1l1.7 1.7 3.3-3.4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LockIcon({ locked }: { locked: boolean }) {
  return locked ? (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.2 7V5.2a2.8 2.8 0 115.6 0V7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.2 7V5.2a2.8 2.8 0 015.2-1.4"
        stroke="currentColor"
        strokeWidth="1.5"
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
    <div className="pulse-panel" data-app={app} data-connection-tone={status.tone}>
      <div className="pulse-top-notch-wrap">
        <span className={`pulse-status-pill pulse-status-pill--${status.tone}`} role="status">
          <span className="pulse-status-dot" aria-hidden="true" />
          <span>{status.label}</span>
          <span className="pulse-status-signal" aria-hidden="true">
            <span className="pulse-status-signal-bar" style={{ height: "4px" }} />
            <span className="pulse-status-signal-bar" style={{ height: "6px" }} />
            <span className="pulse-status-signal-bar" style={{ height: "8px" }} />
          </span>
        </span>
      </div>

      <header className="pulse-header">
        <div className="pulse-header-top">
          <div className="pulse-brand">
            <svg
              className="pulse-brand-mark"
              viewBox="0 0 28 28"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="28" y2="28">
                  <stop offset="0%" stopColor="#00FF55" />
                  <stop offset="100%" stopColor="#00D1FF" />
                </linearGradient>
              </defs>
              <rect
                x="1"
                y="1"
                width="26"
                height="26"
                rx="7"
                fill={`url(#${gradientId})`}
                fillOpacity="0.12"
                stroke={`url(#${gradientId})`}
                strokeWidth="1.4"
              />
              <path
                d="M5.5 14h4l2.3-5.4 3.6 10.8 2.6-5.4h4.5"
                stroke={`url(#${gradientId})`}
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <div className="pulse-brand-copy">
              <h1 className="pulse-title">{APP_TITLES[app]}</h1>
              <span className="pulse-endpoint">
                {port != null ? `127.0.0.1:${port}` : "Loopback"} · {connectedClients.length}{" "}
                connected
              </span>
            </div>
          </div>

          <div className="pulse-header-actions">
            {onToggleLock ? (
              <button
                type="button"
                className="pulse-lock-btn"
                aria-label={isLocked ? "Unlock bridge" : "Lock bridge"}
                aria-pressed={isLocked}
                onClick={onToggleLock}
              >
                <LockIcon locked={isLocked} />
                <span>{isLocked ? "Unlock" : "Lock"}</span>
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

      <footer className="pulse-dock" aria-label="Pulse bridge telemetry">
        <div className="pulse-dock-group">
          <span className="pulse-dock-tag pulse-dock-tag--accent">AES-256-GCM</span>
          <span className="pulse-dock-divider" aria-hidden="true" />
          <span className="pulse-dock-tag">
            {app === "after-effects" ? "CEP 12 · AE" : "CEP 12 · PR"}
          </span>
        </div>

        <div className="pulse-dock-group">
          {TAB_ORDER.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className="pulse-dock-icon"
              data-active={activeTab === tab.id ? "true" : "false"}
              aria-label={`Jump to ${tab.label}`}
              onClick={() => onTabChange(tab.id)}
            >
              <TabIcon id={tab.id} />
            </button>
          ))}
        </div>
      </footer>
    </div>
  );
}
