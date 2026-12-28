import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { PulseAppId } from "@pulse/protocol";
import type { ConnectionState, PanelShellProps, PanelTab } from "../types.js";
import { LiveContextBar } from "./LiveContextBar.js";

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
              viewBox="0 0 18 18"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M1.5 9.5h3.2l2-4.8 3.1 8.6 2.2-3.8h4.5"
                stroke="currentColor"
                strokeWidth="1.6"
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
          <span className={`pulse-status pulse-status--${status.tone}`} role="status">
            <span className="pulse-status-dot" aria-hidden="true" />
            <span>{status.label}</span>
          </span>

          <span className="pulse-endpoint">
            {port != null ? `:${port}` : "local"} · {connectedClients.length} live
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
    </div>
  );
}
