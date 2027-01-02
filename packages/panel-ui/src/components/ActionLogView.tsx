import { useEffect, useMemo, useRef, useState } from "react";
import type { ActionLogEntry, ActionLogStatus } from "@pulse/protocol";
import type { ActionLogViewProps } from "../types.js";

type StatusFilter = "all" | "success" | "blocked" | "error";

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "success", label: "Success" },
  { value: "blocked", label: "Blocked" },
  { value: "error", label: "Failed" },
];

const STATUS_DOT_CLASS: Record<ActionLogStatus, string> = {
  running: "pulse-dot--info",
  success: "pulse-dot--success",
  blocked: "pulse-dot--warning",
  error: "pulse-dot--danger",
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
  return "Action failed";
}

function formatRightMeta(entry: ActionLogEntry): { text: string; toneClass: string } {
  if (entry.status === "blocked") {
    return { text: "Blocked", toneClass: " pulse-log-right--warning" };
  }
  if (entry.status === "error") {
    return { text: "Failed", toneClass: " pulse-log-right--danger" };
  }
  if (entry.status === "running") {
    return { text: "Running", toneClass: " pulse-log-right--info" };
  }
  return { text: formatDuration(entry.durationMs), toneClass: "" };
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

  const countLabel =
    filteredEntries.length === entries.length
      ? `${entries.length}`
      : `${filteredEntries.length}/${entries.length}`;

  return (
    <section className="pulse-section" aria-label="Activity log">
      <div className="pulse-toolbar">
        <div className="pulse-toolbar-row">
          <div className="pulse-search-wrap">
            <svg
              className="pulse-search-icon"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <circle cx="7.2" cy="7.2" r="4.5" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M10.7 10.7L13.5 13.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
            <input
              type="search"
              className="pulse-input pulse-input--with-icon"
              aria-label="Search action log"
              placeholder="Search activity"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>
          {onExportLogs ? (
            <button type="button" className="pulse-btn" onClick={onExportLogs}>
              Export
            </button>
          ) : null}
        </div>

        <div className="pulse-filter-row">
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
          <span className="pulse-summary-line">{countLabel}</span>
        </div>
      </div>

      {actionError ? (
        <div className="pulse-error-box" role="alert">
          {actionError}
        </div>
      ) : null}

      {filteredEntries.length === 0 ? (
        <div className="pulse-empty">
          {entries.length === 0 ? "No activity yet" : "No matching actions"}
        </div>
      ) : (
        <ul className="pulse-sheet">
          {filteredEntries.map((entry) => {
            const isExpanded = Boolean(expandedIds[entry.id]);
            const detailsId = `pulse-log-details-${entry.id}`;
            const rightMeta = formatRightMeta(entry);

            return (
              <li key={entry.id} className="pulse-log-item">
                <button
                  type="button"
                  className="pulse-log-trigger"
                  aria-expanded={isExpanded}
                  aria-controls={detailsId}
                  onClick={() => toggleExpanded(entry.id)}
                >
                  <span className="pulse-log-dot-col" aria-hidden="true">
                    <span className={`pulse-dot ${STATUS_DOT_CLASS[entry.status]}`} />
                  </span>

                  <div className="pulse-log-body">
                    <div className="pulse-log-top">
                      <span className="pulse-log-method">{entry.method}</span>
                      <span className={`pulse-log-right pulse-mono${rightMeta.toneClass}`}>
                        {rightMeta.text}
                      </span>
                    </div>
                    <span className="pulse-log-summary">{entry.summary}</span>
                  </div>
                </button>

                {isExpanded ? (
                  <div id={detailsId} className="pulse-log-details">
                    <dl className="pulse-kv-grid">
                      <dt>Client</dt>
                      <dd className="pulse-mono">{entry.clientId}</dd>
                      <dt>Time</dt>
                      <dd className="pulse-mono">{formatStartedAt(entry.startedAt)}</dd>
                      <dt>Duration</dt>
                      <dd className="pulse-mono">{formatDuration(entry.durationMs)}</dd>
                      <dt>Tier</dt>
                      <dd>{entry.tier}</dd>
                      <dt>ID</dt>
                      <dd className="pulse-mono">{entry.id}</dd>
                      {entry.undoToken ? (
                        <>
                          <dt>Undo</dt>
                          <dd className="pulse-mono">{entry.undoToken}</dd>
                        </>
                      ) : null}
                    </dl>

                    {entry.errorCode || entry.errorMessage ? (
                      <div className="pulse-error-box">
                        {entry.errorCode ? (
                          <strong className="pulse-mono">{entry.errorCode}: </strong>
                        ) : null}
                        {entry.errorMessage ?? "Action did not complete"}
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
