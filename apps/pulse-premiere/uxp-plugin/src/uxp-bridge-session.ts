import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PulseError, UXP_BRIDGE_PROTOCOL_VERSION } from "@pulse/protocol";
import { z } from "zod";

const IO_RETRY_LIMIT = 5;

export const UxpBridgeSessionSchema = z
  .object({
    protocolVersion: z.literal(UXP_BRIDGE_PROTOCOL_VERSION),
    host: z.literal("127.0.0.1"),
    bridgePort: z.number().int().min(1).max(65535),
    panelPort: z.number().int().min(1).max(65535),
    secret: z.string().min(32).max(128),
    pid: z.number().int().positive(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

export type UxpBridgeSession = z.infer<typeof UxpBridgeSessionSchema>;

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt < IO_RETRY_LIMIT; attempt += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      const code = getErrorCode(err);
      if ((code === "EPERM" || code === "EBUSY") && attempt < IO_RETRY_LIMIT - 1) {
        await sleep(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function assertValidFilePath(filePath: string): string {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath.includes("\u0000")) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid UXP bridge session file path");
  }
  return path.resolve(filePath);
}

async function assertSafeParentDirectory(
  parentDir: string,
  opts: { createIfMissing: boolean },
): Promise<boolean> {
  let st;
  try {
    st = await lstat(parentDir);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      if (!opts.createIfMissing) {
        return false;
      }
      try {
        await mkdir(parentDir, { recursive: true, mode: 0o700 });
      } catch (mkdirErr) {
        const mkdirCode = getErrorCode(mkdirErr);
        if (mkdirCode === "EPERM" || mkdirCode === "EACCES") {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            "Permission denied creating UXP bridge session directory",
          );
        }
        throw new PulseError("ERR_HOST_EXECUTION", "Failed to create UXP bridge session directory");
      }
      st = await lstat(parentDir);
    } else {
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to inspect UXP bridge session directory");
    }
  }

  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "UXP bridge session parent directory must be a real non-symlink directory",
    );
  }

  if (process.platform !== "win32") {
    const currentUid = process.getuid?.();
    if (currentUid !== undefined && st.uid !== currentUid) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        "UXP bridge session parent directory is not owned by the current user",
      );
    }
    if (opts.createIfMissing) {
      try {
        await chmod(parentDir, 0o700);
      } catch (chmodErr) {
        const chmodCode = getErrorCode(chmodErr);
        if (chmodCode === "EPERM" || chmodCode === "EACCES") {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            "Permission denied setting 0700 on UXP bridge session directory",
          );
        }
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          "Failed to set permissions on UXP bridge session directory",
        );
      }
      st = await lstat(parentDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          "UXP bridge session parent directory must be a real non-symlink directory",
        );
      }
    }
    if ((st.mode & 0o077) !== 0) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        "UXP bridge session parent directory must not be group- or world-accessible",
      );
    }
  }

  return true;
}

/** Returns the default UXP bridge session metadata path (`~/.pulse/uxp-bridge-session.json`). */
export function getDefaultUxpBridgeSessionPath(homeDir?: string): string {
  return path.join(homeDir ?? os.homedir(), ".pulse", "uxp-bridge-session.json");
}

/**
 * Atomically writes `uxp-bridge-session.json` with owner-only `0o600` permissions on POSIX
 * while rejecting symlinked parent directories or target files.
 */
export async function writeUxpBridgeSession(
  filePath: string,
  session: UxpBridgeSession,
): Promise<void> {
  const validated = UxpBridgeSessionSchema.safeParse(session);
  if (!validated.success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid UXP bridge session payload", {
      issues: validated.error.issues,
    });
  }

  const resolvedPath = assertValidFilePath(filePath);
  const parentDir = path.dirname(resolvedPath);

  await assertSafeParentDirectory(parentDir, { createIfMissing: true });

  // Reject symlinked or non-regular existing target before atomic replace
  try {
    const existing = await lstat(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        "UXP bridge session target must be a regular non-symlink file",
      );
    }
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    if (getErrorCode(err) !== "ENOENT") {
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to inspect UXP bridge session file");
    }
  }

  const tmpPath = path.join(parentDir, `.uxp-bridge-session.${process.pid}.${randomUUID()}.tmp`);

  try {
    const handle = await open(tmpPath, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(validated.data, null, 2), "utf8");
      if (process.platform !== "win32") {
        await handle.chmod(0o600);
      }
    } finally {
      await handle.close();
    }

    await renameWithRetry(tmpPath, resolvedPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    if (err instanceof PulseError) {
      throw err;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to write UXP bridge session file");
  }
}

/**
 * Reads and validates `uxp-bridge-session.json`.
 * Returns `null` when missing (`ENOENT`), and rejects symlinked parent directories or files.
 */
export async function readUxpBridgeSession(filePath: string): Promise<UxpBridgeSession | null> {
  const resolvedPath = assertValidFilePath(filePath);
  const parentDir = path.dirname(resolvedPath);

  const parentExists = await assertSafeParentDirectory(parentDir, { createIfMissing: false });
  if (!parentExists) {
    return null;
  }

  let st;
  try {
    st = await lstat(resolvedPath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return null;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to inspect UXP bridge session file");
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "UXP bridge session target must be a regular non-symlink file",
    );
  }

  let rawText: string;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await open(resolvedPath, flags);
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          "UXP bridge session target must be a regular file",
        );
      }
      if (process.platform !== "win32") {
        const currentUid = process.getuid?.();
        if (currentUid !== undefined && fdStat.uid !== currentUid) {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            "UXP bridge session file is not owned by the current user",
          );
        }
        if ((fdStat.mode & 0o077) !== 0) {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            "UXP bridge session file must not be group- or world-accessible",
          );
        }
      }
      rawText = await handle.readFile({ encoding: "utf8" });
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    const code = getErrorCode(err);
    if (code === "ENOENT") {
      return null;
    }
    if (code === "ELOOP") {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        "UXP bridge session target must be a regular non-symlink file",
      );
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to read UXP bridge session file");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new PulseError("ERR_HOST_EXECUTION", "Malformed JSON in UXP bridge session file");
  }

  const validated = UxpBridgeSessionSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new PulseError("ERR_HOST_EXECUTION", "Invalid UXP bridge session file schema", {
      issues: validated.error.issues,
    });
  }

  return validated.data;
}

/** Removes `uxp-bridge-session.json` safely, ignoring `ENOENT` and rejecting symlinked parents/targets. */
export async function removeUxpBridgeSession(filePath: string): Promise<void> {
  const resolvedPath = assertValidFilePath(filePath);
  const parentExists = await assertSafeParentDirectory(path.dirname(resolvedPath), {
    createIfMissing: false,
  });
  if (!parentExists) {
    return;
  }

  try {
    const st = await lstat(resolvedPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    await unlink(resolvedPath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to remove UXP bridge session file");
  }
}
