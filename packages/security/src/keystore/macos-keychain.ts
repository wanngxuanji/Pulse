import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ClientIdSchema, PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import type { SecretStore } from "./types.js";

const DEFAULT_SECURITY_BIN = "/usr/bin/security";
const DEFAULT_KEYCHAIN_TIMEOUT_MS = 10_000;
const ERR_SEC_ITEM_NOT_FOUND = 44;
const INDEX_FILE_NAME = "index.json";
const SERVICE_PREFIX = "com.pulse.mcp.";

export interface SecurityCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SecurityCommandRunner = (
  args: string[],
  stdin?: string,
) => Promise<SecurityCommandResult>;

export interface MacOsKeychainSecretStoreOptions {
  indexDir?: string;
  platform?: NodeJS.Platform;
  securityBin?: string;
  timeoutMs?: number;
  runSecurity?: SecurityCommandRunner;
}

interface KeychainSlotIndex {
  version: 1;
  slots: Partial<Record<PulseAppId, string[]>>;
}

function getDefaultIndexDir(): string {
  return path.join(homedir(), "Library", "Application Support", "Pulse", "secrets");
}

function assertValidApp(app: PulseAppId): void {
  if (!PulseAppIdSchema.safeParse(app).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid Pulse app id");
  }
}

function assertValidClientId(clientId: string): void {
  if (!ClientIdSchema.safeParse(clientId).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid clientId");
  }
}

function getServiceName(app: PulseAppId): string {
  return `${SERVICE_PREFIX}${app}`;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function zeroBuffers(chunks: Buffer[]): void {
  for (const chunk of chunks) {
    chunk.fill(0);
  }
}

function scrubSecretText(message: string, sensitiveTokens: readonly string[] = []): string {
  let scrubbed = message;
  for (const token of sensitiveTokens) {
    if (token.length === 0) {
      continue;
    }
    scrubbed = scrubbed.split(token).join("[REDACTED]");
    const lower = token.toLowerCase();
    if (lower !== token) {
      scrubbed = scrubbed.split(lower).join("[REDACTED]");
    }
    const upper = token.toUpperCase();
    if (upper !== token) {
      scrubbed = scrubbed.split(upper).join("[REDACTED]");
    }
  }
  // Defense in depth: redact any long hex sequences (e.g. 32-byte keys = 64 hex chars).
  return scrubbed.replace(/\b[0-9a-fA-F]{32,}\b/g, "[REDACTED]");
}

function spawnSecurity(
  securityBin: string,
  args: string[],
  stdin: string | undefined,
  timeoutMs: number,
): Promise<SecurityCommandResult> {
  return new Promise<SecurityCommandResult>((resolve, reject) => {
    const child = spawn(securityBin, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const fail = (code: "ERR_HOST_EXECUTION" | "ERR_TIMEOUT", msg: string) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        zeroBuffers(stdoutChunks);
        zeroBuffers(stderrChunks);
        reject(new PulseError(code, msg));
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill();
        } catch {
          // Ignore kill errors on already-exited subprocesses.
        }
        fail("ERR_TIMEOUT", "macOS Keychain security subprocess timed out");
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", () => {
      fail("ERR_HOST_EXECUTION", "Failed to execute macOS Keychain security utility");
    });
    child.once("close", (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const rawOut = Buffer.concat(stdoutChunks);
      const rawErr = Buffer.concat(stderrChunks);
      try {
        resolve({
          stdout: rawOut.toString("utf8"),
          stderr: rawErr.toString("utf8"),
          exitCode: exitCode ?? 1,
        });
      } finally {
        rawOut.fill(0);
        rawErr.fill(0);
        zeroBuffers(stdoutChunks);
        zeroBuffers(stderrChunks);
      }
    });

    if (stdin !== undefined) {
      child.stdin.end(stdin, "utf8");
    } else {
      child.stdin.end();
    }
  });
}

function normalizeSlotList(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && ClientIdSchema.safeParse(item).success) {
      unique.add(item);
    }
  }
  return [...unique].sort();
}

/**
 * SecretStore backed by the macOS login Keychain via `/usr/bin/security`.
 *
 * Security invariants:
 * - Invokes `/usr/bin/security` strictly with `shell: false`.
 * - Secret writes are piped via `/usr/bin/security -i` stdin batch (NEVER on process `argv`).
 * - Maintains a non-secret client-ID index file (`index.json`, mode `0o600` in a `0o700` dir)
 *   storing ONLY `{ version: 1, slots: { [app]: string[] } }` with zero secret bytes.
 * - Maps Keychain exit code `44` (`errSecItemNotFound`) to `null` / `false` and reconciles
 *   stale index entries.
 * - Scrubs any raw hex secret bytes from thrown error messages.
 */
export class MacOsKeychainSecretStore implements SecretStore {
  private readonly indexDir: string;
  private readonly indexPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly securityBin: string;
  private readonly timeoutMs: number;
  private readonly customRunner?: SecurityCommandRunner;
  private readonly explicitPlatform: boolean;
  private indexQueue: Promise<void> = Promise.resolve();

  constructor(opts: MacOsKeychainSecretStoreOptions = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "timeoutMs must be a positive finite number");
    }
    this.indexDir = path.resolve(opts.indexDir ?? getDefaultIndexDir());
    this.indexPath = path.join(this.indexDir, INDEX_FILE_NAME);
    this.explicitPlatform = opts.platform !== undefined;
    this.platform = opts.platform ?? process.platform;
    this.securityBin = opts.securityBin ?? DEFAULT_SECURITY_BIN;
    this.timeoutMs = timeoutMs;
    this.customRunner = opts.runSecurity;
  }

  private assertMacOsRuntime(): void {
    if (this.customRunner !== undefined && !this.explicitPlatform) {
      return;
    }
    if (this.platform !== "darwin") {
      throw new PulseError("ERR_HOST_EXECUTION", "macOS Keychain is only available on macOS");
    }
  }

  private async execSecurity(
    args: string[],
    stdin: string | undefined,
    sensitiveTokens: readonly string[] = [],
  ): Promise<SecurityCommandResult> {
    this.assertMacOsRuntime();
    try {
      if (this.customRunner !== undefined) {
        return await this.customRunner(args, stdin);
      }
      return await spawnSecurity(this.securityBin, args, stdin, this.timeoutMs);
    } catch (err) {
      if (err instanceof PulseError) {
        throw new PulseError(err.code, scrubSecretText(err.message, sensitiveTokens));
      }
      const rawMessage = err instanceof Error ? err.message : String(err);
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        scrubSecretText(`macOS Keychain operation failed: ${rawMessage}`, sensitiveTokens),
      );
    }
  }

  private async readIndex(): Promise<KeychainSlotIndex> {
    let raw: string;
    try {
      raw = await readFile(this.indexPath, "utf8");
    } catch (err) {
      if (isEnoent(err)) {
        return { version: 1, slots: {} };
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to read macOS Keychain client index");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { version: 1, slots: {} };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { version: 1, slots: {} };
    }

    const slotsRaw = (parsed as { slots?: unknown }).slots;
    if (typeof slotsRaw !== "object" || slotsRaw === null || Array.isArray(slotsRaw)) {
      return { version: 1, slots: {} };
    }

    const slots: Partial<Record<PulseAppId, string[]>> = {};
    for (const app of PulseAppIdSchema.options) {
      const normalized = normalizeSlotList((slotsRaw as Record<string, unknown>)[app]);
      if (normalized.length > 0) {
        slots[app] = normalized;
      }
    }

    return { version: 1, slots };
  }

  private async writeIndex(index: KeychainSlotIndex): Promise<void> {
    await mkdir(this.indexDir, { recursive: true, mode: 0o700 });
    await chmod(this.indexDir, 0o700).catch(() => {});

    const tmpPath = path.join(
      this.indexDir,
      `.${INDEX_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`,
    );
    const payload = `${JSON.stringify(index, null, 2)}\n`;
    try {
      const handle = await open(tmpPath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      await rename(tmpPath, this.indexPath);
      await chmod(this.indexPath, 0o600).catch(() => {});
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      if (err instanceof PulseError) {
        throw err;
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to persist macOS Keychain client index");
    }
  }

  private enqueueIndexMutation(mutator: (index: KeychainSlotIndex) => boolean): Promise<void> {
    const task = this.indexQueue.then(async () => {
      const index = await this.readIndex();
      const changed = mutator(index);
      if (changed) {
        await this.writeIndex(index);
      }
    });
    this.indexQueue = task.catch(() => {});
    return task;
  }

  private async addClientToIndex(app: PulseAppId, clientId: string): Promise<void> {
    await this.enqueueIndexMutation((index) => {
      const current = new Set(index.slots[app] ?? []);
      const had = current.has(clientId);
      current.add(clientId);
      index.slots[app] = [...current].sort();
      return !had;
    });
  }

  private async removeClientFromIndex(app: PulseAppId, clientId: string): Promise<void> {
    await this.enqueueIndexMutation((index) => {
      const existing = index.slots[app];
      if (!existing || !existing.includes(clientId)) {
        return false;
      }
      const next = existing.filter((id) => id !== clientId);
      if (next.length === 0) {
        delete index.slots[app];
      } else {
        index.slots[app] = next;
      }
      return true;
    });
  }

  async saveAgentSecret(app: PulseAppId, clientId: string, secret: Buffer): Promise<void> {
    assertValidApp(app);
    assertValidClientId(clientId);
    if (!Buffer.isBuffer(secret) || secret.length === 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "Secret must be a non-empty Buffer");
    }

    const service = getServiceName(app);
    const hex = secret.toString("hex");
    const sensitive = [hex, secret.toString("base64"), secret.toString("base64url")];
    // Pipe via `security -i` stdin batch so raw secret bytes NEVER appear in process argv.
    const batchCommand = `add-generic-password -U -s "${service}" -a "${clientId}" -w "${hex}"\n`;

    const result = await this.execSecurity(["-i"], batchCommand, sensitive);
    if (result.exitCode !== 0) {
      const detail = scrubSecretText(result.stderr.trim(), sensitive);
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        detail.length > 0
          ? `Failed to save secret to macOS Keychain (exit ${result.exitCode}): ${detail}`
          : `Failed to save secret to macOS Keychain (exit ${result.exitCode})`,
      );
    }

    await this.addClientToIndex(app, clientId);
  }

  async getAgentSecret(app: PulseAppId, clientId: string): Promise<Buffer | null> {
    assertValidApp(app);
    assertValidClientId(clientId);

    const service = getServiceName(app);
    const result = await this.execSecurity(
      ["find-generic-password", "-s", service, "-a", clientId, "-w"],
      undefined,
    );

    if (result.exitCode === ERR_SEC_ITEM_NOT_FOUND) {
      await this.removeClientFromIndex(app, clientId).catch(() => {});
      return null;
    }

    if (result.exitCode !== 0) {
      const detail = scrubSecretText(result.stderr.trim());
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        detail.length > 0
          ? `Failed to read secret from macOS Keychain (exit ${result.exitCode}): ${detail}`
          : `Failed to read secret from macOS Keychain (exit ${result.exitCode})`,
      );
    }

    const hexOut = result.stdout.trim();
    if (hexOut.length === 0 || hexOut.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hexOut)) {
      throw new PulseError("ERR_AUTH_INVALID", "Corrupt secret stored in macOS Keychain");
    }

    return Buffer.from(hexOut, "hex");
  }

  async hasAgentSecret(app: PulseAppId, clientId: string): Promise<boolean> {
    assertValidApp(app);
    assertValidClientId(clientId);
    await this.indexQueue;
    const index = await this.readIndex();
    return (index.slots[app] ?? []).includes(clientId);
  }

  async listAgentIds(app: PulseAppId): Promise<string[]> {
    assertValidApp(app);
    await this.indexQueue;
    const index = await this.readIndex();
    return [...(index.slots[app] ?? [])];
  }

  async revokeAgentSecret(app: PulseAppId, clientId: string): Promise<boolean> {
    assertValidApp(app);
    assertValidClientId(clientId);

    const service = getServiceName(app);
    const result = await this.execSecurity(
      ["delete-generic-password", "-s", service, "-a", clientId],
      undefined,
    );

    if (result.exitCode === ERR_SEC_ITEM_NOT_FOUND) {
      await this.removeClientFromIndex(app, clientId).catch(() => {});
      return false;
    }

    if (result.exitCode !== 0) {
      const detail = scrubSecretText(result.stderr.trim());
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        detail.length > 0
          ? `Failed to revoke secret from macOS Keychain (exit ${result.exitCode}): ${detail}`
          : `Failed to revoke secret from macOS Keychain (exit ${result.exitCode})`,
      );
    }

    await this.removeClientFromIndex(app, clientId);
    return true;
  }
}
