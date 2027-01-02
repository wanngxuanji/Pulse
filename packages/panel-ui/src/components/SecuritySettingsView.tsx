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

function formatPin(pin: string): string {
  const clean = pin.trim();
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return clean;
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

function formatActionError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Action failed";
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand for CEP file:// webviews.
    }
  }
  return copyWithExecCommand(text);
}

type CopyStatus = "idle" | "copied" | "failed";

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
  const [copyState, setCopyState] = useState<{ key: string | null; status: CopyStatus }>({
    key: null,
    status: "idle",
  });
  const [securityError, setSecurityError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  const confirmId = useId();
  const destructiveId = useId();
  const clientInputId = useId();

  const activePairingKey = activePairing?.pairingKey ?? null;
  const pairingRemainingMs = useCountdownMs(activePairing?.expiresAt);
  const approveAllRemainingMs = useCountdownMs(approveAllUntil);
  const copyStatus: CopyStatus = copyState.key === activePairingKey ? copyState.status : "idle";

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [activePairingKey]);

  const trimmedClientId = clientIdInput.trim();
  const connectedSet = new Set(connectedClients);

  function handleStartPairingClick() {
    if (trimmedClientId.length === 0) {
      return;
    }
    setSecurityError(null);
    void Promise.resolve()
      .then(() => onStartPairing(trimmedClientId))
      .catch((error: unknown) => {
        if (isMountedRef.current) {
          setSecurityError(`Pairing failed: ${formatActionError(error)}`);
        }
      });
  }

  function handleRevokeClick(clientId: string) {
    setSecurityError(null);
    void Promise.resolve()
      .then(() => onRevokeClient(clientId))
      .catch((error: unknown) => {
        if (isMountedRef.current) {
          setSecurityError(`Revoke failed: ${formatActionError(error)}`);
        }
      });
  }

  async function handleCopyKey(pairingKey: string) {
    const ok = await copyTextWithFallback(pairingKey);
    if (!isMountedRef.current) {
      return;
    }
    setCopyState({ key: pairingKey, status: ok ? "copied" : "failed" });
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      if (isMountedRef.current) {
        setCopyState((prev) =>
          prev.key === pairingKey ? { key: pairingKey, status: "idle" } : prev,
        );
      }
      copyTimerRef.current = null;
    }, 1500);
  }

  return (
    <section className="pulse-section" aria-label="Security settings">
      <div className="pulse-sheet">
        <label className="pulse-switch-row" htmlFor={confirmId}>
          <span className="pulse-switch-copy">
            <span className="pulse-switch-label">Confirm before edit</span>
            <span className="pulse-switch-desc">Ask approval before changing project</span>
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
            <span className="pulse-switch-label">Allow destructive</span>
            <span className="pulse-switch-desc">Allow deletes after confirmation</span>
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
      </div>

      {approveAllRemainingMs > 0 ? (
        <div className="pulse-notice" aria-live="off">
          Approve All window active ({formatTtl(approveAllRemainingMs)})
        </div>
      ) : null}

      <div className="pulse-section-block">
        <h2 className="pulse-section-label">Pair new client</h2>
        <div className="pulse-card">
          <div className="pulse-toolbar-row">
            <input
              id={clientInputId}
              type="text"
              className="pulse-input pulse-input--recessed pulse-mono"
              aria-label="Client ID"
              placeholder="claude-code"
              value={clientIdInput}
              onChange={(event) => setClientIdInput(event.target.value)}
            />
            <button
              type="button"
              className="pulse-btn pulse-btn--primary"
              disabled={trimmedClientId.length === 0}
              onClick={handleStartPairingClick}
            >
              Pair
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

          {securityError ? (
            <div className="pulse-error-box" role="alert">
              {securityError}
            </div>
          ) : null}

          {activePairing ? (
            <div className="pulse-pairing-box" aria-live="off">
              <div className="pulse-pairing-header">
                <span className="pulse-mono">PIN · {activePairing.clientId}</span>
                <span
                  className={
                    pairingRemainingMs > 0
                      ? "pulse-log-right pulse-log-right--warning pulse-mono"
                      : "pulse-log-right pulse-log-right--danger pulse-mono"
                  }
                  role={pairingRemainingMs <= 0 ? "status" : undefined}
                >
                  {formatTtl(pairingRemainingMs)}
                </span>
              </div>

              <div className="pulse-pairing-pin" aria-label="Pairing PIN">
                {formatPin(activePairing.pin)}
              </div>

              <div className="pulse-pairing-key-row">
                <code className="pulse-pairing-key">{activePairing.pairingKey}</code>
                <button
                  type="button"
                  className="pulse-link-btn"
                  onClick={() => {
                    void handleCopyKey(activePairing.pairingKey);
                  }}
                >
                  {copyStatus === "copied"
                    ? "Copied"
                    : copyStatus === "failed"
                      ? "Copy failed"
                      : "Copy key"}
                </button>
              </div>

              {copyStatus === "copied" ? (
                <span className="pulse-summary-line" role="status">
                  Key copied
                </span>
              ) : null}
              {copyStatus === "failed" ? (
                <span className="pulse-error-box" role="status">
                  Copy failed, select and copy manually
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="pulse-section-block">
        <h2 className="pulse-section-label">Paired clients</h2>
        {pairedClients.length === 0 ? (
          <div className="pulse-empty">No paired clients</div>
        ) : (
          <ul className="pulse-sheet">
            {pairedClients.map((clientId) => {
              const isConnected = connectedSet.has(clientId);
              return (
                <li key={clientId} className="pulse-client-row">
                  <div className="pulse-client-info">
                    <span
                      className={`pulse-dot ${
                        isConnected ? "pulse-dot--accent" : "pulse-dot--muted"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="pulse-client-name">{clientId}</span>
                  </div>
                  <button
                    type="button"
                    className="pulse-btn pulse-btn--text-danger"
                    aria-label={`Revoke ${clientId}`}
                    onClick={() => handleRevokeClick(clientId)}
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
        <div className="pulse-summary-line">
          Host {capabilities.hostVersion} · {capabilities.adapterKind}
        </div>
      ) : null}
    </section>
  );
}
