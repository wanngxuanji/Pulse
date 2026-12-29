import { randomUUID } from "node:crypto";
import {
  EncryptedFrameEnvelopeSchema,
  PulseError,
  RpcNotificationSchema,
  RpcResponseSchema,
  SESSION_PROTOCOL_VERSION,
  SessionChallengeFrameSchema,
  SessionReadyFrameSchema,
  TransportErrorFrameSchema,
  type JsonRpcId,
  type PermissionTier,
  type PulseAppId,
  type RpcNotification,
  type RpcRequest,
  type SessionAuthFrame,
  type SessionHelloFrame,
} from "@pulse/protocol";
import { WebSocket, type RawData } from "ws";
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
import { DEFAULT_PORTS, readEndpointDiscovery } from "./discovery.js";

const LOOPBACK_HOST = "127.0.0.1" as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 200;

export interface PulseAgentClientOptions {
  app: PulseAppId;
  clientId: string;
  secretStore: SecretStore;
  port?: number;
  discoveryFilePath?: string;
  handshakeTimeoutMs?: number;
}

export interface AgentRequestOptions {
  tier?: PermissionTier;
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: PulseError) => void;
  timer: ReturnType<typeof setTimeout>;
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

/** Loopback-only encrypted WebSocket RPC client for Pulse host panels. */
export class PulseAgentClient {
  private readonly app: PulseAppId;
  private readonly clientId: string;
  private readonly secretStore: SecretStore;
  private readonly explicitPort?: number;
  private readonly discoveryFilePath?: string;
  private readonly handshakeTimeoutMs: number;
  private readonly replayGuard = new ReplayGuard();
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly notificationListeners = new Set<(notification: RpcNotification) => void>();

  private ws: WebSocket | null = null;
  private sessionKey: Buffer | null = null;
  private sessionId: string | null = null;
  private messageQueue: Promise<void> = Promise.resolve();
  private connectingPromise: Promise<void> | null = null;
  private abortInFlightConnect: (() => void) | null = null;
  private connectGeneration = 0;

  constructor(opts: PulseAgentClientOptions) {
    const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    if (!Number.isFinite(handshakeTimeoutMs) || handshakeTimeoutMs <= 0) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "handshakeTimeoutMs must be a positive finite number",
      );
    }
    this.app = opts.app;
    this.clientId = opts.clientId;
    this.secretStore = opts.secretStore;
    this.explicitPort = opts.port;
    this.discoveryFilePath = opts.discoveryFilePath;
    this.handshakeTimeoutMs = Math.floor(handshakeTimeoutMs);
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  onNotification(listener: (notification: RpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  private emitNotification(notification: RpcNotification): void {
    for (const listener of this.notificationListeners) {
      try {
        listener(notification);
      } catch {
        // Isolate notification listener errors from transport handling.
      }
    }
  }

  private scrubSessionKey(): void {
    if (this.sessionKey !== null) {
      this.sessionKey.fill(0);
      this.sessionKey = null;
    }
    this.sessionId = null;
  }

  private rejectAllPending(err: PulseError): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private async resolvePort(): Promise<number> {
    if (this.explicitPort !== undefined) {
      return this.explicitPort;
    }
    if (this.discoveryFilePath !== undefined) {
      const record = await readEndpointDiscovery(this.discoveryFilePath, this.app);
      if (record === null) {
        throw new PulseError(
          "ERR_HOST_UNREACHABLE",
          `No reachable endpoint discovered for ${this.app}`,
        );
      }
      return record.port;
    }
    return DEFAULT_PORTS[this.app];
  }

  private handleRuntimeMessage(socket: WebSocket, data: RawData): void {
    if (this.ws !== socket) {
      return;
    }

    const rawText = rawDataToString(data);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      this.messageQueue = this.messageQueue
        .then(() => {
          if (this.ws !== socket) {
            return;
          }
          this.rejectAllPending(new PulseError("ERR_AUTH_INVALID", "Malformed response frame"));
        })
        .catch(() => {});
      return;
    }

    const transportErrResult = TransportErrorFrameSchema.safeParse(parsedJson);
    if (transportErrResult.success) {
      if (this.ws !== socket) {
        return;
      }
      const { code, message } = transportErrResult.data;
      this.rejectAllPending(new PulseError(code, message));
      return;
    }

    this.messageQueue = this.messageQueue
      .then(() => this.handleEncryptedMessage(socket, parsedJson))
      .catch(() => {
        // Errors reject pending requests inside handleEncryptedMessage.
      });
  }

  private attachRuntimeHandlers(socket: WebSocket, sessionKey: Buffer, sessionId: string): void {
    this.scrubSessionKey();
    this.ws = socket;
    this.sessionKey = sessionKey;
    this.sessionId = sessionId;
    this.messageQueue = Promise.resolve();

    socket.on("message", (data) => {
      this.handleRuntimeMessage(socket, data);
    });

    socket.on("error", () => {
      if (this.ws === socket) {
        this.scrubSessionKey();
      }
      // Handled via close event / ERR_HOST_UNREACHABLE.
    });

    socket.on("close", (code) => {
      if (this.ws !== socket) {
        return;
      }
      this.ws = null;
      this.scrubSessionKey();
      if (code === 4001) {
        this.rejectAllPending(
          new PulseError("ERR_AUTH_REVOKED", "Agent credential is missing or revoked"),
        );
        return;
      }
      this.rejectAllPending(
        new PulseError("ERR_HOST_UNREACHABLE", `Disconnected from ${this.app} host`),
      );
    });
  }

  async connect(): Promise<void> {
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.sessionKey !== null) {
      return;
    }
    if (this.connectingPromise !== null) {
      return this.connectingPromise;
    }

    const generation = ++this.connectGeneration;
    const connectPromise = this.performConnect(generation).finally(() => {
      if (this.connectingPromise === connectPromise) {
        this.connectingPromise = null;
      }
    });
    this.connectingPromise = connectPromise;
    return connectPromise;
  }

  private async performConnect(generation: number): Promise<void> {
    const port = await this.resolvePort();
    if (this.connectGeneration !== generation) {
      throw new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected");
    }

    const url = `ws://${LOOPBACK_HOST}:${port}`;
    const socket = new WebSocket(url);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let promotedToRuntime = false;
      let handshakePhase: "connecting" | "awaiting_challenge" | "awaiting_ready" = "connecting";
      let clientNonce = "";
      let derivedSessionKey: Buffer | null = null;
      let handshakeQueue: Promise<void> = Promise.resolve();
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimer = () => {
        if (handshakeTimer !== undefined) {
          clearTimeout(handshakeTimer);
          handshakeTimer = undefined;
        }
      };

      const removeHandshakeListeners = () => {
        socket.removeListener("open", onOpen);
        socket.removeListener("message", onHandshakeMessage);
        socket.removeListener("error", onHandshakeError);
        socket.removeListener("unexpected-response", onUnexpectedResponse);
        socket.removeListener("close", onHandshakeClose);
      };

      const clearAbortHook = () => {
        if (this.abortInFlightConnect === abortThisConnect) {
          this.abortInFlightConnect = null;
        }
      };

      const failHandshake = (err: PulseError) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimer();
        clearAbortHook();
        removeHandshakeListeners();
        if (derivedSessionKey !== null) {
          derivedSessionKey.fill(0);
          derivedSessionKey = null;
        }
        // Keep a no-op error listener attached before terminate() so teardown errors never go uncaught.
        socket.on("error", () => {});
        try {
          socket.terminate();
        } catch {
          // Ignore teardown errors on already-closed sockets.
        }
        reject(err);
      };

      const abortThisConnect = () => {
        failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected"));
      };
      this.abortInFlightConnect = abortThisConnect;

      // Arm handshake timeout immediately before TCP/HTTP upgrade completes so stalled servers never hang connect().
      handshakeTimer = setTimeout(() => {
        failHandshake(new PulseError("ERR_TIMEOUT", "Session handshake timed out"));
      }, this.handshakeTimeoutMs);
      handshakeTimer.unref?.();

      const failUnreachable = () => {
        failHandshake(
          new PulseError(
            "ERR_HOST_UNREACHABLE",
            `Unable to reach ${this.app} host at ${LOOPBACK_HOST}:${port}`,
          ),
        );
      };

      const processHandshakeMessage = async (data: RawData): Promise<void> => {
        // Route any frames that arrived in the same TCP chunk immediately after session_ready into runtime handling.
        if (promotedToRuntime) {
          this.handleRuntimeMessage(socket, data);
          return;
        }
        if (settled) {
          return;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawDataToString(data));
        } catch {
          failHandshake(new PulseError("ERR_AUTH_INVALID", "Malformed handshake frame"));
          return;
        }

        const transportErrResult = TransportErrorFrameSchema.safeParse(parsedJson);
        if (transportErrResult.success) {
          const { code, message } = transportErrResult.data;
          failHandshake(new PulseError(code, message));
          return;
        }

        if (handshakePhase === "awaiting_challenge") {
          const challengeResult = SessionChallengeFrameSchema.safeParse(parsedJson);
          if (
            !challengeResult.success ||
            challengeResult.data.app !== this.app ||
            challengeResult.data.clientId !== this.clientId
          ) {
            failHandshake(new PulseError("ERR_AUTH_INVALID", "Invalid session challenge frame"));
            return;
          }
          const challenge = challengeResult.data;

          let masterSecret: Buffer | null;
          try {
            masterSecret = await this.secretStore.getAgentSecret(this.app, this.clientId);
          } catch (err) {
            failHandshake(
              err instanceof PulseError
                ? err
                : new PulseError("ERR_HOST_EXECUTION", "Failed to load agent credential"),
            );
            return;
          }

          if (settled || this.connectGeneration !== generation) {
            masterSecret?.fill(0);
            if (!settled) {
              failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected"));
            }
            return;
          }

          if (masterSecret === null) {
            failHandshake(
              new PulseError("ERR_AUTH_REVOKED", "Agent credential is missing or revoked"),
            );
            return;
          }

          let clientMac: string;
          let sessionKey: Buffer;
          try {
            const ctx = {
              app: this.app,
              clientId: this.clientId,
              clientNonce,
              serverNonce: challenge.serverNonce,
            };
            const expectedServerMac = computeServerHandshakeMac(masterSecret, ctx);
            if (!verifyHandshakeMac(expectedServerMac, challenge.serverMac)) {
              failHandshake(
                new PulseError("ERR_AUTH_INVALID", "Server handshake authentication failed"),
              );
              return;
            }
            clientMac = computeClientHandshakeMac(masterSecret, ctx);
            sessionKey = deriveSessionKey(masterSecret, ctx);
          } catch {
            failHandshake(new PulseError("ERR_AUTH_INVALID", "Session handshake failed"));
            return;
          } finally {
            masterSecret.fill(0);
          }

          if (
            settled ||
            this.connectGeneration !== generation ||
            socket.readyState !== WebSocket.OPEN
          ) {
            sessionKey.fill(0);
            if (!settled) {
              failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected"));
            }
            return;
          }

          derivedSessionKey = sessionKey;
          handshakePhase = "awaiting_ready";

          const authFrame: SessionAuthFrame = {
            v: SESSION_PROTOCOL_VERSION,
            type: "session_auth",
            clientId: this.clientId,
            clientMac,
          };
          socket.send(JSON.stringify(authFrame), (sendErr) => {
            if (sendErr) {
              failUnreachable();
            }
          });
          return;
        }

        if (handshakePhase === "awaiting_ready") {
          const readyResult = SessionReadyFrameSchema.safeParse(parsedJson);
          if (
            !readyResult.success ||
            readyResult.data.app !== this.app ||
            readyResult.data.clientId !== this.clientId ||
            derivedSessionKey === null
          ) {
            failHandshake(new PulseError("ERR_AUTH_INVALID", "Invalid session ready frame"));
            return;
          }

          if (this.connectGeneration !== generation) {
            failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected"));
            return;
          }

          settled = true;
          promotedToRuntime = true;
          clearTimer();
          clearAbortHook();
          removeHandshakeListeners();
          const finalSessionKey = derivedSessionKey;
          derivedSessionKey = null;
          this.attachRuntimeHandlers(socket, finalSessionKey, readyResult.data.sessionId);
          resolve();
        }
      };

      const onHandshakeMessage = (data: RawData) => {
        handshakeQueue = handshakeQueue
          .then(() => processHandshakeMessage(data))
          .catch((err) => {
            failHandshake(
              err instanceof PulseError
                ? err
                : new PulseError("ERR_AUTH_INVALID", "Session handshake failed"),
            );
          });
      };

      const onOpen = () => {
        if (settled || this.connectGeneration !== generation) {
          failHandshake(new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected"));
          return;
        }

        handshakePhase = "awaiting_challenge";
        clientNonce = generateHandshakeNonce();

        const helloFrame: SessionHelloFrame = {
          v: SESSION_PROTOCOL_VERSION,
          type: "session_hello",
          clientId: this.clientId,
          clientNonce,
        };
        socket.send(JSON.stringify(helloFrame), (sendErr) => {
          if (sendErr) {
            failUnreachable();
          }
        });
      };

      const onHandshakeError = () => failUnreachable();
      const onHandshakeClose = (code: number) => {
        if (code === 4001) {
          failHandshake(
            new PulseError("ERR_AUTH_REVOKED", "Agent credential is missing or revoked"),
          );
          return;
        }
        failUnreachable();
      };
      const onUnexpectedResponse = (_req: unknown, res: { resume(): void }) => {
        res.resume();
        failUnreachable();
      };

      socket.once("open", onOpen);
      socket.on("message", onHandshakeMessage);
      socket.once("error", onHandshakeError);
      socket.once("unexpected-response", onUnexpectedResponse);
      socket.once("close", onHandshakeClose);
    });
  }

  private async handleEncryptedMessage(socket: WebSocket, parsedJson: unknown): Promise<void> {
    if (this.ws !== socket || this.sessionKey === null) {
      return;
    }

    const envResult = EncryptedFrameEnvelopeSchema.safeParse(parsedJson);
    if (!envResult.success || envResult.data.clientId !== this.clientId) {
      this.rejectAllPending(new PulseError("ERR_AUTH_INVALID", "Malformed encrypted response"));
      return;
    }

    let decrypted: unknown;
    try {
      decrypted = decryptFrame(envResult.data, {
        secret: this.sessionKey,
        replayGuard: this.replayGuard,
      });
    } catch (err) {
      this.rejectAllPending(
        err instanceof PulseError
          ? err
          : new PulseError("ERR_AUTH_INVALID", "Response authentication failed"),
      );
      return;
    }

    const notificationResult = RpcNotificationSchema.safeParse(decrypted);
    if (notificationResult.success) {
      this.emitNotification(notificationResult.data);
      return;
    }

    const rpcResult = RpcResponseSchema.safeParse(decrypted);
    if (!rpcResult.success) {
      this.rejectAllPending(new PulseError("ERR_AUTH_INVALID", "Invalid RPC response frame"));
      return;
    }

    const response = rpcResult.data;
    if (response.id === null) {
      if ("error" in response) {
        this.rejectAllPending(
          new PulseError(response.error.code, response.error.message, response.error.details),
        );
      } else {
        this.rejectAllPending(new PulseError("ERR_AUTH_INVALID", "Invalid RPC response id"));
      }
      return;
    }

    const pendingEntry = this.pending.get(response.id);
    if (pendingEntry === undefined) {
      return;
    }
    clearTimeout(pendingEntry.timer);
    this.pending.delete(response.id);

    if ("error" in response) {
      pendingEntry.reject(
        new PulseError(response.error.code, response.error.message, response.error.details),
      );
      return;
    }

    pendingEntry.resolve(response.result);
  }

  async request<TParams, TResult>(
    method: string,
    params: TParams,
    opts: AgentRequestOptions = {},
  ): Promise<TResult> {
    const socket = this.ws;
    const sessionKey = this.sessionKey;
    if (socket === null || socket.readyState !== WebSocket.OPEN || sessionKey === null) {
      throw new PulseError("ERR_HOST_UNREACHABLE", `Not connected to ${this.app} host`);
    }

    const id = randomUUID();
    const tier = opts.tier ?? "read";
    const rpcRequest: RpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params: params as Record<string, unknown> } : {}),
      tier,
    };

    const envelope = encryptFrame(rpcRequest, { clientId: this.clientId, secret: sessionKey });

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return await new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const timeoutErr = new PulseError("ERR_TIMEOUT", `Request '${method}' timed out`);
        if (tier !== "read") {
          if (this.ws === socket) {
            this.ws = null;
            this.scrubSessionKey();
          }
          this.rejectAllPending(
            new PulseError("ERR_HOST_UNREACHABLE", `Disconnected from ${this.app} host`),
          );
          const terminateTimer = setTimeout(() => {
            socket.terminate();
          }, CLOSE_GRACE_MS);
          terminateTimer.unref?.();
          socket.once("close", () => clearTimeout(terminateTimer));
          try {
            socket.close(1000, "Mutation request timed out");
          } catch {
            clearTimeout(terminateTimer);
            socket.terminate();
          }
        }
        reject(timeoutErr);
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as TResult),
        reject,
        timer,
      });

      socket.send(JSON.stringify(envelope), (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry !== undefined) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(
              new PulseError("ERR_HOST_UNREACHABLE", `Failed to send request to ${this.app} host`),
            );
          }
        }
      });
    });
  }

  async disconnect(): Promise<void> {
    this.connectGeneration += 1;
    const abortConnect = this.abortInFlightConnect;
    this.abortInFlightConnect = null;
    this.connectingPromise = null;
    if (abortConnect !== null) {
      abortConnect();
    }

    const socket = this.ws;
    this.ws = null;
    this.scrubSessionKey();
    this.rejectAllPending(new PulseError("ERR_HOST_UNREACHABLE", "Client disconnected"));
    if (socket === null || socket.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        socket.terminate();
        finish();
      }, CLOSE_GRACE_MS);
      timer.unref?.();

      socket.once("close", finish);
      try {
        socket.close(1000, "Client disconnecting");
      } catch {
        socket.terminate();
        finish();
      }
    });
  }
}
