import {
  PREMIERE_METHODS,
  PULSE_EVENTS,
  PulseError,
  UXP_BRIDGE_PROTOCOL_VERSION,
  UxpBridgeMessageSchema,
  UxpPanelCommandSchema,
  type HostAdapter,
  type LiveContextSummary,
  type PremiereGetLiveContextResult,
  type PulseErrorCode,
  type UxpAuthMessage,
  type UxpBridgeMessage,
  type UxpEventMessage,
  type UxpHelloMessage,
  type UxpPanelCommand,
  type UxpPanelCommandMessage,
  type UxpPanelStateSnapshot,
  type UxpRpcRequestMessage,
  type UxpRpcResponseMessage,
} from "@pulse/protocol";
import { computeUxpBridgeMac, generateUxpNonce, verifyUxpBridgeMac } from "./uxp-crypto.js";

const WS_OPEN = 1;
const WS_CLOSED = 3;
const AUTH_INVALID_CLOSE_CODE = 4002;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_LIVE_CONTEXT_POLL_MS = 1_500;
const DEFAULT_LIVE_CONTEXT_IDLE_MAX_POLL_MS = 5_000;

export interface UxpWebSocketMessageEventLike {
  data: unknown;
}

export interface UxpWebSocketCloseEventLike {
  code?: number;
  reason?: string;
}

export interface UxpWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: "open", listener: (event: unknown) => void): void;
  addEventListener?(type: "message", listener: (event: UxpWebSocketMessageEventLike) => void): void;
  addEventListener?(type: "close", listener: (event: UxpWebSocketCloseEventLike) => void): void;
  addEventListener?(type: "error", listener: (event: unknown) => void): void;
  removeEventListener?(type: "open", listener: (event: unknown) => void): void;
  removeEventListener?(
    type: "message",
    listener: (event: UxpWebSocketMessageEventLike) => void,
  ): void;
  removeEventListener?(type: "close", listener: (event: UxpWebSocketCloseEventLike) => void): void;
  removeEventListener?(type: "error", listener: (event: unknown) => void): void;
  onopen?: ((event: never) => void) | null;
  onmessage?: ((event: never) => void) | null;
  onclose?: ((event: never) => void) | null;
  onerror?: ((event: never) => void) | null;
}

export interface UxpPanelVisibilitySource {
  getVisibilityState(): "visible" | "hidden";
  subscribe(cb: () => void): () => void;
}

export interface UxpPanelConnectionEvent {
  connected: boolean;
  reason?: string;
  errorCode?: PulseErrorCode;
}

export interface UxpPanelClientOptions {
  bridgeUrl: string;
  bridgeSecret: string;
  adapter: HostAdapter;
  hostVersion?: string;
  webSocketFactory?: (url: string) => UxpWebSocketLike;
  liveContextPollMs?: number;
  liveContextIdleMaxPollMs?: number;
  visibilitySource?: UxpPanelVisibilitySource;
  reconnectDelayMs?: number;
  handshakeTimeoutMs?: number;
  now?: () => number;
}

interface MinimalDocumentLike {
  visibilityState?: string;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

function getGlobalDocument(): MinimalDocumentLike | undefined {
  const doc = (globalThis as { document?: unknown }).document;
  if (typeof doc === "object" && doc !== null) {
    return doc as MinimalDocumentLike;
  }
  return undefined;
}

function createDefaultVisibilitySource(): UxpPanelVisibilitySource {
  return {
    getVisibilityState(): "visible" | "hidden" {
      const doc = getGlobalDocument();
      return doc?.visibilityState === "hidden" ? "hidden" : "visible";
    },
    subscribe(cb: () => void): () => void {
      const doc = getGlobalDocument();
      if (!doc || typeof doc.addEventListener !== "function") {
        return () => undefined;
      }
      doc.addEventListener("visibilitychange", cb);
      return () => {
        doc.removeEventListener?.("visibilitychange", cb);
      };
    },
  };
}

function createDefaultWebSocket(url: string): UxpWebSocketLike {
  const WsCtor = (globalThis as { WebSocket?: new (u: string) => UxpWebSocketLike }).WebSocket;
  if (typeof WsCtor !== "function") {
    throw new PulseError(
      "ERR_HOST_UNREACHABLE",
      "Global WebSocket constructor is unavailable in this runtime",
    );
  }
  return new WsCtor(url);
}

function decodeWsMessageData(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof Uint8Array) {
    return typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8").decode(data) : "";
  }
  if (data instanceof ArrayBuffer) {
    return typeof TextDecoder !== "undefined"
      ? new TextDecoder("utf-8").decode(new Uint8Array(data))
      : "";
  }
  if (typeof data === "object" && data !== null && "toString" in data) {
    return String(data);
  }
  return "";
}

function normalizePollMs(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_LIVE_CONTEXT_POLL_MS;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function normalizeIdleMaxPollMs(value: number | undefined, basePollMs: number): number {
  if (basePollMs <= 0) {
    return 0;
  }
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return Math.max(basePollMs, DEFAULT_LIVE_CONTEXT_IDLE_MAX_POLL_MS);
  }
  return Math.max(basePollMs, Math.floor(value));
}

function toPremiereLiveContextSummary(
  result: PremiereGetLiveContextResult,
  updatedAt: number,
): LiveContextSummary {
  const hasActiveTarget = Boolean(result?.hasActiveSequence && result.sequence);
  const selectedVideo = Array.isArray(result?.selectedVideoClips) ? result.selectedVideoClips : [];
  const selectedAudio = Array.isArray(result?.selectedAudioClips) ? result.selectedAudioClips : [];
  const selectedAll = [...selectedVideo, ...selectedAudio];
  const selectionLabels = selectedAll
    .map((clip) => (typeof clip?.name === "string" ? clip.name.trim() : ""))
    .filter((name) => name.length > 0)
    .slice(0, 10);

  return {
    app: "premiere",
    hasActiveTarget,
    targetName: hasActiveTarget ? (result.sequence?.name ?? null) : null,
    timecode: hasActiveTarget && typeof result.timecode === "string" ? result.timecode : null,
    playheadSec:
      hasActiveTarget &&
      typeof result.playheadSec === "number" &&
      Number.isFinite(result.playheadSec)
        ? Math.max(0, result.playheadSec)
        : null,
    selectionCount: selectedAll.length,
    selectionLabels,
    updatedAt: Math.max(0, Math.floor(updatedAt)),
  };
}

function hasLiveContextChanged(prev: LiveContextSummary | null, next: LiveContextSummary): boolean {
  if (prev === null) {
    return true;
  }
  if (
    prev.hasActiveTarget !== next.hasActiveTarget ||
    prev.targetName !== next.targetName ||
    prev.timecode !== next.timecode ||
    prev.playheadSec !== next.playheadSec ||
    prev.selectionCount !== next.selectionCount ||
    prev.selectionLabels.length !== next.selectionLabels.length
  ) {
    return true;
  }
  for (let i = 0; i < prev.selectionLabels.length; i += 1) {
    if (prev.selectionLabels[i] !== next.selectionLabels[i]) {
      return true;
    }
  }
  return false;
}

function attachSocketListeners(
  ws: UxpWebSocketLike,
  handlers: {
    onOpen: () => void;
    onMessage: (event: unknown) => void;
    onClose: (event: unknown) => void;
    onError: () => void;
  },
): () => void {
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("open", handlers.onOpen);
    ws.addEventListener("message", handlers.onMessage);
    ws.addEventListener("close", handlers.onClose);
    ws.addEventListener("error", handlers.onError);
    return () => {
      ws.removeEventListener?.("open", handlers.onOpen);
      ws.removeEventListener?.("message", handlers.onMessage);
      ws.removeEventListener?.("close", handlers.onClose);
      ws.removeEventListener?.("error", handlers.onError);
    };
  }

  ws.onopen = handlers.onOpen;
  ws.onmessage = handlers.onMessage as (ev: UxpWebSocketMessageEventLike) => void;
  ws.onclose = handlers.onClose as (ev: UxpWebSocketCloseEventLike) => void;
  ws.onerror = handlers.onError;
  return () => {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  };
}

/**
 * UXP-sandbox-safe WebSocket client running inside Adobe Premiere Pro 25.6+ UXP V8.
 * Performs mutual HMAC-SHA256 authentication with the local `PulseUxpBridge` sidecar,
 * dispatches RPC calls to `PremiereUxpHostAdapter`, streams panel state snapshots,
 * and pushes adaptive live-context updates. Zero `node:*` imports.
 */
export class UxpPanelClient {
  private readonly bridgeUrl: string;
  private readonly bridgeSecret: string;
  private readonly adapter: HostAdapter;
  private readonly hostVersion?: string;
  private readonly webSocketFactory: (url: string) => UxpWebSocketLike;
  private readonly liveContextPollMs: number;
  private readonly liveContextIdleMaxPollMs: number;
  private readonly visibilitySource: UxpPanelVisibilitySource;
  private readonly reconnectDelayMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly now: () => number;
  private readonly panelStateListeners = new Set<(snapshot: UxpPanelStateSnapshot) => void>();
  private readonly connectionStateListeners = new Set<(event: UxpPanelConnectionEvent) => void>();

  private socket: UxpWebSocketLike | null = null;
  private detachSocket: (() => void) | null = null;
  private abortInFlightConnect: (() => void) | null = null;
  private connected = false;
  private sessionId: string | null = null;
  private latestSnapshot: UxpPanelStateSnapshot | null = null;
  private manuallyDisconnected = false;
  private connectEpoch = 0;
  private rpcQueue: Promise<void> = Promise.resolve();

  private liveContextTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeVisibility: (() => void) | null = null;
  private lastVisibilityState: "visible" | "hidden" = "visible";
  private lastLiveContext: LiveContextSummary | null = null;
  private consecutiveUnchangedPolls = 0;
  private pollInFlight = false;
  private resetBackoffAfterPoll = false;
  private pollSeq = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: UxpPanelClientOptions) {
    this.bridgeUrl = options.bridgeUrl;
    this.bridgeSecret = options.bridgeSecret;
    this.adapter = options.adapter;
    this.hostVersion = options.hostVersion;
    this.webSocketFactory = options.webSocketFactory ?? createDefaultWebSocket;
    this.liveContextPollMs = normalizePollMs(options.liveContextPollMs);
    this.liveContextIdleMaxPollMs = normalizeIdleMaxPollMs(
      options.liveContextIdleMaxPollMs,
      this.liveContextPollMs,
    );
    this.visibilitySource = options.visibilitySource ?? createDefaultVisibilitySource();
    this.reconnectDelayMs =
      options.reconnectDelayMs !== undefined &&
      Number.isFinite(options.reconnectDelayMs) &&
      options.reconnectDelayMs > 0
        ? Math.floor(options.reconnectDelayMs)
        : 0;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs !== undefined &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? Math.floor(options.handshakeTimeoutMs)
        : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  isConnected(): boolean {
    return this.connected && this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getLatestSnapshot(): UxpPanelStateSnapshot | null {
    return this.latestSnapshot;
  }

  onPanelState(listener: (snapshot: UxpPanelStateSnapshot) => void): () => void {
    this.panelStateListeners.add(listener);
    return () => {
      this.panelStateListeners.delete(listener);
    };
  }

  onConnectionStateChange(listener: (event: UxpPanelConnectionEvent) => void): () => void {
    this.connectionStateListeners.add(listener);
    return () => {
      this.connectionStateListeners.delete(listener);
    };
  }

  private emitConnectionState(event: UxpPanelConnectionEvent): void {
    for (const listener of this.connectionStateListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions from transport handling.
      }
    }
  }

  private emitPanelState(snapshot: UxpPanelStateSnapshot): void {
    this.latestSnapshot = snapshot;
    for (const listener of this.panelStateListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber exceptions from transport handling.
      }
    }
  }

  private sendRaw(ws: UxpWebSocketLike, payload: UxpBridgeMessage): void {
    if (ws.readyState !== WS_OPEN) {
      return;
    }
    ws.send(JSON.stringify(payload));
  }

  sendPanelCommand(command: UxpPanelCommand): void {
    const validated = UxpPanelCommandSchema.safeParse(command);
    if (!validated.success) {
      throw new PulseError("ERR_INVALID_PARAMS", "Invalid UXP panel command", {
        issues: validated.error.issues,
      });
    }
    const ws = this.socket;
    if (!this.connected || ws === null || ws.readyState !== WS_OPEN) {
      throw new PulseError("ERR_HOST_UNREACHABLE", "Not connected to PulseUxpBridge");
    }
    const frame: UxpPanelCommandMessage = {
      type: "uxp_panel_command",
      command: validated.data,
    };
    this.sendRaw(ws, frame);
  }

  async connect(): Promise<void> {
    if (this.isConnected()) {
      return;
    }

    this.manuallyDisconnected = false;
    this.clearReconnectTimer();
    const epoch = ++this.connectEpoch;
    const capabilities = await this.adapter.getCapabilities();
    if (this.manuallyDisconnected || epoch !== this.connectEpoch) {
      throw new PulseError("ERR_HOST_UNREACHABLE", "UXP panel client disconnected");
    }

    const ws = this.webSocketFactory(this.bridgeUrl);
    this.socket = ws;

    await new Promise<void>((resolve, reject) => {
      let handshakeSettled = false;
      let phase: "connecting" | "awaiting_challenge" | "awaiting_ready" | "ready" = "connecting";
      let panelNonce = "";
      let handshakeTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimer = () => {
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
      };

      const clearAbortHook = () => {
        if (this.abortInFlightConnect === abortThisConnect) {
          this.abortInFlightConnect = null;
        }
      };

      const failHandshake = (err: PulseError, closeCode?: number) => {
        if (handshakeSettled) {
          return;
        }
        handshakeSettled = true;
        clearTimer();
        clearAbortHook();
        if (this.socket === ws) {
          this.detachSocket?.();
          this.detachSocket = null;
          this.socket = null;
          this.connected = false;
          this.sessionId = null;
        }
        try {
          if (ws.readyState !== WS_CLOSED) {
            ws.close(closeCode ?? 1000, err.code);
          }
        } catch {
          // Ignore close errors during teardown.
        }
        reject(err);
      };

      const abortThisConnect = () => {
        failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "UXP panel client disconnected"));
      };
      this.abortInFlightConnect = abortThisConnect;

      handshakeTimer = setTimeout(() => {
        failHandshake(new PulseError("ERR_TIMEOUT", "UXP bridge handshake timed out"), 4008);
      }, this.handshakeTimeoutMs);
      if (
        typeof handshakeTimer === "object" &&
        handshakeTimer !== null &&
        "unref" in handshakeTimer &&
        typeof handshakeTimer.unref === "function"
      ) {
        handshakeTimer.unref();
      }

      const handleRuntimeFrame = (msg: UxpBridgeMessage) => {
        if (msg.type === "uxp_panel_state") {
          this.emitPanelState(msg.snapshot);
          return;
        }
        if (msg.type === "uxp_rpc_request") {
          this.enqueueRpc(ws, epoch, msg);
          return;
        }
        if (msg.type === "uxp_error") {
          // Informational/transport error from bridge after ready; no-op unless socket closes.
          return;
        }
      };

      const detach = attachSocketListeners(ws, {
        onOpen: () => {
          if (handshakeSettled || epoch !== this.connectEpoch || this.manuallyDisconnected) {
            failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "UXP panel client disconnected"));
            return;
          }
          panelNonce = generateUxpNonce();
          phase = "awaiting_challenge";
          const hello: UxpHelloMessage = {
            type: "uxp_hello",
            protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
            panelNonce,
            hostVersion: this.hostVersion ?? capabilities.hostVersion,
            capabilities,
          };
          try {
            this.sendRaw(ws, hello);
          } catch {
            failHandshake(
              new PulseError("ERR_HOST_UNREACHABLE", "Failed to send uxp_hello to bridge"),
            );
          }
        },
        onMessage: (event) => {
          if (epoch !== this.connectEpoch || this.socket !== ws) {
            return;
          }
          const rawData =
            typeof event === "object" && event !== null && "data" in event
              ? (event as UxpWebSocketMessageEventLike).data
              : event;
          const text = decodeWsMessageData(rawData);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(text);
          } catch {
            if (!handshakeSettled) {
              failHandshake(
                new PulseError("ERR_AUTH_INVALID", "Malformed JSON frame from UXP bridge"),
                AUTH_INVALID_CLOSE_CODE,
              );
            }
            return;
          }

          const parsed = UxpBridgeMessageSchema.safeParse(parsedJson);
          if (!parsed.success) {
            if (!handshakeSettled) {
              failHandshake(
                new PulseError("ERR_AUTH_INVALID", "Invalid protocol frame from UXP bridge"),
                AUTH_INVALID_CLOSE_CODE,
              );
            }
            return;
          }

          const msg = parsed.data;
          if (phase === "ready") {
            handleRuntimeFrame(msg);
            return;
          }

          if (msg.type === "uxp_error") {
            failHandshake(new PulseError(msg.code, msg.message));
            return;
          }

          if (phase === "awaiting_challenge") {
            if (msg.type !== "uxp_challenge") {
              failHandshake(
                new PulseError("ERR_AUTH_INVALID", "Expected uxp_challenge from bridge"),
                AUTH_INVALID_CLOSE_CODE,
              );
              return;
            }
            let expectedBridgeMac: string;
            let panelMac: string;
            try {
              expectedBridgeMac = computeUxpBridgeMac(
                this.bridgeSecret,
                "pulse-uxp-bridge-v1",
                panelNonce,
                msg.bridgeNonce,
              );
              if (!verifyUxpBridgeMac(expectedBridgeMac, msg.bridgeMac)) {
                failHandshake(
                  new PulseError("ERR_AUTH_INVALID", "UXP bridge MAC verification failed"),
                  AUTH_INVALID_CLOSE_CODE,
                );
                return;
              }
              panelMac = computeUxpBridgeMac(
                this.bridgeSecret,
                "pulse-uxp-panel-v1",
                panelNonce,
                msg.bridgeNonce,
              );
            } catch (err) {
              failHandshake(
                err instanceof PulseError
                  ? err
                  : new PulseError("ERR_AUTH_INVALID", "UXP bridge handshake failed"),
                AUTH_INVALID_CLOSE_CODE,
              );
              return;
            }

            phase = "awaiting_ready";
            const auth: UxpAuthMessage = {
              type: "uxp_auth",
              protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
              panelMac,
            };
            try {
              this.sendRaw(ws, auth);
            } catch {
              failHandshake(
                new PulseError("ERR_HOST_UNREACHABLE", "Failed to send uxp_auth to bridge"),
              );
            }
            return;
          }

          if (phase === "awaiting_ready") {
            if (msg.type !== "uxp_ready") {
              failHandshake(
                new PulseError("ERR_AUTH_INVALID", "Expected uxp_ready from bridge"),
                AUTH_INVALID_CLOSE_CODE,
              );
              return;
            }
            phase = "ready";
            handshakeSettled = true;
            clearTimer();
            clearAbortHook();
            this.connected = true;
            this.sessionId = msg.sessionId;
            this.emitConnectionState({ connected: true });
            this.startLiveContextPoller(epoch);
            resolve();
          }
        },
        onError: () => {
          if (!handshakeSettled) {
            failHandshake(
              new PulseError(
                "ERR_HOST_UNREACHABLE",
                `Unable to reach UXP bridge at ${this.bridgeUrl}`,
              ),
            );
          }
        },
        onClose: (event) => {
          const closeCode =
            typeof event === "object" && event !== null && "code" in event
              ? (event as UxpWebSocketCloseEventLike).code
              : undefined;
          if (!handshakeSettled) {
            if (closeCode === AUTH_INVALID_CLOSE_CODE) {
              failHandshake(
                new PulseError("ERR_AUTH_INVALID", "UXP bridge rejected authentication"),
              );
            } else {
              failHandshake(
                new PulseError(
                  "ERR_HOST_UNREACHABLE",
                  "UXP bridge connection closed during handshake",
                ),
              );
            }
            return;
          }
          if (this.socket === ws) {
            this.handleRuntimeDisconnect(epoch, closeCode);
          }
        },
      });

      this.detachSocket = detach;
    });
  }

  private handleRuntimeDisconnect(epoch: number, closeCode?: number): void {
    this.connected = false;
    this.sessionId = null;
    this.stopLiveContextPoller();
    this.unsubscribeVisibility?.();
    this.unsubscribeVisibility = null;
    this.detachSocket?.();
    this.detachSocket = null;
    this.socket = null;

    const isAuthError = closeCode === AUTH_INVALID_CLOSE_CODE;
    this.emitConnectionState({
      connected: false,
      ...(isAuthError
        ? {
            errorCode: "ERR_AUTH_INVALID" as const,
            reason: "UXP bridge rejected authentication",
          }
        : { reason: "Disconnected from PulseUxpBridge" }),
    });

    if (
      !this.manuallyDisconnected &&
      epoch === this.connectEpoch &&
      this.reconnectDelayMs > 0 &&
      !isAuthError
    ) {
      this.scheduleReconnect(epoch);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(epoch: number): void {
    this.clearReconnectTimer();
    const timer = setTimeout(() => {
      if (this.reconnectTimer === timer) {
        this.reconnectTimer = null;
      }
      if (this.manuallyDisconnected || epoch !== this.connectEpoch) {
        return;
      }
      void this.connect().catch((err) => {
        if (this.manuallyDisconnected) {
          return;
        }
        if (err instanceof PulseError && err.code === "ERR_AUTH_INVALID") {
          this.clearReconnectTimer();
          this.emitConnectionState({
            connected: false,
            errorCode: "ERR_AUTH_INVALID",
            reason: err.message,
          });
          return;
        }
        if (this.reconnectDelayMs > 0) {
          this.scheduleReconnect(this.connectEpoch);
        }
      });
    }, this.reconnectDelayMs);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    this.reconnectTimer = timer;
  }

  private enqueueRpc(ws: UxpWebSocketLike, epoch: number, req: UxpRpcRequestMessage): void {
    this.rpcQueue = this.rpcQueue
      .then(() => this.executeIncomingRpc(ws, epoch, req))
      .catch(() => undefined);
  }

  private async executeIncomingRpc(
    ws: UxpWebSocketLike,
    epoch: number,
    req: UxpRpcRequestMessage,
  ): Promise<void> {
    if (epoch !== this.connectEpoch || this.socket !== ws || ws.readyState !== WS_OPEN) {
      return;
    }

    let response: UxpRpcResponseMessage;
    let mutationSucceeded = false;

    try {
      const result = await this.adapter.execute(req.method, req.params, {
        requestId: req.ctx.requestId,
        clientId: req.ctx.clientId,
        tier: req.ctx.tier,
      });
      response = {
        type: "uxp_rpc_response",
        id: req.id,
        ok: true,
        result: result === undefined ? null : result,
      };
      mutationSucceeded = req.ctx.tier !== "read";
    } catch (err) {
      const rpcErr =
        err instanceof PulseError
          ? err.toRpcError()
          : {
              code: "ERR_HOST_EXECUTION" as const,
              message:
                err instanceof Error && err.message.trim().length > 0
                  ? err.message
                  : "Premiere Pro UXP host execution failed",
            };
      response = {
        type: "uxp_rpc_response",
        id: req.id,
        ok: false,
        error: rpcErr,
      };
    }

    if (epoch !== this.connectEpoch || this.socket !== ws || ws.readyState !== WS_OPEN) {
      return;
    }

    this.sendRaw(ws, response);

    if (mutationSucceeded && this.liveContextPollMs > 0) {
      this.resetLiveContextBackoff();
      if (this.canScheduleLiveContextPoll(epoch) && !this.pollInFlight) {
        this.stopLiveContextPoller();
        void this.pollLiveContext(epoch, "wake");
      }
    }
  }

  private canScheduleLiveContextPoll(epoch: number): boolean {
    return (
      this.liveContextPollMs > 0 &&
      this.connected &&
      !this.manuallyDisconnected &&
      epoch === this.connectEpoch &&
      this.visibilitySource.getVisibilityState() !== "hidden"
    );
  }

  private computeNextPollDelayMs(): number {
    if (this.consecutiveUnchangedPolls <= 0) {
      return this.liveContextPollMs;
    }
    if (this.consecutiveUnchangedPolls === 1) {
      return Math.min(this.liveContextIdleMaxPollMs, this.liveContextPollMs * 2);
    }
    return this.liveContextIdleMaxPollMs;
  }

  private resetLiveContextBackoff(): void {
    this.consecutiveUnchangedPolls = 0;
    if (this.pollInFlight) {
      this.resetBackoffAfterPoll = true;
    }
  }

  private startLiveContextPoller(epoch: number): void {
    this.stopLiveContextPoller();
    this.unsubscribeVisibility?.();
    this.unsubscribeVisibility = null;
    this.consecutiveUnchangedPolls = 0;
    this.resetBackoffAfterPoll = false;
    this.lastLiveContext = null;

    if (this.liveContextPollMs <= 0 || !this.connected || epoch !== this.connectEpoch) {
      return;
    }

    this.lastVisibilityState = this.visibilitySource.getVisibilityState();
    this.unsubscribeVisibility = this.visibilitySource.subscribe(() => {
      const nextState = this.visibilitySource.getVisibilityState();
      const prevState = this.lastVisibilityState;
      this.lastVisibilityState = nextState;

      if (!this.connected || epoch !== this.connectEpoch) {
        return;
      }
      if (nextState === "hidden") {
        this.stopLiveContextPoller();
        return;
      }
      if (prevState === "hidden" && nextState === "visible") {
        this.resetLiveContextBackoff();
        this.stopLiveContextPoller();
        if (!this.pollInFlight && this.canScheduleLiveContextPoll(epoch)) {
          void this.pollLiveContext(epoch, "wake");
        }
      }
    });

    if (this.canScheduleLiveContextPoll(epoch)) {
      this.scheduleNextLiveContextPoll(epoch);
    }
  }

  private scheduleNextLiveContextPoll(epoch: number): void {
    this.stopLiveContextPoller();
    if (!this.canScheduleLiveContextPoll(epoch) || this.pollInFlight) {
      return;
    }

    const delayMs = this.computeNextPollDelayMs();
    const timer = setTimeout(() => {
      if (this.liveContextTimer === timer) {
        this.liveContextTimer = null;
      }
      if (!this.canScheduleLiveContextPoll(epoch) || this.pollInFlight) {
        return;
      }
      void this.pollLiveContext(epoch, "background");
    }, delayMs);

    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    this.liveContextTimer = timer;
  }

  private stopLiveContextPoller(): void {
    if (this.liveContextTimer !== null) {
      clearTimeout(this.liveContextTimer);
      this.liveContextTimer = null;
    }
  }

  private async pollLiveContext(epoch: number, source: "background" | "wake"): Promise<void> {
    if (this.pollInFlight || !this.connected || epoch !== this.connectEpoch) {
      return;
    }
    this.pollInFlight = true;
    this.resetBackoffAfterPoll = false;
    const seq = ++this.pollSeq;

    try {
      const result = await this.adapter.execute<
        { includeEffects: boolean },
        PremiereGetLiveContextResult
      >(
        PREMIERE_METHODS.GET_LIVE_CONTEXT,
        { includeEffects: false },
        {
          requestId: `uxp-live-context-${this.now()}-${seq}`,
          clientId: "uxp-panel",
          tier: "read",
        },
      );

      if (!this.connected || epoch !== this.connectEpoch || this.socket === null) {
        return;
      }

      const summary = toPremiereLiveContextSummary(result, this.now());
      const changed = hasLiveContextChanged(this.lastLiveContext, summary);
      this.lastLiveContext = summary;

      if (source === "wake" || changed || this.resetBackoffAfterPoll) {
        this.consecutiveUnchangedPolls = 0;
      } else {
        this.consecutiveUnchangedPolls += 1;
      }

      if (changed) {
        const eventMsg: UxpEventMessage = {
          type: "uxp_event",
          event: PULSE_EVENTS.LIVE_CONTEXT_UPDATED,
          payload: { liveContext: summary },
        };
        this.sendRaw(this.socket, eventMsg);
      }
    } catch {
      // Non-fatal: keep polling on schedule when Premiere has no open project yet.
      this.consecutiveUnchangedPolls += 1;
    } finally {
      this.pollInFlight = false;
      this.resetBackoffAfterPoll = false;
      if (this.canScheduleLiveContextPoll(epoch)) {
        this.scheduleNextLiveContextPoll(epoch);
      }
    }
  }

  async disconnect(): Promise<void> {
    this.manuallyDisconnected = true;
    this.connectEpoch += 1;
    this.clearReconnectTimer();
    this.stopLiveContextPoller();
    this.unsubscribeVisibility?.();
    this.unsubscribeVisibility = null;

    const wasConnected = this.connected;
    const abortConnect = this.abortInFlightConnect;
    this.abortInFlightConnect = null;
    if (abortConnect !== null) {
      abortConnect();
    }

    const ws = this.socket;
    this.detachSocket?.();
    this.detachSocket = null;
    this.socket = null;
    this.connected = false;
    this.sessionId = null;

    if (ws !== null && ws.readyState !== WS_CLOSED) {
      try {
        ws.close(1000, "UXP panel disconnecting");
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
    }

    if (wasConnected) {
      this.emitConnectionState({ connected: false, reason: "UXP panel disconnected" });
    }
  }
}
