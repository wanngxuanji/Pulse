import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { Socket } from "node:net";
import {
  EncryptedFrameEnvelopeSchema,
  PulseError,
  RpcNotificationSchema,
  RpcRequestSchema,
  SESSION_PROTOCOL_VERSION,
  SessionAuthFrameSchema,
  SessionHelloFrameSchema,
  type ActionLogEntry,
  type ApprovalDecision,
  type ApprovalRequest,
  type HostAdapter,
  type PermissionTier,
  type PulseAppId,
  type PulseErrorCode,
  type RpcNotification,
  type RpcRequest,
  type RpcResponse,
  type SessionChallengeFrame,
  type SessionReadyFrame,
  type TransportErrorFrame,
} from "@pulse/protocol";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { decryptFrame, encryptFrame } from "../crypto/frame.js";
import {
  computeClientHandshakeMac,
  computeServerHandshakeMac,
  deriveSessionKey,
  generateHandshakeNonce,
  verifyHandshakeMac,
} from "../crypto/handshake.js";
import { ReplayGuard } from "../crypto/replay-guard.js";
import type { SecretStore } from "../keystore/types.js";
import { DEFAULT_PORTS, writeEndpointDiscovery } from "./discovery.js";

const LOOPBACK_HOST = "127.0.0.1" as const;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const REVOKED_CLOSE_CODE = 4001;
const AUTH_INVALID_CLOSE_CODE = 4002;
const HANDSHAKE_TIMEOUT_CLOSE_CODE = 4008;
const CLOSE_GRACE_MS = 200;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_PARAMS_PREVIEW_CHARS = 500;
const MAX_PREVIEW_DEPTH = 4;
const MAX_PREVIEW_ENTRIES = 32;

const TIER_RANK: Record<PermissionTier, number> = {
  read: 0,
  mutate: 1,
  destructive: 2,
};

function maxPermissionTier(a: PermissionTier, b: PermissionTier): PermissionTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

export type ApprovalGate = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export interface PulsePanelServerOptions {
  app: PulseAppId;
  adapter: HostAdapter;
  secretStore: SecretStore;
  port?: number;
  discoveryFilePath?: string;
  confirmMutations?: boolean;
  allowDestructive?: boolean;
  approvalTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  approvalGate?: ApprovalGate;
  resolveMethodTier?: (method: string, params?: unknown) => PermissionTier;
  now?: () => number;
}

type SocketSessionState =
  | {
      phase: "awaiting_hello";
      handshakeTimer: ReturnType<typeof setTimeout>;
    }
  | {
      phase: "awaiting_auth";
      handshakeTimer: ReturnType<typeof setTimeout>;
      clientId: string;
      observedEpoch: number;
      expectedClientMac: string;
      pendingSessionKey: Buffer;
    }
  | {
      phase: "sending_ready";
      clientId: string;
      observedEpoch: number;
      pendingSessionKey: Buffer;
    }
  | {
      phase: "ready";
      clientId: string;
      observedEpoch: number;
      sessionId: string;
      sessionKey: Buffer;
    };

interface PendingApprovalEntry {
  ws: WebSocket;
  clientId: string;
  cancel: () => void;
}

type ApprovalOutcome =
  | { kind: "decision"; decision: ApprovalDecision }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "error" };

interface PreviewState {
  out: string;
  budget: number;
  truncated: boolean;
  seen: WeakSet<object>;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function truncateSurrogateSafe(value: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (value.length <= maxChars) {
    return value;
  }
  let end = maxChars;
  if (isHighSurrogate(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

function appendPreview(state: PreviewState, chunk: string): boolean {
  if (state.truncated) {
    return false;
  }
  if (state.out.length + chunk.length > state.budget) {
    state.truncated = true;
    return false;
  }
  state.out += chunk;
  return true;
}

function writeJsonStringBounded(state: PreviewState, value: string): void {
  if (!appendPreview(state, '"')) {
    return;
  }
  let i = 0;
  while (i < value.length && !state.truncated) {
    const code = value.charCodeAt(i);
    let unit: string;
    if (isHighSurrogate(code) && i + 1 < value.length && isLowSurrogate(value.charCodeAt(i + 1))) {
      unit = value.slice(i, i + 2);
      i += 2;
    } else {
      unit = value[i] ?? "";
      i += 1;
    }
    const escaped = JSON.stringify(unit).slice(1, -1);
    if (!appendPreview(state, escaped)) {
      return;
    }
  }
  appendPreview(state, '"');
}

function writePreviewValue(state: PreviewState, value: unknown, depth: number): void {
  if (state.truncated) {
    return;
  }
  if (value === null) {
    appendPreview(state, "null");
    return;
  }
  switch (typeof value) {
    case "boolean":
      appendPreview(state, value ? "true" : "false");
      return;
    case "number":
      appendPreview(state, Number.isFinite(value) ? String(value) : "null");
      return;
    case "bigint":
      writeJsonStringBounded(state, value.toString());
      return;
    case "string":
      writeJsonStringBounded(state, value);
      return;
    case "undefined":
    case "function":
    case "symbol":
      appendPreview(state, "null");
      return;
    case "object":
      break;
  }

  if (state.seen.has(value)) {
    appendPreview(state, '"[Circular]"');
    return;
  }
  if (depth >= MAX_PREVIEW_DEPTH) {
    appendPreview(state, Array.isArray(value) ? '"[Array]"' : '"[Object]"');
    return;
  }

  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (!appendPreview(state, "[")) {
        return;
      }
      const limit = Math.min(value.length, MAX_PREVIEW_ENTRIES);
      for (let i = 0; i < limit && !state.truncated; i += 1) {
        if (i > 0 && !appendPreview(state, ",")) {
          return;
        }
        writePreviewValue(state, value[i], depth + 1);
      }
      if (value.length > MAX_PREVIEW_ENTRIES) {
        state.truncated = true;
        return;
      }
      appendPreview(state, "]");
      return;
    }

    if (!appendPreview(state, "{")) {
      return;
    }
    const record = value as Record<string, unknown>;
    let written = 0;
    for (const key in record) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        continue;
      }
      const propVal = record[key];
      if (propVal === undefined || typeof propVal === "function" || typeof propVal === "symbol") {
        continue;
      }
      if (written >= MAX_PREVIEW_ENTRIES) {
        state.truncated = true;
        return;
      }
      if (written > 0 && !appendPreview(state, ",")) {
        return;
      }
      writeJsonStringBounded(state, key);
      if (!appendPreview(state, ":")) {
        return;
      }
      writePreviewValue(state, propVal, depth + 1);
      if (state.truncated) {
        return;
      }
      written += 1;
    }
    appendPreview(state, "}");
  } finally {
    state.seen.delete(value);
  }
}

function formatParamsPreview(params: unknown): string {
  try {
    const state: PreviewState = {
      out: "",
      budget: MAX_PARAMS_PREVIEW_CHARS - 3,
      truncated: false,
      seen: new WeakSet<object>(),
    };
    writePreviewValue(state, params ?? {}, 0);
    if (!state.truncated) {
      return state.out;
    }
    return `${truncateSurrogateSafe(state.out, MAX_PARAMS_PREVIEW_CHARS - 3)}...`;
  } catch {
    return "[unserializable]";
  }
}

function normalizeApprovalTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) {
    return DEFAULT_APPROVAL_TIMEOUT_MS;
  }
  if (!Number.isFinite(raw) || raw < 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "approvalTimeoutMs must be a non-negative finite number",
    );
  }
  return Math.min(Math.floor(raw), MAX_TIMEOUT_MS);
}

function normalizeHandshakeTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) {
    return DEFAULT_HANDSHAKE_TIMEOUT_MS;
  }
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "handshakeTimeoutMs must be a positive finite number",
    );
  }
  return Math.min(Math.floor(raw), MAX_TIMEOUT_MS);
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function hasNonEmptyOriginHeader(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return true;
  }
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === "origin" && (req.rawHeaders[i + 1]?.length ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

function sendJson(ws: WebSocket, payload: unknown): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState !== WebSocket.OPEN) {
      resolve();
      return;
    }
    try {
      ws.send(JSON.stringify(payload), () => {
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function sendTransportError(ws: WebSocket, code: PulseErrorCode, message: string): Promise<void> {
  const frame: TransportErrorFrame = {
    v: 1,
    type: "transport_error",
    code,
    message,
  };
  return sendJson(ws, frame);
}

function closeSocketGracefully(ws: WebSocket, code: number, reason: string): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      ws.terminate();
      finish();
    }, CLOSE_GRACE_MS);
    timer.unref?.();

    ws.once("close", finish);
    try {
      ws.close(code, reason);
    } catch {
      ws.terminate();
      finish();
    }
  });
}

/** Loopback-only encrypted WebSocket RPC server with single-flight FIFO execution. */
export class PulsePanelServer {
  private readonly app: PulseAppId;
  private readonly adapter: HostAdapter;
  private readonly secretStore: SecretStore;
  private readonly requestedPort: number;
  private readonly discoveryFilePath?: string;
  private readonly approvalTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly approvalGate?: ApprovalGate;
  private readonly resolveMethodTier?: (method: string, params?: unknown) => PermissionTier;
  private readonly now: () => number;
  private readonly replayGuard = new ReplayGuard();
  private readonly actionLogListeners = new Set<(entry: ActionLogEntry) => void>();
  private readonly connectedClientsListeners = new Set<(clientIds: string[]) => void>();
  private readonly activeSockets = new Set<WebSocket>();
  private readonly socketSessions = new Map<WebSocket, SocketSessionState>();
  private readonly socketsByClient = new Map<string, Set<WebSocket>>();
  private readonly clientBySocket = new WeakMap<WebSocket, string>();
  private readonly revokedSockets = new WeakSet<WebSocket>();
  private readonly revokedNoticeSent = new WeakSet<WebSocket>();
  private readonly revocationEpoch = new Map<string, number>();
  private readonly socketQueues = new WeakMap<WebSocket, Promise<void>>();
  private readonly pendingApprovals = new Set<PendingApprovalEntry>();

  private confirmMutations: boolean;
  private allowDestructive: boolean;
  private approveAllUntil: number | null = null;
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort: number | null = null;
  private fifoQueue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(opts: PulsePanelServerOptions) {
    this.app = opts.app;
    this.adapter = opts.adapter;
    this.secretStore = opts.secretStore;
    this.requestedPort = opts.port ?? DEFAULT_PORTS[opts.app];
    this.discoveryFilePath = opts.discoveryFilePath;
    this.confirmMutations = opts.confirmMutations ?? false;
    this.allowDestructive = opts.allowDestructive ?? false;
    this.approvalTimeoutMs = normalizeApprovalTimeoutMs(opts.approvalTimeoutMs);
    this.handshakeTimeoutMs = normalizeHandshakeTimeoutMs(opts.handshakeTimeoutMs);
    this.approvalGate = opts.approvalGate;
    this.resolveMethodTier = opts.resolveMethodTier;
    this.now = opts.now ?? (() => Date.now());
  }

  setConfirmMutations(enabled: boolean): void {
    this.confirmMutations = enabled;
  }

  setAllowDestructive(enabled: boolean): void {
    this.allowDestructive = enabled;
  }

  grantFiveMinuteApproval(): void {
    this.approveAllUntil = this.now() + FIVE_MINUTES_MS;
  }

  clearFiveMinuteApproval(): void {
    this.approveAllUntil = null;
  }

  getSecurityPolicy(): {
    confirmMutations: boolean;
    allowDestructive: boolean;
    approveAllUntil: number | null;
  } {
    return {
      confirmMutations: this.confirmMutations,
      allowDestructive: this.allowDestructive,
      approveAllUntil: this.isFiveMinuteApprovalActive() ? this.approveAllUntil : null,
    };
  }

  private isFiveMinuteApprovalActive(): boolean {
    if (this.approveAllUntil === null) {
      return false;
    }
    if (this.now() <= this.approveAllUntil) {
      return true;
    }
    this.approveAllUntil = null;
    return false;
  }

  private cancelPendingApprovals(predicate: (entry: PendingApprovalEntry) => boolean): void {
    for (const entry of [...this.pendingApprovals]) {
      if (predicate(entry)) {
        entry.cancel();
      }
    }
  }

  private waitForApproval(
    ws: WebSocket,
    clientId: string,
    request: ApprovalRequest,
  ): Promise<ApprovalOutcome> {
    const gate = this.approvalGate;
    if (gate === undefined) {
      return Promise.resolve({ kind: "error" });
    }

    return new Promise<ApprovalOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const entry: PendingApprovalEntry = {
        ws,
        clientId,
        cancel: () => {
          finish({ kind: "cancelled" });
        },
      };

      const finish = (outcome: ApprovalOutcome): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingApprovals.delete(entry);
        resolve(outcome);
      };

      this.pendingApprovals.add(entry);

      timer = setTimeout(() => {
        finish({ kind: "timeout" });
      }, this.approvalTimeoutMs);

      Promise.resolve()
        .then(() => gate(request))
        .then(
          (decision) => {
            if (decision === "approve" || decision === "approve_5m" || decision === "reject") {
              finish({ kind: "decision", decision });
            } else {
              finish({ kind: "error" });
            }
          },
          () => {
            finish({ kind: "error" });
          },
        );
    });
  }

  onActionLog(listener: (entry: ActionLogEntry) => void): () => void {
    this.actionLogListeners.add(listener);
    return () => {
      this.actionLogListeners.delete(listener);
    };
  }

  getConnectedClientIds(): string[] {
    return [...this.socketsByClient.keys()].sort();
  }

  onConnectedClientsChange(listener: (clientIds: string[]) => void): () => void {
    this.connectedClientsListeners.add(listener);
    return () => {
      this.connectedClientsListeners.delete(listener);
    };
  }

  runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.fifoQueue.then(fn, fn);
    this.fifoQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private getRevocationEpoch(clientId: string): number {
    return this.revocationEpoch.get(clientId) ?? 0;
  }

  private isRevoked(ws: WebSocket, clientId: string, expectedEpoch: number): boolean {
    return this.revokedSockets.has(ws) || this.getRevocationEpoch(clientId) !== expectedEpoch;
  }

  private emitActionLog(entry: ActionLogEntry): void {
    for (const listener of this.actionLogListeners) {
      try {
        listener(entry);
      } catch {
        // Isolate listener errors from RPC processing.
      }
    }
  }

  private emitConnectedClients(): void {
    const clientIds = this.getConnectedClientIds();
    for (const listener of this.connectedClientsListeners) {
      try {
        listener([...clientIds]);
      } catch {
        // Isolate listener errors from transport handling.
      }
    }
  }

  private trackAuthenticatedSocket(ws: WebSocket, clientId: string): void {
    if (this.revokedSockets.has(ws)) {
      return;
    }
    const existingClient = this.clientBySocket.get(ws);
    if (existingClient === clientId) {
      return;
    }
    let changed = false;
    if (existingClient !== undefined) {
      changed = this.untrackClientSocket(ws, existingClient) || changed;
    }
    this.clientBySocket.set(ws, clientId);
    let set = this.socketsByClient.get(clientId);
    if (set === undefined) {
      set = new Set<WebSocket>();
      this.socketsByClient.set(clientId, set);
      changed = true;
    }
    set.add(ws);
    if (changed) {
      this.emitConnectedClients();
    }
  }

  private untrackClientSocket(ws: WebSocket, clientId: string): boolean {
    const set = this.socketsByClient.get(clientId);
    if (set === undefined) {
      return false;
    }
    set.delete(ws);
    if (set.size === 0) {
      this.socketsByClient.delete(clientId);
      return true;
    }
    return false;
  }

  private scrubSocketSession(ws: WebSocket): void {
    const session = this.socketSessions.get(ws);
    if (session === undefined) {
      return;
    }
    this.socketSessions.delete(ws);
    if (session.phase === "awaiting_hello") {
      clearTimeout(session.handshakeTimer);
    } else if (session.phase === "awaiting_auth") {
      clearTimeout(session.handshakeTimer);
      session.pendingSessionKey.fill(0);
    } else if (session.phase === "sending_ready") {
      session.pendingSessionKey.fill(0);
    } else {
      session.sessionKey.fill(0);
    }
  }

  private async closeAsRevoked(ws: WebSocket, message: string): Promise<void> {
    this.revokedSockets.add(ws);
    this.scrubSocketSession(ws);
    const clientId = this.clientBySocket.get(ws);
    if (clientId !== undefined && this.untrackClientSocket(ws, clientId)) {
      this.emitConnectedClients();
    }
    if (!this.revokedNoticeSent.has(ws)) {
      this.revokedNoticeSent.add(ws);
      await sendTransportError(ws, "ERR_AUTH_REVOKED", message);
    }
    await closeSocketGracefully(ws, REVOKED_CLOSE_CODE, "ERR_AUTH_REVOKED");
  }

  private enqueueFifo(task: () => Promise<void>): Promise<void> {
    return this.runSerialized(task);
  }

  async sendNotification(
    ws: WebSocket,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    const notification: RpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (!RpcNotificationSchema.safeParse(notification).success) {
      throw new PulseError("ERR_INVALID_PARAMS", "Invalid RPC notification");
    }
    if (this.stopped || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const session = this.socketSessions.get(ws);
    if (session === undefined || session.phase !== "ready") {
      return;
    }
    if (this.isRevoked(ws, session.clientId, session.observedEpoch)) {
      return;
    }

    if (typeof this.secretStore.hasAgentSecret === "function") {
      let exists: boolean;
      try {
        exists = await this.secretStore.hasAgentSecret(this.app, session.clientId);
      } catch {
        return;
      }
      if (
        this.stopped ||
        ws.readyState !== WebSocket.OPEN ||
        this.socketSessions.get(ws) !== session ||
        this.isRevoked(ws, session.clientId, session.observedEpoch)
      ) {
        return;
      }
      if (!exists) {
        await this.closeAsRevoked(ws, "Agent credential is missing or revoked");
        return;
      }
    }

    // Re-verify session identity synchronously before reading sessionKey so a scrubbed buffer is never used.
    if (
      this.stopped ||
      ws.readyState !== WebSocket.OPEN ||
      this.socketSessions.get(ws) !== session ||
      this.isRevoked(ws, session.clientId, session.observedEpoch)
    ) {
      return;
    }

    let envelope;
    try {
      envelope = encryptFrame(notification, {
        clientId: session.clientId,
        secret: session.sessionKey,
      });
    } catch {
      return;
    }

    if (
      this.stopped ||
      ws.readyState !== WebSocket.OPEN ||
      this.socketSessions.get(ws) !== session ||
      this.isRevoked(ws, session.clientId, session.observedEpoch)
    ) {
      return;
    }
    await sendJson(ws, envelope);
  }

  async broadcastNotification(method: string, params?: Record<string, unknown>): Promise<void> {
    const notification: RpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (!RpcNotificationSchema.safeParse(notification).success) {
      throw new PulseError("ERR_INVALID_PARAMS", "Invalid RPC notification");
    }
    if (this.stopped) {
      return;
    }
    const targets: WebSocket[] = [];
    for (const [ws, session] of this.socketSessions) {
      if (
        session.phase === "ready" &&
        ws.readyState === WebSocket.OPEN &&
        !this.isRevoked(ws, session.clientId, session.observedEpoch)
      ) {
        targets.push(ws);
      }
    }
    await Promise.all(targets.map((ws) => this.sendNotification(ws, method, params)));
  }

  private handleConnection(ws: WebSocket): void {
    this.activeSockets.add(ws);
    this.socketQueues.set(ws, Promise.resolve());

    const handshakeTimer = setTimeout(() => {
      const current = this.socketSessions.get(ws);
      if (current === undefined || current.phase === "ready") {
        return;
      }
      this.scrubSocketSession(ws);
      void sendTransportError(ws, "ERR_TIMEOUT", "Session handshake timed out").finally(() =>
        closeSocketGracefully(ws, HANDSHAKE_TIMEOUT_CLOSE_CODE, "ERR_TIMEOUT"),
      );
    }, this.handshakeTimeoutMs);
    handshakeTimer.unref?.();
    this.socketSessions.set(ws, { phase: "awaiting_hello", handshakeTimer });

    ws.on("close", () => {
      this.scrubSocketSession(ws);
      this.activeSockets.delete(ws);
      this.cancelPendingApprovals((entry) => entry.ws === ws);
      const clientId = this.clientBySocket.get(ws);
      if (clientId !== undefined) {
        const removedClient = this.untrackClientSocket(ws, clientId);
        this.clientBySocket.delete(ws);
        if (removedClient) {
          this.emitConnectedClients();
        }
      }
    });

    ws.on("error", () => {
      // Scrub session key material immediately on fatal socket error and prevent unhandled crashes.
      this.scrubSocketSession(ws);
    });

    ws.on("message", (data) => {
      const previous = this.socketQueues.get(ws) ?? Promise.resolve();
      const next = previous
        .then(() => this.handleMessage(ws, data))
        .catch(async () => {
          if (!this.stopped && ws.readyState === WebSocket.OPEN && !this.revokedSockets.has(ws)) {
            await sendTransportError(ws, "ERR_HOST_EXECUTION", "Internal server error");
          }
        });
      this.socketQueues.set(ws, next);
    });
  }

  private async failHandshake(
    ws: WebSocket,
    code: PulseErrorCode,
    message: string,
    closeCode = AUTH_INVALID_CLOSE_CODE,
  ): Promise<void> {
    this.scrubSocketSession(ws);
    await sendTransportError(ws, code, message);
    await closeSocketGracefully(ws, closeCode, code);
  }

  private async handleHandshakeHello(
    ws: WebSocket,
    session: Extract<SocketSessionState, { phase: "awaiting_hello" }>,
    parsedJson: unknown,
  ): Promise<void> {
    const helloResult = SessionHelloFrameSchema.safeParse(parsedJson);
    if (!helloResult.success) {
      await this.failHandshake(ws, "ERR_AUTH_INVALID", "Session handshake required");
      return;
    }

    const { clientId, clientNonce } = helloResult.data;
    const observedEpoch = this.getRevocationEpoch(clientId);

    let masterSecret: Buffer | null;
    try {
      masterSecret = await this.secretStore.getAgentSecret(this.app, clientId);
    } catch (err) {
      if (
        this.stopped ||
        ws.readyState !== WebSocket.OPEN ||
        this.socketSessions.get(ws) !== session
      ) {
        if (this.socketSessions.get(ws) === session) {
          this.scrubSocketSession(ws);
        }
        return;
      }
      const code = err instanceof PulseError ? err.code : "ERR_HOST_EXECUTION";
      await this.failHandshake(ws, code, "Failed to load agent credential", 1011);
      return;
    }

    if (
      this.stopped ||
      ws.readyState !== WebSocket.OPEN ||
      this.socketSessions.get(ws) !== session
    ) {
      masterSecret?.fill(0);
      if (this.socketSessions.get(ws) === session) {
        this.scrubSocketSession(ws);
      }
      return;
    }

    if (this.isRevoked(ws, clientId, observedEpoch) || masterSecret === null) {
      masterSecret?.fill(0);
      await this.closeAsRevoked(ws, "Agent credential is missing or revoked");
      return;
    }

    let serverNonce: string;
    let serverMac: string;
    let expectedClientMac: string;
    let pendingSessionKey: Buffer;
    try {
      serverNonce = generateHandshakeNonce();
      const ctx = { app: this.app, clientId, clientNonce, serverNonce };
      serverMac = computeServerHandshakeMac(masterSecret, ctx);
      expectedClientMac = computeClientHandshakeMac(masterSecret, ctx);
      pendingSessionKey = deriveSessionKey(masterSecret, ctx);
    } catch {
      await this.failHandshake(ws, "ERR_AUTH_INVALID", "Session handshake failed");
      return;
    } finally {
      masterSecret.fill(0);
    }

    if (
      this.stopped ||
      ws.readyState !== WebSocket.OPEN ||
      this.socketSessions.get(ws) !== session
    ) {
      pendingSessionKey.fill(0);
      return;
    }

    if (this.isRevoked(ws, clientId, observedEpoch)) {
      pendingSessionKey.fill(0);
      await this.closeAsRevoked(ws, "Client revoked");
      return;
    }

    this.socketSessions.set(ws, {
      phase: "awaiting_auth",
      handshakeTimer: session.handshakeTimer,
      clientId,
      observedEpoch,
      expectedClientMac,
      pendingSessionKey,
    });

    const challenge: SessionChallengeFrame = {
      v: SESSION_PROTOCOL_VERSION,
      type: "session_challenge",
      app: this.app,
      clientId,
      serverNonce,
      serverMac,
    };
    await sendJson(ws, challenge);
  }

  private async handleHandshakeAuth(
    ws: WebSocket,
    session: Extract<SocketSessionState, { phase: "awaiting_auth" }>,
    parsedJson: unknown,
  ): Promise<void> {
    const authResult = SessionAuthFrameSchema.safeParse(parsedJson);
    if (
      !authResult.success ||
      authResult.data.clientId !== session.clientId ||
      !verifyHandshakeMac(session.expectedClientMac, authResult.data.clientMac)
    ) {
      await this.failHandshake(ws, "ERR_AUTH_INVALID", "Session handshake authentication failed");
      return;
    }

    if (!(await this.verifyActiveCredential(ws, session.clientId, session.observedEpoch))) {
      if (this.socketSessions.get(ws) === session) {
        this.scrubSocketSession(ws);
        await closeSocketGracefully(ws, 1011, "ERR_HOST_EXECUTION");
      }
      return;
    }

    if (
      this.stopped ||
      ws.readyState !== WebSocket.OPEN ||
      this.socketSessions.get(ws) !== session
    ) {
      if (this.socketSessions.get(ws) === session) {
        this.scrubSocketSession(ws);
      }
      return;
    }

    clearTimeout(session.handshakeTimer);
    const sessionId = randomUUID();
    const sendingState: Extract<SocketSessionState, { phase: "sending_ready" }> = {
      phase: "sending_ready",
      clientId: session.clientId,
      observedEpoch: session.observedEpoch,
      pendingSessionKey: session.pendingSessionKey,
    };
    this.socketSessions.set(ws, sendingState);

    const ready: SessionReadyFrame = {
      v: SESSION_PROTOCOL_VERSION,
      type: "session_ready",
      app: this.app,
      clientId: session.clientId,
      sessionId,
    };
    await sendJson(ws, ready);

    if (
      this.stopped ||
      ws.readyState !== WebSocket.OPEN ||
      this.socketSessions.get(ws) !== sendingState ||
      this.isRevoked(ws, session.clientId, session.observedEpoch)
    ) {
      if (this.socketSessions.get(ws) === sendingState) {
        this.scrubSocketSession(ws);
      }
      return;
    }

    this.socketSessions.set(ws, {
      phase: "ready",
      clientId: session.clientId,
      observedEpoch: session.observedEpoch,
      sessionId,
      sessionKey: sendingState.pendingSessionKey,
    });
    this.trackAuthenticatedSocket(ws, session.clientId);
  }

  private async handleMessage(ws: WebSocket, data: RawData): Promise<void> {
    if (this.stopped || ws.readyState !== WebSocket.OPEN || this.revokedSockets.has(ws)) {
      return;
    }

    const session = this.socketSessions.get(ws);
    if (session === undefined) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToString(data));
    } catch {
      if (session.phase !== "ready") {
        await this.failHandshake(ws, "ERR_AUTH_INVALID", "Malformed handshake frame");
        return;
      }
      await sendTransportError(ws, "ERR_AUTH_INVALID", "Malformed encrypted frame envelope");
      return;
    }

    if (session.phase === "awaiting_hello") {
      await this.handleHandshakeHello(ws, session, parsedJson);
      return;
    }

    if (session.phase === "awaiting_auth") {
      await this.handleHandshakeAuth(ws, session, parsedJson);
      return;
    }

    if (session.phase !== "ready") {
      await this.failHandshake(ws, "ERR_AUTH_INVALID", "Session handshake not complete");
      return;
    }

    const envResult = EncryptedFrameEnvelopeSchema.safeParse(parsedJson);
    if (!envResult.success) {
      await sendTransportError(ws, "ERR_AUTH_INVALID", "Malformed encrypted frame envelope");
      return;
    }
    const envelope = envResult.data;

    if (envelope.clientId !== session.clientId) {
      await sendTransportError(ws, "ERR_AUTH_INVALID", "Frame clientId does not match session");
      return;
    }

    if (this.isRevoked(ws, session.clientId, session.observedEpoch)) {
      await this.closeAsRevoked(ws, "Client revoked");
      return;
    }

    let decrypted: unknown;
    try {
      decrypted = decryptFrame(envelope, {
        secret: session.sessionKey,
        replayGuard: this.replayGuard,
      });
    } catch (err) {
      if (err instanceof PulseError) {
        await sendTransportError(ws, err.code, err.message);
      } else {
        await sendTransportError(ws, "ERR_AUTH_INVALID", "Frame authentication failed");
      }
      return;
    }

    if (this.isRevoked(ws, session.clientId, session.observedEpoch)) {
      await this.closeAsRevoked(ws, "Client revoked");
      return;
    }

    const reqResult = RpcRequestSchema.safeParse(decrypted);
    if (!reqResult.success) {
      await sendTransportError(ws, "ERR_INVALID_PARAMS", "Invalid RPC request frame");
      return;
    }
    const rpcRequest: RpcRequest = reqResult.data;

    await this.enqueueFifo(() =>
      this.executeRequest(ws, session.clientId, rpcRequest, session.observedEpoch),
    );
  }

  private async sendEncryptedResponse(
    ws: WebSocket,
    clientId: string,
    observedEpoch: number,
    response: RpcResponse,
  ): Promise<void> {
    if (this.stopped || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (this.isRevoked(ws, clientId, observedEpoch)) {
      await this.closeAsRevoked(ws, "Client revoked");
      return;
    }

    const session = this.socketSessions.get(ws);
    if (session === undefined || session.phase !== "ready" || session.clientId !== clientId) {
      return;
    }

    let encryptedResponse;
    try {
      encryptedResponse = encryptFrame(response, { clientId, secret: session.sessionKey });
    } catch {
      await sendTransportError(ws, "ERR_HOST_EXECUTION", "Failed to encrypt response frame");
      return;
    }

    await sendJson(ws, encryptedResponse);
  }

  private async verifyActiveCredential(
    ws: WebSocket,
    clientId: string,
    observedEpoch: number,
  ): Promise<boolean> {
    if (this.isRevoked(ws, clientId, observedEpoch)) {
      await this.closeAsRevoked(ws, "Client revoked");
      return false;
    }

    if (typeof this.secretStore.hasAgentSecret === "function") {
      let exists: boolean;
      try {
        exists = await this.secretStore.hasAgentSecret(this.app, clientId);
      } catch (err) {
        const code = err instanceof PulseError ? err.code : "ERR_HOST_EXECUTION";
        await sendTransportError(ws, code, "Failed to verify agent credential");
        return false;
      }
      if (this.isRevoked(ws, clientId, observedEpoch) || !exists) {
        await this.closeAsRevoked(ws, "Agent credential is missing or revoked");
        return false;
      }
      return true;
    }

    let activeSecretCheck: Buffer | null;
    try {
      activeSecretCheck = await this.secretStore.getAgentSecret(this.app, clientId);
    } catch (err) {
      const code = err instanceof PulseError ? err.code : "ERR_HOST_EXECUTION";
      await sendTransportError(ws, code, "Failed to verify agent credential");
      return false;
    }
    if (this.isRevoked(ws, clientId, observedEpoch) || activeSecretCheck === null) {
      activeSecretCheck?.fill(0);
      await this.closeAsRevoked(ws, "Agent credential is missing or revoked");
      return false;
    }
    activeSecretCheck.fill(0);
    return true;
  }

  private async executeRequest(
    ws: WebSocket,
    clientId: string,
    rpcRequest: RpcRequest,
    observedEpoch: number,
  ): Promise<void> {
    if (this.stopped || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (!(await this.verifyActiveCredential(ws, clientId, observedEpoch))) {
      return;
    }

    const requestId = String(rpcRequest.id);
    const startedAt = this.now();
    const effectiveTier: PermissionTier = this.resolveMethodTier
      ? maxPermissionTier(
          this.resolveMethodTier(rpcRequest.method, rpcRequest.params),
          rpcRequest.tier,
        )
      : rpcRequest.tier;

    const emitBlockedAndReply = async (code: PulseErrorCode, message: string): Promise<void> => {
      this.emitActionLog({
        id: requestId,
        app: this.app,
        clientId,
        method: rpcRequest.method,
        tier: effectiveTier,
        summary: rpcRequest.method,
        status: "blocked",
        startedAt,
        durationMs: Math.max(0, this.now() - startedAt),
        errorCode: code,
        errorMessage: message,
      });
      await this.sendEncryptedResponse(ws, clientId, observedEpoch, {
        jsonrpc: "2.0",
        id: rpcRequest.id,
        error: { code, message },
      });
    };

    if (effectiveTier === "destructive" && !this.allowDestructive) {
      await emitBlockedAndReply("ERR_PERMISSION_DENIED", "Destructive actions are disabled");
      return;
    }

    const needsApproval =
      effectiveTier === "destructive" ||
      (this.confirmMutations && effectiveTier === "mutate" && !this.isFiveMinuteApprovalActive());

    if (needsApproval) {
      if (this.approvalGate === undefined) {
        await emitBlockedAndReply("ERR_PERMISSION_DENIED", "Approval gate is not configured");
        return;
      }

      const approvalRequest: ApprovalRequest = {
        requestId,
        clientId,
        method: rpcRequest.method,
        tier: effectiveTier,
        summary: rpcRequest.method,
        paramsPreview: formatParamsPreview(rpcRequest.params),
        requestedAt: startedAt,
      };
      const outcome = await this.waitForApproval(ws, clientId, approvalRequest);

      if (this.stopped) {
        return;
      }
      if (outcome.kind === "cancelled") {
        if (this.isRevoked(ws, clientId, observedEpoch)) {
          await this.closeAsRevoked(ws, "Client revoked");
          return;
        }
        await emitBlockedAndReply("ERR_PERMISSION_DENIED", "Approval request cancelled");
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (this.isRevoked(ws, clientId, observedEpoch)) {
        await this.closeAsRevoked(ws, "Client revoked");
        return;
      }
      if (outcome.kind === "timeout") {
        await emitBlockedAndReply("ERR_APPROVAL_TIMEOUT", "Approval request timed out");
        return;
      }
      if (outcome.kind === "error") {
        await emitBlockedAndReply("ERR_PERMISSION_DENIED", "Approval request failed");
        return;
      }
      if (outcome.decision === "reject") {
        await emitBlockedAndReply("ERR_PERMISSION_DENIED", "Action rejected by user");
        return;
      }

      if (!(await this.verifyActiveCredential(ws, clientId, observedEpoch))) {
        return;
      }
      if (this.stopped || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (effectiveTier === "destructive" && !this.allowDestructive) {
        await emitBlockedAndReply("ERR_PERMISSION_DENIED", "Destructive actions are disabled");
        return;
      }

      if (
        outcome.decision === "approve_5m" &&
        effectiveTier === "mutate" &&
        this.confirmMutations
      ) {
        this.grantFiveMinuteApproval();
      }
    }

    this.emitActionLog({
      id: requestId,
      app: this.app,
      clientId,
      method: rpcRequest.method,
      tier: effectiveTier,
      summary: rpcRequest.method,
      status: "running",
      startedAt,
    });

    let response: RpcResponse;
    try {
      const result = await this.adapter.execute(rpcRequest.method, rpcRequest.params ?? {}, {
        requestId,
        clientId,
        tier: effectiveTier,
      });
      response = {
        jsonrpc: "2.0",
        id: rpcRequest.id,
        result: result === undefined ? null : result,
      };
      // Verify serializability before emitting success status.
      JSON.stringify(response);
      this.emitActionLog({
        id: requestId,
        app: this.app,
        clientId,
        method: rpcRequest.method,
        tier: effectiveTier,
        summary: rpcRequest.method,
        status: "success",
        startedAt,
        durationMs: Math.max(0, this.now() - startedAt),
      });
    } catch (err) {
      const rpcError =
        err instanceof PulseError
          ? err.toRpcError()
          : {
              code: "ERR_HOST_EXECUTION" as const,
              message:
                err instanceof Error && err.message.length > 0
                  ? err.message
                  : "Host execution failed",
            };
      response = {
        jsonrpc: "2.0",
        id: rpcRequest.id,
        error: rpcError,
      };
      this.emitActionLog({
        id: requestId,
        app: this.app,
        clientId,
        method: rpcRequest.method,
        tier: effectiveTier,
        summary: rpcRequest.method,
        status: "error",
        startedAt,
        durationMs: Math.max(0, this.now() - startedAt),
        errorCode: rpcError.code,
        errorMessage: rpcError.message,
      });
    }

    await this.sendEncryptedResponse(ws, clientId, observedEpoch, response);
  }

  async start(): Promise<{ port: number }> {
    if (this.httpServer !== null && this.boundPort !== null) {
      return { port: this.boundPort };
    }

    this.stopped = false;
    const httpServer = createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
    });

    wss.on("connection", (ws) => {
      this.handleConnection(ws);
    });

    httpServer.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on("error", () => {
        if (!socket.destroyed) {
          socket.destroy();
        }
      });

      if (hasNonEmptyOriginHeader(req)) {
        if (!socket.destroyed && socket.writable) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => {
            if (!socket.destroyed) {
              socket.destroy();
            }
          });
        } else if (!socket.destroyed) {
          socket.destroy();
        }
        return;
      }

      if (socket.destroyed) {
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off("listening", onListening);
        reject(
          new PulseError(
            "ERR_HOST_EXECUTION",
            `Failed to start ${this.app} panel server on ${LOOPBACK_HOST}:${this.requestedPort}`,
            undefined,
            { cause: err },
          ),
        );
      };
      const onListening = () => {
        httpServer.off("error", onError);
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(this.requestedPort, LOOPBACK_HOST);
    });

    const address = httpServer.address();
    if (address === null || typeof address === "string") {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      throw new PulseError("ERR_HOST_EXECUTION", "Panel server failed to resolve TCP port");
    }

    this.httpServer = httpServer;
    this.wss = wss;
    this.boundPort = address.port;

    if (this.discoveryFilePath !== undefined) {
      try {
        await writeEndpointDiscovery(this.discoveryFilePath, {
          app: this.app,
          host: LOOPBACK_HOST,
          port: address.port,
          pid: process.pid,
          updatedAt: Date.now(),
        });
      } catch (err) {
        await this.stop();
        throw err;
      }
    }

    return { port: address.port };
  }

  async revokeClient(clientId: string): Promise<void> {
    this.revocationEpoch.set(clientId, this.getRevocationEpoch(clientId) + 1);
    this.clearFiveMinuteApproval();
    const targetSet = new Set<WebSocket>();
    const sockets = this.socketsByClient.get(clientId);
    if (sockets !== undefined) {
      for (const ws of sockets) {
        targetSet.add(ws);
      }
    }
    for (const [ws, session] of this.socketSessions) {
      if (session.phase !== "awaiting_hello" && session.clientId === clientId) {
        targetSet.add(ws);
      }
    }
    const targets = [...targetSet];
    for (const ws of targets) {
      this.revokedSockets.add(ws);
      this.scrubSocketSession(ws);
    }
    const hadClient = this.socketsByClient.delete(clientId);
    if (hadClient) {
      this.emitConnectedClients();
    }
    this.cancelPendingApprovals((entry) => entry.clientId === clientId);

    await this.secretStore.revokeAgentSecret(this.app, clientId);
    await Promise.all(targets.map((ws) => this.closeAsRevoked(ws, "Client revoked")));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelPendingApprovals(() => true);
    for (const ws of [...this.socketSessions.keys()]) {
      this.scrubSocketSession(ws);
    }
    const sockets = [...this.activeSockets];
    this.activeSockets.clear();
    const hadClients = this.socketsByClient.size > 0;
    this.socketsByClient.clear();
    if (hadClients) {
      this.emitConnectedClients();
    }

    await Promise.all(sockets.map((ws) => closeSocketGracefully(ws, 1001, "Server shutting down")));

    const wss = this.wss;
    const httpServer = this.httpServer;
    this.wss = null;
    this.httpServer = null;
    this.boundPort = null;

    if (wss !== null) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (httpServer !== null) {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  }
}
