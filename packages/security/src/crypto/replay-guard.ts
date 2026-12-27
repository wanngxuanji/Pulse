import { PulseError } from "@pulse/protocol";

const DEFAULT_MAX_SKEW_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 10_000;

export interface ReplayGuardOptions {
  maxSkewMs?: number;
  maxEntries?: number;
}

/** Tracks seen `(clientId, nonce)` pairs within a bounded clock-skew window. */
export class ReplayGuard {
  private readonly maxSkewMs: number;
  private readonly maxEntries: number;
  private readonly seen = new Map<string, number>();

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

    for (const [entryKey, entryTimestamp] of this.seen) {
      if (nowMs - entryTimestamp > this.maxSkewMs) {
        this.seen.delete(entryKey);
      }
    }

    const key = `${clientId.length}:${clientId}:${nonce}`;
    if (this.seen.has(key)) {
      throw new PulseError("ERR_REPLAY_DETECTED", "Replayed frame nonce detected");
    }

    this.seen.set(key, timestamp);
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (oldest.done) {
        break;
      }
      this.seen.delete(oldest.value);
    }
  }
}
