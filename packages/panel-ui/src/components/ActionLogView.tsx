import { useEffect, useMemo, useRef, useState } from "react";
import type { ActionLogEntry, ActionLogStatus } from "@pulse/protocol";
import type { ActionLogViewProps } from "../types.js";

type StatusFilter = "all" | ActionLogStatus;

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "running", label: "Running" },
  { value: "success", label: "Success" },
  { value: "blocked", label: "Blocked" },
  { value: "error", label: "Error" },
];

const STATUS_BADGE_CLASS: Record<ActionLogStatus, string> = {
  running: "pulse-badge--info",
  success: "pulse-badge--success",
  blocked: "pulse-badge--warning",
  error: "pulse-badge--danger",
};

function formatDuration(durationMs: number | undefined): string {
  if (durationMs == null) {
    return "—";
  }
  if (durationMs >= 1000) {
    return `${(durationMs / 1000).toFixed(2)}s`;
  }
  return `${Number.isInteger(durationMs) ? durationMs : durationMs.toFixed(1)}ms`;
}

function formatStartedAt(startedAt: number): string {
  return new Date(startedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatActionError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Action failed.";
}

export function ActionLogView({ entries, onUndoAction, onExportLogs }: ActionLogViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const chronologicalEntries = useMemo(
    () => [...entries].sort((a, b) => a.startedAt - b.startedAt),
    [entries],
  );

  const filteredEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return chronologicalEntries.filter((entry) => {
      if (statusFilter !== "all" && entry.status !== statusFilter) {
        return false;
      }
      if (!query) {
        return true;
      }
      const haystack = [
        entry.clientId,
        entry.method,
        entry.summary,
        entry.errorCode ?? "",
        entry.errorMessage ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [chronologicalEntries, searchQuery, statusFilter]);

  function toggleExpanded(id: string) {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function handleUndoClick(entry: ActionLogEntry) {
    if (!onUndoAction) {
      return;
    }
    setActionError(null);
    void Promise.resolve()
      .then(() => onUndoAction(entry))
      .catch((error: unknown) => {
        if (isMountedRef.current) {
          setActionError(`Undo failed: ${formatActionError(error)}`);
        }
      });
  }

  return (
    <section className="pulse-section" aria-label="Activity log">
      <div className="pulse-toolbar">
        <div className="pulse-toolbar-row" style={{ flex: 1 }}>
          <input
            type="search"
            className="pulse-input"
            aria-label="Search action log"
            placeholder="Filter by client, method, summary..."
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {onExportLogs ? (
            <button type="button" className="pulse-btn pulse-btn--sm" onClick={onExportLogs}>
              Export Logs
            </button>
          ) : null}
        </div>

        <div className="pulse-filter-group" role="group" aria-label="Filter action log by status">
          {STATUS_FILTERS.map((filter) => (
            <button
              key={filter.value}
              type="button"
              className="pulse-filter-pill"
              aria-pressed={statusFilter === filter.value}
              onClick={() => setStatusFilter(filter.value)}
            >
              {filter.label}
            </button>
          ))}
        </div>
      </div>

      <div className="pulse-summary-line">
        Showing {filteredEntries.length} of {entries.length} actions
      </div>

      {actionError ? (
        <div className="pulse-error-box" role="alert">
          {actionError}
        </div>
      ) : null}

      {filteredEntries.length === 0 ? (
        <div className="pulse-empty">
          {entries.length === 0
            ? "No activity recorded yet."
            : "No actions match the current filters."}
        </div>
      ) : (
        <ul className="pulse-log-list">
          {filteredEntries.map((entry) => {
            const isExpanded = Boolean(expandedIds[entry.id]);
            const detailsId = `pulse-log-details-${entry.id}`;

            return (
              <li key={entry.id} className="pulse-log-item">
                <button
                  type="button"
                  className="pulse-log-trigger"
                  aria-expanded={isExpanded}
                  aria-controls={detailsId}
                  onClick={() => toggleExpanded(entry.id)}
                >
                  <div className="pulse-log-top">
                    <span className="pulse-log-method">{entry.method}</span>
                    <span className={`pulse-badge ${STATUS_BADGE_CLASS[entry.status]}`}>
                      {entry.status}
                    </span>
                  </div>
                  <div className="pulse-log-meta">
                    <span className="pulse-mono">{entry.clientId}</span>
                    <span>{formatDuration(entry.durationMs)}</span>
                  </div>
                  <span className="pulse-log-summary">{entry.summary}</span>
                </button>

                {isExpanded ? (
                  <div id={detailsId} className="pulse-log-details">
                    <dl className="pulse-kv-grid">
                      <dt>ID</dt>
                      <dd className="pulse-mono">{entry.id}</dd>
                      <dt>Tier</dt>
                      <dd>{entry.tier}</dd>
                      <dt>Started</dt>
                      <dd className="pulse-mono">{formatStartedAt(entry.startedAt)}</dd>
                      {entry.undoToken ? (
                        <>
                          <dt>Undo Token</dt>
                          <dd className="pulse-mono">{entry.undoToken}</dd>
                        </>
                      ) : null}
                    </dl>

                    {entry.errorCode || entry.errorMessage ? (
                      <div className="pulse-error-box">
                        {entry.errorCode ? (
                          <strong className="pulse-mono">{entry.errorCode}: </strong>
                        ) : null}
                        {entry.errorMessage ?? "Action did not complete."}
                      </div>
                    ) : null}

                    {onUndoAction && entry.status === "success" && entry.tier !== "read" ? (
                      <div>
                        <button
                          type="button"
                          className="pulse-btn pulse-btn--sm"
                          onClick={() => handleUndoClick(entry)}
                        >
                          Undo
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
