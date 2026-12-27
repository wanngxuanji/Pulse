import { PulseError } from "@pulse/protocol";

const DEFAULT_MAX_SKEW_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const MAX_PRUNE_INTERVAL_MS = 5_000;

export interface ReplayGuardOptions {
  maxSkewMs?: number;
  maxEntries?: number;
}

/** Tracks seen nonces per clientId within a bounded clock-skew window, failing closed on saturation. */
export class ReplayGuard {
  private readonly maxSkewMs: number;
  private readonly maxEntries: number;
  private readonly pruneIntervalMs: number;
  private readonly seenByClient = new Map<string, Map<string, number>>();
  private lastPruneAt = Number.NEGATIVE_INFINITY;

  constructor(opts: ReplayGuardOptions = {}) {
    const maxSkewMs = opts.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
    const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isFinite(maxSkewMs) || maxSkewMs < 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "maxSkewMs must be a non-negative finite number");
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new PulseError("ERR_INVALID_PARAMS", "maxEntries must be a positive integer");
    }
    this.maxSkewMs = maxSkewMs;
    this.maxEntries = maxEntries;
    this.pruneIntervalMs = Math.min(MAX_PRUNE_INTERVAL_MS, Math.max(1, maxSkewMs));
  }

  private pruneClientMap(clientSeen: Map<string, number>, nowMs: number): void {
    for (const [entryNonce, entryTimestamp] of clientSeen) {
      if (nowMs - entryTimestamp > this.maxSkewMs) {
        clientSeen.delete(entryNonce);
      }
    }
  }

  private pruneAllExpired(nowMs: number): void {
    for (const [cid, clientSeen] of this.seenByClient) {
      this.pruneClientMap(clientSeen, nowMs);
      if (clientSeen.size === 0) {
        this.seenByClient.delete(cid);
      }
    }
    this.lastPruneAt = nowMs;
  }

  checkAndRecord(
    clientId: string,
    nonce: string,
    timestamp: number,
    nowMs: number = Date.now(),
  ): void {
    if (typeof clientId !== "string" || clientId.length === 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "clientId must be a non-empty string");
    }
    if (typeof nonce !== "string" || nonce.length === 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "nonce must be a non-empty string");
    }
    if (!Number.isFinite(nowMs)) {
      throw new PulseError("ERR_INVALID_PARAMS", "nowMs must be a finite number");
    }
    if (!Number.isFinite(timestamp) || Math.abs(nowMs - timestamp) > this.maxSkewMs) {
      throw new PulseError("ERR_TIMESTAMP_SKEW", "Frame timestamp outside allowed clock skew");
    }

    if (nowMs - this.lastPruneAt >= this.pruneIntervalMs) {
      if (this.seenByClient.size === 0) {
        this.lastPruneAt = nowMs;
      } else {
        this.pruneAllExpired(nowMs);
      }
    }

    let clientSeen = this.seenByClient.get(clientId);
    if (clientSeen !== undefined) {
      const existingTimestamp = clientSeen.get(nonce);
      if (existingTimestamp !== undefined) {
        if (nowMs - existingTimestamp <= this.maxSkewMs) {
          throw new PulseError("ERR_REPLAY_DETECTED", "Replayed frame nonce detected");
        }
        clientSeen.delete(nonce);
      }

      if (clientSeen.size >= this.maxEntries) {
        this.pruneClientMap(clientSeen, nowMs);
        if (clientSeen.size >= this.maxEntries) {
          throw new PulseError(
            "ERR_REPLAY_DETECTED",
            "Replay protection cache saturated for client",
          );
        }
      }
    } else {
      clientSeen = new Map<string, number>();
      this.seenByClient.set(clientId, clientSeen);
    }

    clientSeen.set(nonce, timestamp);
  }
}
