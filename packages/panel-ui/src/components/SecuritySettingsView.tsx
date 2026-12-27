import { useEffect, useId, useRef, useState } from "react";
import type { SecuritySettingsViewProps } from "../types.js";

const CLIENT_PRESETS = ["claude-code", "codex", "antigravity"] as const;

function formatTtl(remainingMs: number): string {
  if (remainingMs <= 0) {
    return "Expired";
  }
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    return `Expires in ${minutes}m ${seconds}s`;
  }
  return `Expires in ${seconds}s`;
}

function useCountdownMs(targetTimestamp: number | null | undefined): number {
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

export function SecuritySettingsView({
  connectedClients,
  pairedClients,
  capabilities,
  confirmMutations,
  allowDestructive,
  approveAllUntil,
  activePairing,
  onStartPairing,
  onRevokeClient,
  onToggleConfirmMutations,
  onToggleAllowDestructive,
}: SecuritySettingsViewProps) {
  const [clientIdInput, setClientIdInput] = useState("claude-code");
  const [copiedKey, setCopiedKey] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const confirmId = useId();
  const destructiveId = useId();
  const clientInputId = useId();

  const pairingRemainingMs = useCountdownMs(activePairing?.expiresAt);
  const approveAllRemainingMs = useCountdownMs(approveAllUntil);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const trimmedClientId = clientIdInput.trim();
  const connectedSet = new Set(connectedClients);

  async function handleCopyKey(pairingKey: string) {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      return;
    }
    try {
      await navigator.clipboard.writeText(pairingKey);
      setCopiedKey(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      setCopiedKey(false);
    }
  }

  return (
    <section className="pulse-section" aria-label="Security settings">
      <div className="pulse-card">
        <h2 className="pulse-card-title">Safety Policy</h2>

        <label className="pulse-switch-row" htmlFor={confirmId}>
          <span className="pulse-switch-copy">
            <span className="pulse-switch-label">Confirm Mode</span>
            <span className="pulse-switch-desc">
              Require explicit approval before AI mutates the project.
            </span>
          </span>
          <span className="pulse-switch">
            <input
              id={confirmId}
              type="checkbox"
              role="switch"
              checked={confirmMutations}
              onChange={(event) => onToggleConfirmMutations(event.target.checked)}
            />
            <span className="pulse-switch-track" aria-hidden="true" />
          </span>
        </label>

        <label className="pulse-switch-row" htmlFor={destructiveId}>
          <span className="pulse-switch-copy">
            <span className="pulse-switch-label">Allow Destructive</span>
            <span className="pulse-switch-desc">
              Permit delete or overwrite calls after confirmation.
            </span>
          </span>
          <span className="pulse-switch pulse-switch--danger">
            <input
              id={destructiveId}
              type="checkbox"
              role="switch"
              checked={allowDestructive}
              onChange={(event) => onToggleAllowDestructive(event.target.checked)}
            />
            <span className="pulse-switch-track" aria-hidden="true" />
          </span>
        </label>

        {approveAllRemainingMs > 0 ? (
          <div className="pulse-notice" role="status">
            Approve All window active ({formatTtl(approveAllRemainingMs)}).
          </div>
        ) : null}
      </div>

      <div className="pulse-card">
        <h2 className="pulse-card-title">Pair New Client</h2>

        <div className="pulse-toolbar-row">
          <input
            id={clientInputId}
            type="text"
            className="pulse-input pulse-mono"
            aria-label="Client ID"
            placeholder="e.g. claude-code"
            value={clientIdInput}
            onChange={(event) => setClientIdInput(event.target.value)}
          />
          <button
            type="button"
            className="pulse-btn pulse-btn--primary"
            disabled={trimmedClientId.length === 0}
            onClick={() => {
              void onStartPairing(trimmedClientId);
            }}
          >
            Start Pairing
          </button>
        </div>

        <div className="pulse-preset-row" role="group" aria-label="Client ID presets">
          {CLIENT_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="pulse-filter-pill pulse-mono"
              aria-pressed={trimmedClientId === preset}
              onClick={() => setClientIdInput(preset)}
            >
              {preset}
            </button>
          ))}
        </div>

        {activePairing ? (
          <div className="pulse-pairing-box" role="status" aria-live="polite">
            <div className="pulse-pairing-header">
              <span className="pulse-mono">{activePairing.clientId}</span>
              <span
                className={`pulse-badge ${
                  pairingRemainingMs > 0 ? "pulse-badge--warning" : "pulse-badge--danger"
                }`}
              >
                {formatTtl(pairingRemainingMs)}
              </span>
            </div>

            <div className="pulse-pairing-pin" aria-label="Pairing PIN">
              {activePairing.pin}
            </div>

            <div className="pulse-pairing-key-row">
              <code className="pulse-pairing-key">{activePairing.pairingKey}</code>
              <button
                type="button"
                className="pulse-btn pulse-btn--sm"
                onClick={() => {
                  void handleCopyKey(activePairing.pairingKey);
                }}
              >
                {copiedKey ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="pulse-card">
        <h2 className="pulse-card-title">Paired Clients</h2>

        {pairedClients.length === 0 ? (
          <div className="pulse-empty">No paired clients yet.</div>
        ) : (
          <ul className="pulse-client-list">
            {pairedClients.map((clientId) => {
              const isConnected = connectedSet.has(clientId);
              return (
                <li key={clientId} className="pulse-client-row">
                  <div className="pulse-client-info">
                    <span className="pulse-client-name">{clientId}</span>
                    <span
                      className={`pulse-badge ${
                        isConnected ? "pulse-badge--success" : "pulse-badge--muted"
                      }`}
                    >
                      {isConnected ? "Connected" : "Paired"}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="pulse-btn pulse-btn--sm pulse-btn--danger"
                    aria-label={`Revoke ${clientId}`}
                    onClick={() => {
                      void onRevokeClient(clientId);
                    }}
                  >
                    Revoke
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {capabilities ? (
        <div className="pulse-card">
          <h2 className="pulse-card-title">Host Capabilities</h2>
          <div className="pulse-summary-line">
            Version <span className="pulse-mono">{capabilities.hostVersion}</span> · Adapter{" "}
            <span className="pulse-mono">{capabilities.adapterKind}</span>
          </div>
          <div className="pulse-cap-grid">
            <div className="pulse-cap-item">
              <span className="pulse-muted">Atomic Undo</span>
              <span
                className={`pulse-badge ${
                  capabilities.supportsAtomicUndoGroup
                    ? "pulse-badge--success"
                    : "pulse-badge--muted"
                }`}
              >
                {capabilities.supportsAtomicUndoGroup ? "Yes" : "No"}
              </span>
            </div>
            <div className="pulse-cap-item">
              <span className="pulse-muted">Frame Capture</span>
              <span
                className={`pulse-badge ${
                  capabilities.canCaptureFrame ? "pulse-badge--success" : "pulse-badge--muted"
                }`}
              >
                {capabilities.canCaptureFrame ? "Yes" : "No"}
              </span>
            </div>
            <div className="pulse-cap-item">
              <span className="pulse-muted">Effect Enum</span>
              <span
                className={`pulse-badge ${
                  capabilities.canEnumerateInstalledEffects
                    ? "pulse-badge--success"
                    : "pulse-badge--muted"
                }`}
              >
                {capabilities.canEnumerateInstalledEffects ? "Yes" : "No"}
              </span>
            </div>
            <div className="pulse-cap-item">
              <span className="pulse-muted">Snapshots</span>
              <span
                className={`pulse-badge ${
                  capabilities.supportsSequenceSnapshot
                    ? "pulse-badge--success"
                    : "pulse-badge--muted"
                }`}
              >
                {capabilities.supportsSequenceSnapshot ? "Yes" : "No"}
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
