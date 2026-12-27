import { randomUUID } from "node:crypto";
import {
  EncryptedFrameEnvelopeSchema,
  PulseError,
  RpcResponseSchema,
  TransportErrorFrameSchema,
  type JsonRpcId,
  type PermissionTier,
  type PulseAppId,
  type RpcRequest,
} from "@pulse/protocol";
import { WebSocket, type RawData } from "ws";
import { decryptFrame, encryptFrame } from "../crypto/frame.js";
import { ReplayGuard } from "../crypto/replay-guard.js";
import type { SecretStore } from "../keystore/types.js";
import { DEFAULT_PORTS, readEndpointDiscovery } from "./discovery.js";

const LOOPBACK_HOST = "127.0.0.1" as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 200;

export interface PulseAgentClientOptions {
  app: PulseAppId;
  clientId: string;
  secretStore: SecretStore;
  port?: number;
  discoveryFilePath?: string;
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
  private readonly replayGuard = new ReplayGuard();
  private readonly pending = new Map<JsonRpcId, PendingRequest>();

  private ws: WebSocket | null = null;
  private messageQueue: Promise<void> = Promise.resolve();

  constructor(opts: PulseAgentClientOptions) {
    this.app = opts.app;
    this.clientId = opts.clientId;
    this.secretStore = opts.secretStore;
    this.explicitPort = opts.port;
    this.discoveryFilePath = opts.discoveryFilePath;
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

  async connect(): Promise<void> {
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    const port = await this.resolvePort();
    const url = `ws://${LOOPBACK_HOST}:${port}`;
    const socket = new WebSocket(url);

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const onOpen = () => {
        if (settled) {
          socket.close();
          return;
        }
        settled = true;
        socket.removeListener("error", onHandshakeError);
        socket.removeListener("unexpected-response", onUnexpectedResponse);
        socket.removeListener("close", onHandshakeClose);

        // Attach runtime handlers synchronously before resolving connect().
        this.ws = socket;
        this.messageQueue = Promise.resolve();

        socket.on("message", (data) => {
          const rawText = rawDataToString(data);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawText);
          } catch {
            this.messageQueue = this.messageQueue
              .then(() => {
                this.rejectAllPending(
                  new PulseError("ERR_AUTH_INVALID", "Malformed response frame"),
                );
              })
              .catch(() => {});
            return;
          }

          const transportErrResult = TransportErrorFrameSchema.safeParse(parsedJson);
          if (transportErrResult.success) {
            const { code, message } = transportErrResult.data;
            this.rejectAllPending(new PulseError(code, message));
            return;
          }

          this.messageQueue = this.messageQueue
            .then(() => this.handleEncryptedMessage(parsedJson))
            .catch(() => {
              // Errors reject pending requests inside handleEncryptedMessage.
            });
        });

        socket.on("error", () => {
          // Handled via close event / ERR_HOST_UNREACHABLE.
        });

        socket.on("close", (code) => {
          if (this.ws === socket) {
            this.ws = null;
          }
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

        resolve();
      };

      const failUnreachable = () => {
        if (!settled) {
          settled = true;
          socket.removeListener("open", onOpen);
          socket.removeListener("error", onHandshakeError);
          socket.removeListener("unexpected-response", onUnexpectedResponse);
          socket.removeListener("close", onHandshakeClose);
          // Keep a no-op error listener attached before terminate() so teardown errors never go uncaught.
          socket.on("error", () => {});
          socket.terminate();
          reject(
            new PulseError(
              "ERR_HOST_UNREACHABLE",
              `Unable to reach ${this.app} host at ${LOOPBACK_HOST}:${port}`,
            ),
          );
        }
      };

      const onHandshakeError = () => failUnreachable();
      const onHandshakeClose = () => failUnreachable();
      const onUnexpectedResponse = (_req: unknown, res: { resume(): void }) => {
        res.resume();
        failUnreachable();
      };

      socket.once("open", onOpen);
      socket.once("error", onHandshakeError);
      socket.once("unexpected-response", onUnexpectedResponse);
      socket.once("close", onHandshakeClose);
    });
  }

  private async handleEncryptedMessage(parsedJson: unknown): Promise<void> {
    const envResult = EncryptedFrameEnvelopeSchema.safeParse(parsedJson);
    if (!envResult.success || envResult.data.clientId !== this.clientId) {
      this.rejectAllPending(new PulseError("ERR_AUTH_INVALID", "Malformed encrypted response"));
      return;
    }

    let secret: Buffer | null;
    try {
      secret = await this.secretStore.getAgentSecret(this.app, this.clientId);
    } catch (err) {
      this.rejectAllPending(
        err instanceof PulseError
          ? err
          : new PulseError("ERR_HOST_EXECUTION", "Failed to load agent credential"),
      );
      return;
    }
    if (secret === null) {
      this.rejectAllPending(
        new PulseError("ERR_AUTH_REVOKED", "Agent credential is missing or revoked"),
      );
      return;
    }

    let decrypted: unknown;
    try {
      decrypted = decryptFrame(envResult.data, { secret, replayGuard: this.replayGuard });
    } catch (err) {
      this.rejectAllPending(
        err instanceof PulseError
          ? err
          : new PulseError("ERR_AUTH_INVALID", "Response authentication failed"),
      );
      return;
    } finally {
      secret.fill(0);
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
    if (socket === null || socket.readyState !== WebSocket.OPEN) {
      throw new PulseError("ERR_HOST_UNREACHABLE", `Not connected to ${this.app} host`);
    }

    const secret = await this.secretStore.getAgentSecret(this.app, this.clientId);
    if (secret === null) {
      throw new PulseError("ERR_AUTH_REVOKED", "Agent credential is missing or revoked");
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

    let envelope;
    try {
      envelope = encryptFrame(rpcRequest, { clientId: this.clientId, secret });
    } finally {
      secret.fill(0);
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return await new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const timeoutErr = new PulseError("ERR_TIMEOUT", `Request '${method}' timed out`);
        if (tier !== "read") {
          if (this.ws === socket) {
            this.ws = null;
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
    const socket = this.ws;
    this.ws = null;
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
