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
          <input
            type="search"
            className="pulse-input"
            aria-label="Search effects"
            placeholder="Search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          <button
            type="button"
            className="pulse-btn pulse-btn--sm"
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
            {filteredEffects.length}/{effects.length}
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
        <ul className="pulse-effect-list">
          {filteredEffects.map((effect) => (
            <li key={effect.matchName} className="pulse-effect-item">
              <span
                className={`pulse-dot ${
                  effect.isThirdParty ? "pulse-dot--success" : "pulse-dot--muted"
                }`}
                aria-hidden="true"
              />

              <div className="pulse-effect-body">
                <div className="pulse-effect-header">
                  <span className="pulse-effect-name">{effect.displayName}</span>
                  <span
                    className={`pulse-tag ${
                      effect.isThirdParty ? "pulse-tag--success" : "pulse-tag--muted"
                    }`}
                  >
                    {effect.isThirdParty ? "3rd-Party" : "Built-in"}
                  </span>
                </div>
                <span className="pulse-effect-match">{effect.matchName}</span>
                {effect.category || effect.version ? (
                  <div className="pulse-effect-meta">
                    {effect.category ? <span>{effect.category}</span> : null}
                    {effect.version ? <span className="pulse-mono">v{effect.version}</span> : null}
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
