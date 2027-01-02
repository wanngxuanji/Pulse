import { useEffect, useRef, useState } from "react";
import type { LiveContextSummary, PulseAppId } from "@pulse/protocol";
import type { LiveContextBarProps } from "../types.js";

function formatTargetLabel(
  app: PulseAppId,
  context: LiveContextSummary | null,
): {
  label: string;
  active: boolean;
} {
  const rawName = context?.hasActiveTarget ? context.targetName?.trim() : "";
  if (rawName && rawName.length > 0) {
    return { label: rawName, active: true };
  }
  return {
    label: app === "premiere" ? "No active sequence" : "No active composition",
    active: false,
  };
}

function formatSelectionSummary(app: PulseAppId, context: LiveContextSummary | null): string {
  if (!context || !context.hasActiveTarget || context.selectionCount <= 0) {
    return app === "premiere" ? "No clip selected" : "No layer selected";
  }

  const labels = context.selectionLabels
    .map((label) => label.trim())
    .filter((label) => label.length > 0);

  if (labels.length === 0) {
    return `${context.selectionCount} selected`;
  }

  const visible = labels.slice(0, 3);
  const remaining = Math.max(0, context.selectionCount - visible.length);
  const labelText = remaining > 0 ? `${visible.join(", ")} +${remaining}` : visible.join(", ");
  return `${context.selectionCount} selected · ${labelText}`;
}

function formatActionError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Action failed";
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M13 8a5 5 0 11-1.2-3.2M13 3v2.5h-2.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function QuickActionIcon({ label }: { label: string }) {
  if (/undo/i.test(label)) {
    return (
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <path
          d="M4.5 6.5H10a3 3 0 010 6H7M4.5 6.5L7 4M4.5 6.5L7 9"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M4.5 2.5h7a1 1 0 011 1v10L8 10.75 3.5 13.5v-10a1 1 0 011-1z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LiveContextBar({
  app,
  context,
  isRefreshing = false,
  onRefresh,
  onQuickAction,
  quickActionLabel,
}: LiveContextBarProps) {
  const [refreshPending, setRefreshPending] = useState(false);
  const [quickActionPending, setQuickActionPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const target = formatTargetLabel(app, context);
  const rawTimecode = context?.hasActiveTarget ? context.timecode?.trim() : "";
  const timecode = rawTimecode && rawTimecode.length > 0 ? rawTimecode : "--:--:--:--";
  const selectionSummary = formatSelectionSummary(app, context);
  const refreshBusy = isRefreshing || refreshPending;
  const resolvedQuickLabel = quickActionLabel?.trim() || "Quick action";

  function handleRefreshClick() {
    if (!onRefresh || refreshBusy) {
      return;
    }
    setActionError(null);
    setRefreshPending(true);
    void Promise.resolve()
      .then(() => onRefresh())
      .catch((error: unknown) => {
        if (isMountedRef.current) {
          setActionError(`Refresh failed: ${formatActionError(error)}`);
        }
      })
      .finally(() => {
        if (isMountedRef.current) {
          setRefreshPending(false);
        }
      });
  }

  function handleQuickActionClick() {
    if (!onQuickAction || quickActionPending) {
      return;
    }
    setActionError(null);
    setQuickActionPending(true);
    void Promise.resolve()
      .then(() => onQuickAction())
      .catch((error: unknown) => {
        if (isMountedRef.current) {
          setActionError(`${resolvedQuickLabel} failed: ${formatActionError(error)}`);
        }
      })
      .finally(() => {
        if (isMountedRef.current) {
          setQuickActionPending(false);
        }
      });
  }

  return (
    <section className="pulse-context-bar" aria-label="Live context">
      <div className="pulse-context-row">
        <span
          className={`pulse-context-name${target.active ? "" : " pulse-context-name--empty"}`}
          title={target.label}
        >
          {target.label}
        </span>

        <span className="pulse-context-timecode pulse-mono">{timecode}</span>
      </div>

      <div className="pulse-context-row">
        <span className="pulse-context-selection" title={selectionSummary}>
          {selectionSummary}
        </span>

        {onRefresh || onQuickAction ? (
          <div className="pulse-context-actions">
            {onRefresh ? (
              <button
                type="button"
                className="pulse-icon-btn pulse-icon-btn--bare"
                aria-label="Refresh"
                title="Refresh"
                disabled={refreshBusy}
                onClick={handleRefreshClick}
              >
                <RefreshIcon />
              </button>
            ) : null}

            {onQuickAction ? (
              <button
                type="button"
                className="pulse-icon-btn pulse-icon-btn--bare"
                aria-label={resolvedQuickLabel}
                title={resolvedQuickLabel}
                disabled={quickActionPending}
                onClick={handleQuickActionClick}
              >
                <QuickActionIcon label={resolvedQuickLabel} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {actionError ? (
        <div className="pulse-error-box" role="alert">
          {actionError}
        </div>
      ) : null}
    </section>
  );
}
