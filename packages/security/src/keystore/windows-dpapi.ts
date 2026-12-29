import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { ClientIdSchema, PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import type { SecretStore } from "./types.js";

const DPAPI_EXTENSION = ".dpapi";
const DEFAULT_DPAPI_TIMEOUT_MS = 25_000;

function getPowerShellPath(): string {
  return path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

const DPAPI_PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$raw = [Console]::In.ReadToEnd().Trim()",
  "$bytes = [Convert]::FromBase64String($raw)",
  "$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($protected))",
].join("; ");

const DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$raw = [Console]::In.ReadToEnd().Trim()",
  "$protected = [Convert]::FromBase64String($raw)",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($bytes))",
].join("; ");

export interface WindowsDpapiSecretStoreOptions {
  storageDir?: string;
  timeoutMs?: number;
}

function getDefaultStorageDir(): string {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local");
  return path.join(localAppData, "Pulse", "secrets");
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

function runWindowsDpapi(
  mode: "protect" | "unprotect",
  input: Buffer,
  timeoutMs: number,
): Promise<Buffer> {
  if (process.platform !== "win32") {
    return Promise.reject(
      new PulseError("ERR_HOST_EXECUTION", "Windows DPAPI is only available on Windows"),
    );
  }

  const script = mode === "protect" ? DPAPI_PROTECT_SCRIPT : DPAPI_UNPROTECT_SCRIPT;
  const failureCode = mode === "protect" ? "ERR_HOST_EXECUTION" : "ERR_AUTH_INVALID";
  const failureMessage =
    mode === "protect" ? "Failed to protect secret with DPAPI" : "Failed to unprotect DPAPI secret";

  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      getPowerShellPath(),
      ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", script],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const stdoutChunks: Buffer[] = [];
    let settled = false;

    const fail = (code: "ERR_HOST_EXECUTION" | "ERR_AUTH_INVALID" | "ERR_TIMEOUT", msg: string) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        zeroBuffers(stdoutChunks);
        reject(new PulseError(code, msg));
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        try {
          child.kill();
        } catch {
          // Ignore kill failures on already-exited subprocesses.
        }
        fail("ERR_TIMEOUT", "DPAPI subprocess timed out");
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    // Drain stderr without retaining or surfacing raw PowerShell output.
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => {});
    child.once("error", () => fail(failureCode, failureMessage));
    child.once("close", (exitCode) => {
      if (settled) {
        return;
      }
      clearTimeout(timer);
      if (exitCode !== 0) {
        fail(failureCode, failureMessage);
        return;
      }
      const rawOut = Buffer.concat(stdoutChunks);
      try {
        const b64 = rawOut.toString("utf8").trim();
        if (b64.length === 0) {
          fail(failureCode, failureMessage);
          return;
        }
        const decoded = Buffer.from(b64, "base64");
        if (decoded.length === 0) {
          fail(failureCode, failureMessage);
          return;
        }
        settled = true;
        resolve(decoded);
      } catch {
        fail(failureCode, failureMessage);
      } finally {
        rawOut.fill(0);
        zeroBuffers(stdoutChunks);
      }
    });

    // Pipe base64 bytes exclusively over stdin so secrets never appear on process command lines.
    child.stdin.end(input.toString("base64"), "utf8");
  });
}

/** SecretStore backed by Windows CurrentUser DPAPI blobs under `<storageDir>`. */
export class WindowsDpapiSecretStore implements SecretStore {
  private readonly storageDir: string;
  private readonly timeoutMs: number;

  constructor(opts: WindowsDpapiSecretStoreOptions = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_DPAPI_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "timeoutMs must be a positive finite number");
    }
    this.storageDir = path.resolve(opts.storageDir ?? getDefaultStorageDir());
    this.timeoutMs = timeoutMs;
  }

  private resolveSecretPath(app: PulseAppId, clientId: string): string {
    assertValidApp(app);
    assertValidClientId(clientId);
    const filePath = path.resolve(this.storageDir, `${app}__${clientId}${DPAPI_EXTENSION}`);
    if (path.dirname(filePath) !== this.storageDir) {
      throw new PulseError("ERR_INVALID_PARAMS", "Invalid clientId");
    }
    return filePath;
  }

  async saveAgentSecret(app: PulseAppId, clientId: string, secret: Buffer): Promise<void> {
    const filePath = this.resolveSecretPath(app, clientId);
    if (!Buffer.isBuffer(secret) || secret.length === 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "Secret must be a non-empty Buffer");
    }

    const encrypted = await runWindowsDpapi("protect", secret, this.timeoutMs);
    const tmpPath = path.join(this.storageDir, `.${process.pid}.${randomUUID()}.tmp`);
    try {
      await mkdir(this.storageDir, { recursive: true });
      const handle = await open(tmpPath, "wx");
      try {
        await handle.writeFile(encrypted);
      } finally {
        await handle.close();
      }
      await rename(tmpPath, filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      if (err instanceof PulseError) {
        throw err;
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to persist DPAPI secret");
    } finally {
      encrypted.fill(0);
    }
  }

  async getAgentSecret(app: PulseAppId, clientId: string): Promise<Buffer | null> {
    const filePath = this.resolveSecretPath(app, clientId);
    let encrypted: Buffer;
    try {
      encrypted = await readFile(filePath);
    } catch (err) {
      if (isEnoent(err)) {
        return null;
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to read DPAPI secret");
    }

    try {
      return await runWindowsDpapi("unprotect", encrypted, this.timeoutMs);
    } finally {
      encrypted.fill(0);
    }
  }

  async hasAgentSecret(app: PulseAppId, clientId: string): Promise<boolean> {
    const filePath = this.resolveSecretPath(app, clientId);
    try {
      const info = await stat(filePath);
      return info.isFile();
    } catch (err) {
      if (isEnoent(err)) {
        return false;
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to check DPAPI secret");
    }
  }

  async listAgentIds(app: PulseAppId): Promise<string[]> {
    assertValidApp(app);
    const prefix = `${app}__`;
    let entries: string[];
    try {
      entries = await readdir(this.storageDir);
    } catch (err) {
      if (isEnoent(err)) {
        return [];
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to list DPAPI secrets");
    }

    const ids: string[] = [];
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(DPAPI_EXTENSION)) {
        continue;
      }
      const clientId = name.slice(prefix.length, name.length - DPAPI_EXTENSION.length);
      if (ClientIdSchema.safeParse(clientId).success) {
        ids.push(clientId);
      }
    }
    return ids.sort();
  }

  async revokeAgentSecret(app: PulseAppId, clientId: string): Promise<boolean> {
    const filePath = this.resolveSecretPath(app, clientId);
    try {
      await unlink(filePath);
      return true;
    } catch (err) {
      if (isEnoent(err)) {
        return false;
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to revoke DPAPI secret");
    }
  }
}
