import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { PluginCatalogViewProps } from "../types.js";

function formatActionError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Action failed";
}

export function PluginCatalogView({
  effects,
  capabilities,
  isScanningEffects = false,
  onRescanEffects,
}: PluginCatalogViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [thirdPartyOnly, setThirdPartyOnly] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const isMountedRef = useRef(true);
  const toggleId = useId();

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  function handleRescan() {
    setScanError(null);
    void Promise.resolve()
      .then(() => onRescanEffects())
      .catch((error: unknown) => {
        if (isMountedRef.current) {
          setScanError(`Rescan failed: ${formatActionError(error)}`);
        }
      });
  }

  const filteredEffects = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return effects.filter((effect) => {
      if (thirdPartyOnly && !effect.isThirdParty) {
        return false;
      }
      if (!query) {
        return true;
      }
      const haystack = [effect.displayName, effect.matchName, effect.category]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [effects, searchQuery, thirdPartyOnly]);

  return (
    <section className="pulse-section" aria-label="Installed plugins and effects">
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
              aria-label="Search effects"
              placeholder="Search plugins"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>
          <button
            type="button"
            className="pulse-btn"
            disabled={isScanningEffects}
            onClick={handleRescan}
          >
            {isScanningEffects ? "Scanning..." : "Rescan"}
          </button>
        </div>

        <div className="pulse-filter-row">
          <label className="pulse-switch-inline" htmlFor={toggleId}>
            <span className="pulse-switch">
              <input
                id={toggleId}
                type="checkbox"
                role="switch"
                checked={thirdPartyOnly}
                onChange={(event) => setThirdPartyOnly(event.target.checked)}
              />
              <span className="pulse-switch-track" aria-hidden="true" />
            </span>
            <span>3rd-party only</span>
          </label>
          <span className="pulse-summary-line">
            {filteredEffects.length} / {effects.length}
          </span>
        </div>
      </div>

      {capabilities && !capabilities.canEnumerateInstalledEffects ? (
        <div className="pulse-notice" role="status">
          This host adapter does not support automatic effect enumeration
        </div>
      ) : null}

      {scanError ? (
        <div className="pulse-error-box" role="alert">
          {scanError}
        </div>
      ) : null}

      {filteredEffects.length === 0 ? (
        <div className="pulse-empty">
          {effects.length === 0 ? "No effects discovered yet" : "No matching effects"}
        </div>
      ) : (
        <ul className="pulse-sheet">
          {filteredEffects.map((effect) => {
            const metaParts = [effect.matchName, effect.category].filter(Boolean);
            const rightLabel = effect.isThirdParty
              ? effect.version
                ? `v${effect.version}`
                : "3rd-party"
              : "Built-in";

            return (
              <li key={effect.matchName} className="pulse-effect-item">
                <span className="pulse-log-dot-col" aria-hidden="true">
                  <span
                    className={`pulse-dot ${
                      effect.isThirdParty ? "pulse-dot--accent" : "pulse-dot--muted"
                    }`}
                  />
                </span>

                <div className="pulse-effect-body">
                  <div className="pulse-effect-header">
                    <span className="pulse-effect-name">{effect.displayName}</span>
                    <span className="pulse-log-right pulse-mono">{rightLabel}</span>
                  </div>
                  <span className="pulse-effect-meta">{metaParts.join(" · ")}</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
