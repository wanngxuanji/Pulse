import type { ActionLogEntry, ApprovalDecision, UxpPanelStateSnapshot } from "@pulse/protocol";
import { loadPremiereUxpApi } from "./premiere-uxp-api.js";
import { PremiereUxpHostAdapter } from "./premiere-uxp-host-adapter.js";
import { UxpPanelClient } from "./uxp-panel-client.js";

const STORAGE_KEY = "pulse.uxp.bridgeConfig.v1";
const DEFAULT_BRIDGE_PORT = 19423;

interface SavedBridgeConfig {
  bridgePort: number;
  bridgeSecret: string;
}

interface UxpElementLike {
  textContent: string | null;
  className: string;
  innerHTML: string;
  style: { display?: string };
  dataset?: Record<string, string | undefined>;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  appendChild(child: UxpElementLike): UxpElementLike;
  setAttribute(name: string, value: string): void;
}

interface UxpInputLike extends UxpElementLike {
  value: string;
  checked: boolean;
  disabled: boolean;
}

interface UxpDocumentLike {
  getElementById(id: string): UxpElementLike | null;
  createElement(tag: string): UxpElementLike;
  readyState?: string;
  addEventListener(type: string, listener: () => void): void;
}

interface UxpStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface UxpFileEntryLike {
  read(options?: { format?: unknown }): Promise<string>;
}

interface UxpModuleLike {
  storage?: {
    localFileSystem?: {
      getFileForOpening(options?: { types?: string[] }): Promise<UxpFileEntryLike | null>;
    };
    formats?: {
      utf8?: unknown;
    };
  };
}

function getDocument(): UxpDocumentLike | null {
  const doc = (globalThis as { document?: unknown }).document;
  if (typeof doc === "object" && doc !== null && "getElementById" in doc) {
    return doc as UxpDocumentLike;
  }
  return null;
}

function getStorage(): UxpStorageLike | null {
  const storage = (globalThis as { localStorage?: unknown }).localStorage;
  if (typeof storage === "object" && storage !== null && "getItem" in storage) {
    return storage as UxpStorageLike;
  }
  return null;
}

declare const require: ((moduleId: string) => unknown) | undefined;

function loadUxpModule(): UxpModuleLike | null {
  const globalReq = (globalThis as { require?: unknown }).require;
  const candidates: Array<(moduleId: string) => unknown> = [];
  if (typeof require === "function") {
    candidates.push(require);
  }
  if (typeof globalReq === "function") {
    const fn = globalReq as (moduleId: string) => unknown;
    if (!candidates.includes(fn)) {
      candidates.push(fn);
    }
  }

  for (const req of candidates) {
    try {
      const mod = req("uxp");
      if (typeof mod === "object" && mod !== null) {
        return mod as UxpModuleLike;
      }
    } catch {
      // Try fallback require candidate.
    }
  }
  return null;
}

function readSavedConfig(): SavedBridgeConfig | null {
  const storage = getStorage();
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<SavedBridgeConfig>;
    if (
      typeof parsed.bridgePort === "number" &&
      Number.isInteger(parsed.bridgePort) &&
      parsed.bridgePort >= 1 &&
      parsed.bridgePort <= 65535 &&
      typeof parsed.bridgeSecret === "string" &&
      parsed.bridgeSecret.length >= 32
    ) {
      return {
        bridgePort: parsed.bridgePort,
        bridgeSecret: parsed.bridgeSecret,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function saveConfig(config: SavedBridgeConfig): void {
  const storage = getStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore quota/storage errors in restricted sandboxes.
  }
}

function formatDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "";
  }
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function createTextEl(
  doc: UxpDocumentLike,
  tag: string,
  className: string,
  text: string,
): UxpElementLike {
  const el = doc.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

class PulseUxpPanelController {
  private readonly doc: UxpDocumentLike;
  private client: UxpPanelClient | null = null;
  private snapshot: UxpPanelStateSnapshot | null = null;
  private localError: string | null = null;
  private bridgeConnected = false;

  constructor(doc: UxpDocumentLike) {
    this.doc = doc;
  }

  init(): void {
    this.bindEvents();

    const saved = readSavedConfig();
    const portInput = this.getInput("bridge-port-input");
    const secretInput = this.getInput("bridge-secret-input");
    if (portInput) {
      portInput.value = String(saved?.bridgePort ?? DEFAULT_BRIDGE_PORT);
    }
    if (secretInput && saved) {
      secretInput.value = saved.bridgeSecret;
    }

    this.render();

    if (saved) {
      void this.connectWithConfig(saved);
    }
  }

  private getEl(id: string): UxpElementLike | null {
    return this.doc.getElementById(id);
  }

  private getInput(id: string): UxpInputLike | null {
    return this.doc.getElementById(id) as UxpInputLike | null;
  }

  private bindEvents(): void {
    this.getEl("btn-pick-session")?.addEventListener("click", () => {
      void this.pickSessionFile();
    });

    this.getEl("btn-connect")?.addEventListener("click", () => {
      if (this.bridgeConnected) {
        void this.disconnectBridge();
        return;
      }
      const portRaw = Number(this.getInput("bridge-port-input")?.value ?? DEFAULT_BRIDGE_PORT);
      const secret = (this.getInput("bridge-secret-input")?.value ?? "").trim();
      if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) {
        this.localError = "Enter a valid loopback bridge port (1-65535).";
        this.render();
        return;
      }
      if (secret.length < 32) {
        this.localError = "Load uxp-bridge-session.json or paste the bridge secret.";
        this.render();
        return;
      }
      const cfg: SavedBridgeConfig = { bridgePort: portRaw, bridgeSecret: secret };
      saveConfig(cfg);
      void this.connectWithConfig(cfg);
    });

    this.getEl("btn-pair-start")?.addEventListener("click", () => {
      const clientId = (this.getInput("pair-client-id")?.value ?? "").trim() || "claude-desktop";
      this.sendCommand({ command: "start_pairing", clientId });
    });

    this.getEl("btn-pair-cancel")?.addEventListener("click", () => {
      this.sendCommand({ command: "cancel_pairing" });
    });

    this.getEl("btn-approve-once")?.addEventListener("click", () => {
      this.resolveCurrentApproval("approve");
    });

    this.getEl("btn-approve-5m")?.addEventListener("click", () => {
      this.resolveCurrentApproval("approve_5m");
    });

    this.getEl("btn-approve-deny")?.addEventListener("click", () => {
      this.resolveCurrentApproval("reject");
    });

    this.getEl("toggle-confirm-mutations")?.addEventListener("change", () => {
      const enabled = Boolean(this.getInput("toggle-confirm-mutations")?.checked);
      this.sendCommand({ command: "set_confirm_mutations", enabled });
    });

    this.getEl("toggle-allow-destructive")?.addEventListener("change", () => {
      const enabled = Boolean(this.getInput("toggle-allow-destructive")?.checked);
      this.sendCommand({ command: "set_allow_destructive", enabled });
    });

    this.getEl("btn-clear-logs")?.addEventListener("click", () => {
      this.sendCommand({ command: "clear_logs" });
    });
  }

  private async pickSessionFile(): Promise<void> {
    const uxp = loadUxpModule();
    const lfs = uxp?.storage?.localFileSystem;
    if (!lfs || typeof lfs.getFileForOpening !== "function") {
      this.localError = "UXP localFileSystem unavailable; paste port and secret manually.";
      this.render();
      return;
    }

    try {
      const entry = await lfs.getFileForOpening({ types: ["json"] });
      if (!entry) {
        return;
      }
      const text = await entry.read(
        uxp.storage?.formats?.utf8 ? { format: uxp.storage.formats.utf8 } : undefined,
      );
      const parsed = JSON.parse(text) as { bridgePort?: unknown; secret?: unknown };
      if (
        typeof parsed.bridgePort !== "number" ||
        !Number.isInteger(parsed.bridgePort) ||
        parsed.bridgePort < 1 ||
        parsed.bridgePort > 65535 ||
        typeof parsed.secret !== "string" ||
        parsed.secret.length < 32
      ) {
        this.localError = "Selected file is not a valid uxp-bridge-session.json.";
        this.render();
        return;
      }

      const cfg: SavedBridgeConfig = {
        bridgePort: parsed.bridgePort,
        bridgeSecret: parsed.secret,
      };
      saveConfig(cfg);

      const portInput = this.getInput("bridge-port-input");
      const secretInput = this.getInput("bridge-secret-input");
      if (portInput) {
        portInput.value = String(cfg.bridgePort);
      }
      if (secretInput) {
        secretInput.value = cfg.bridgeSecret;
      }

      this.localError = null;
      await this.connectWithConfig(cfg);
    } catch (err) {
      this.localError = err instanceof Error ? err.message : "Failed to load session file.";
      this.render();
    }
  }

  private async connectWithConfig(cfg: SavedBridgeConfig): Promise<void> {
    await this.disconnectBridge();

    let adapter: PremiereUxpHostAdapter;
    try {
      const api = loadPremiereUxpApi();
      adapter = new PremiereUxpHostAdapter({ api });
    } catch (err) {
      this.localError =
        err instanceof Error ? err.message : "Premiere Pro UXP host API unavailable.";
      this.render();
      return;
    }

    const client = new UxpPanelClient({
      bridgeUrl: `ws://127.0.0.1:${cfg.bridgePort}`,
      bridgeSecret: cfg.bridgeSecret,
      adapter,
      liveContextPollMs: 1_500,
      liveContextIdleMaxPollMs: 5_000,
      reconnectDelayMs: 2_500,
    });

    client.onPanelState((nextSnapshot) => {
      if (this.client !== client) {
        return;
      }
      this.snapshot = nextSnapshot;
      this.bridgeConnected = client.isConnected();
      this.localError = null;
      this.render();
    });

    client.onConnectionStateChange((event) => {
      if (this.client !== client) {
        return;
      }
      this.bridgeConnected = event.connected;
      if (!event.connected) {
        this.snapshot = null;
        if (event.errorCode === "ERR_AUTH_INVALID") {
          this.localError =
            "Bridge secret mismatch (session rotated). Reload uxp-bridge-session.json to reconnect.";
        } else if (event.reason) {
          this.localError = event.reason;
        }
      } else {
        this.localError = null;
      }
      this.render();
    });

    this.client = client;
    try {
      await client.connect();
      this.bridgeConnected = true;
      this.localError = null;
    } catch (err) {
      this.bridgeConnected = false;
      this.localError = err instanceof Error ? err.message : "Failed to connect to PulseUxpBridge.";
    }
    this.render();
  }

  private async disconnectBridge(): Promise<void> {
    if (this.client !== null) {
      const current = this.client;
      this.client = null;
      await current.disconnect().catch(() => undefined);
    }
    this.bridgeConnected = false;
    this.snapshot = null;
    this.render();
  }

  private sendCommand(command: Parameters<UxpPanelClient["sendPanelCommand"]>[0]): void {
    if (!this.client || !this.client.isConnected()) {
      this.localError = "Connect to PulseUxpBridge first.";
      this.render();
      return;
    }
    try {
      this.client.sendPanelCommand(command);
      this.localError = null;
    } catch (err) {
      this.localError = err instanceof Error ? err.message : "Command failed.";
      this.render();
    }
  }

  private resolveCurrentApproval(decision: ApprovalDecision): void {
    const reqId = this.snapshot?.pendingApproval?.requestId;
    if (!reqId) {
      return;
    }
    this.sendCommand({
      command: "resolve_approval",
      requestId: reqId,
      decision,
    });
  }

  private render(): void {
    const snap = this.snapshot;
    const isConnected = this.bridgeConnected && Boolean(this.client?.isConnected());

    const statusDot = this.getEl("status-dot");
    const statusText = this.getEl("status-text");
    const statusMeta = this.getEl("status-meta");
    const connectBtn = this.getEl("btn-connect");

    if (statusDot && statusText) {
      if (!isConnected) {
        statusDot.className = "status-dot status-offline";
        statusText.textContent = "Offline";
      } else if (snap?.connectionState === "connected") {
        statusDot.className = "status-dot status-connected";
        statusText.textContent = `Connected (${snap.connectedClients.length})`;
      } else {
        statusDot.className = "status-dot status-listening";
        statusText.textContent = "Listening";
      }
    }

    if (statusMeta) {
      const portLabel = snap?.port ? `:${snap.port}` : "—";
      const hostLabel = snap?.capabilities?.hostVersion ?? "UXP";
      statusMeta.textContent = `${hostLabel} · ${portLabel}`;
    }

    if (connectBtn) {
      connectBtn.textContent = isConnected ? "Disconnect" : "Connect";
    }

    const errorBanner = this.getEl("error-banner");
    const errorMessage = this.localError ?? snap?.lastError ?? null;
    if (errorBanner) {
      if (errorMessage) {
        errorBanner.textContent = errorMessage;
        errorBanner.style.display = "flex";
      } else {
        errorBanner.textContent = "";
        errorBanner.style.display = "none";
      }
    }

    // Live Context Bar
    const liveSeq = this.getEl("live-seq");
    const liveTc = this.getEl("live-tc");
    const liveSel = this.getEl("live-selection");
    const ctx = snap?.liveContext ?? null;
    if (liveSeq && liveTc && liveSel) {
      if (ctx && ctx.hasActiveTarget) {
        liveSeq.textContent = ctx.targetName ?? "Untitled Sequence";
        liveTc.textContent = ctx.timecode ?? "00:00:00:00";
        liveSel.textContent =
          ctx.selectionCount > 0
            ? `${ctx.selectionCount} selected: ${ctx.selectionLabels.slice(0, 3).join(", ")}`
            : "No clips selected";
      } else {
        liveSeq.textContent = "No active sequence";
        liveTc.textContent = "--:--:--:--";
        liveSel.textContent = "Idle";
      }
    }

    // Pending Approval Card
    const approvalCard = this.getEl("approval-card");
    const approval = snap?.pendingApproval ?? null;
    if (approvalCard) {
      if (approval) {
        approvalCard.style.display = "flex";
        const methodEl = this.getEl("approval-method");
        const tierEl = this.getEl("approval-tier");
        const previewEl = this.getEl("approval-preview");
        if (methodEl) {
          methodEl.textContent = `${approval.method} (${approval.clientId})`;
        }
        if (tierEl) {
          tierEl.textContent = approval.tier.toUpperCase();
          tierEl.className = `badge badge-${approval.tier}`;
        }
        if (previewEl) {
          previewEl.textContent = approval.paramsPreview;
        }
      } else {
        approvalCard.style.display = "none";
      }
    }

    // Pairing Box
    const pairingBox = this.getEl("pairing-active");
    const pairing = snap?.activePairing ?? null;
    if (pairingBox) {
      if (pairing) {
        pairingBox.style.display = "flex";
        const pinEl = this.getEl("pairing-pin");
        const keyEl = this.getEl("pairing-key");
        if (pinEl) {
          pinEl.textContent = pairing.pin;
        }
        if (keyEl) {
          keyEl.textContent = pairing.pairingKey;
        }
      } else {
        pairingBox.style.display = "none";
      }
    }

    // Paired Agents List
    const agentsList = this.getEl("paired-agents-list");
    if (agentsList) {
      agentsList.innerHTML = "";
      const paired = snap?.pairedClients ?? [];
      const connectedSet = new Set(snap?.connectedClients ?? []);
      if (paired.length === 0) {
        agentsList.appendChild(createTextEl(this.doc, "div", "muted-empty", "No paired agents"));
      } else {
        for (const clientId of paired) {
          const row = this.doc.createElement("div");
          row.className = "agent-row";
          const label = createTextEl(
            this.doc,
            "span",
            connectedSet.has(clientId) ? "agent-name agent-online" : "agent-name",
            connectedSet.has(clientId) ? `${clientId} (online)` : clientId,
          );
          const revokeBtn = createTextEl(this.doc, "button", "btn btn-ghost btn-xs", "Revoke");
          revokeBtn.addEventListener("click", () => {
            this.sendCommand({ command: "revoke_client", clientId });
          });
          row.appendChild(label);
          row.appendChild(revokeBtn);
          agentsList.appendChild(row);
        }
      }
    }

    // Safety Toggles
    const confirmToggle = this.getInput("toggle-confirm-mutations");
    const destructiveToggle = this.getInput("toggle-allow-destructive");
    if (confirmToggle) {
      confirmToggle.checked = Boolean(snap?.confirmMutations);
      confirmToggle.disabled = !isConnected;
    }
    if (destructiveToggle) {
      destructiveToggle.checked = Boolean(snap?.allowDestructive);
      destructiveToggle.disabled = !isConnected;
    }

    // Action Log
    const logList = this.getEl("action-log-list");
    if (logList) {
      logList.innerHTML = "";
      const logs: ActionLogEntry[] = snap ? [...snap.actionLogs].slice(-25).reverse() : [];
      if (logs.length === 0) {
        logList.appendChild(createTextEl(this.doc, "div", "muted-empty", "No activity recorded"));
      } else {
        for (const entry of logs) {
          const row = this.doc.createElement("div");
          row.className = `log-row log-${entry.status}`;
          row.appendChild(createTextEl(this.doc, "span", "log-method", entry.method));
          const metaText =
            entry.status === "error" || entry.status === "blocked"
              ? (entry.errorCode ?? entry.status)
              : formatDuration(entry.durationMs) || entry.status;
          row.appendChild(createTextEl(this.doc, "span", "log-meta", metaText));
          logList.appendChild(row);
        }
      }
    }
  }
}

function bootstrapPanel(): void {
  const doc = getDocument();
  if (!doc) {
    return;
  }
  const start = () => {
    const controller = new PulseUxpPanelController(doc);
    controller.init();
  };
  if (doc.readyState === "loading") {
    doc.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
}

bootstrapPanel();
