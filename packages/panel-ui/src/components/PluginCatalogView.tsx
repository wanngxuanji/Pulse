import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { PluginCatalogViewProps } from "../types.js";

function formatActionError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Action failed.";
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
      <div className="pulse-hero-card">
        <div className="pulse-hero-copy">
          <span className="pulse-hero-metric">TOTAL EFFECTS: {effects.length}</span>
        </div>

        <div className="pulse-hero-controls">
          <label className="pulse-switch-inline" htmlFor={toggleId}>
            <span>3rd-party only</span>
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
          </label>
        </div>
      </div>

      <div className="pulse-toolbar">
        <div className="pulse-toolbar-row" style={{ flex: 1 }}>
          <input
            type="search"
            className="pulse-input"
            aria-label="Search effects"
            placeholder="Search name, matchName, category..."
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          <button
            type="button"
            className="pulse-btn pulse-btn--sm pulse-btn--primary"
            disabled={isScanningEffects}
            onClick={handleRescan}
          >
            {isScanningEffects ? "Scanning..." : "Rescan"}
          </button>
        </div>
      </div>

      {capabilities && !capabilities.canEnumerateInstalledEffects ? (
        <div className="pulse-notice" role="status">
          This host adapter does not support automatic effect enumeration.
        </div>
      ) : null}

      {scanError ? (
        <div className="pulse-error-box" role="alert">
          {scanError}
        </div>
      ) : null}

      <div className="pulse-section-divider">
        <span>Host Effects Manager</span>
        <span className="pulse-summary-line">
          {filteredEffects.length} of {effects.length} effects
        </span>
      </div>

      {filteredEffects.length === 0 ? (
        <div className="pulse-empty">
          {effects.length === 0
            ? "No effects discovered yet. Click Rescan to query the host."
            : "No effects match the current search or filter."}
        </div>
      ) : (
        <ul className="pulse-effect-list">
          {filteredEffects.map((effect) => (
            <li
              key={effect.matchName}
              className={`pulse-effect-item${
                effect.isThirdParty ? " pulse-effect-item--third-party" : ""
              }`}
            >
              <span
                className={`pulse-led-box ${
                  effect.isThirdParty ? "pulse-led-box--success" : "pulse-led-box--muted"
                }`}
                aria-hidden="true"
              >
                {effect.isThirdParty ? (
                  <svg viewBox="0 0 12 12" fill="none" focusable="false">
                    <path
                      d="M2.2 6.3l2.5 2.5 5.1-5.4"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  <svg viewBox="0 0 12 12" fill="none" focusable="false">
                    <circle cx="6" cy="6" r="2" fill="currentColor" />
                  </svg>
                )}
              </span>

              <div className="pulse-effect-body">
                <div className="pulse-effect-header">
                  <span className="pulse-effect-name">{effect.displayName}</span>
                  <span
                    className={`pulse-badge ${
                      effect.isThirdParty ? "pulse-badge--accent" : "pulse-badge--muted"
                    }`}
                  >
                    {effect.isThirdParty ? "3rd-Party" : "Built-in"}
                  </span>
                </div>
                <span className="pulse-effect-match">{effect.matchName}</span>
                <div className="pulse-effect-meta">
                  {effect.category ? <span>{effect.category}</span> : null}
                  {effect.version ? <span className="pulse-mono">v{effect.version}</span> : null}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
