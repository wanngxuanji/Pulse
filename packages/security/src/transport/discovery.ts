import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import { z } from "zod";

const LOCK_STALE_MS = 5_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MIN_MS = 10;
const LOCK_RETRY_MAX_MS = 30;
const IO_RETRY_LIMIT = 5;

export const DEFAULT_PORTS = {
  premiere: 19421,
  "after-effects": 19422,
} as const;

export const EndpointRecordSchema = z.object({
  app: PulseAppIdSchema,
  host: z.literal("127.0.0.1"),
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
});

export type EndpointRecord = {
  app: PulseAppId;
  host: "127.0.0.1";
  port: number;
  pid: number;
  updatedAt: number;
};

type DiscoveryMap = Partial<Record<PulseAppId, EndpointRecord>>;

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isTransientWindowsIoError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireLock(lockPath: string): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(`${process.pid}:${Date.now()}`, "utf8");
      } finally {
        await handle.close();
      }
      return;
    } catch (err) {
      const code = getErrorCode(err);
      if (code === "EEXIST") {
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch (statErr) {
          if (getErrorCode(statErr) === "ENOENT") {
            continue;
          }
        }
      } else if (!isTransientWindowsIoError(err)) {
        throw new PulseError("ERR_HOST_EXECUTION", "Failed to acquire endpoint discovery lock");
      }

      const backoff =
        LOCK_RETRY_MIN_MS + Math.floor(Math.random() * (LOCK_RETRY_MAX_MS - LOCK_RETRY_MIN_MS));
      await sleep(backoff);
    }
  }
  throw new PulseError("ERR_TIMEOUT", "Timed out acquiring endpoint discovery lock");
}

async function readFileWithRetry(filePath: string): Promise<string | null> {
  for (let attempt = 0; attempt < IO_RETRY_LIMIT; attempt += 1) {
    try {
      return await readFile(filePath, "utf8");
    } catch (err) {
      if (getErrorCode(err) === "ENOENT") {
        return null;
      }
      if (isTransientWindowsIoError(err) && attempt < IO_RETRY_LIMIT - 1) {
        await sleep(10 * (attempt + 1));
        continue;
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Failed to read endpoint discovery file");
    }
  }
  throw new PulseError("ERR_HOST_EXECUTION", "Failed to read endpoint discovery file");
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

async function readDiscoveryMapLenient(filePath: string): Promise<DiscoveryMap> {
  const rawText = await readFileWithRetry(filePath);
  if (rawText === null) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }

  const record = parsed as Record<string, unknown>;
  const map: DiscoveryMap = {};
  for (const app of PulseAppIdSchema.options) {
    const candidate = record[app];
    if (candidate === undefined) {
      continue;
    }
    const validated = EndpointRecordSchema.safeParse(candidate);
    if (validated.success && validated.data.app === app) {
      map[app] = validated.data;
    }
  }
  return map;
}

/** Atomically merges an endpoint record into `endpoints.json` under a cross-process lockfile. */
export async function writeEndpointDiscovery(
  filePath: string,
  entry: EndpointRecord,
): Promise<void> {
  const validated = EndpointRecordSchema.safeParse(entry);
  if (!validated.success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid endpoint discovery record");
  }

  const resolvedPath = path.resolve(filePath);
  const lockPath = `${resolvedPath}.lock`;
  await mkdir(path.dirname(resolvedPath), { recursive: true });

  await acquireLock(lockPath);
  const tmpPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const existing = await readDiscoveryMapLenient(resolvedPath);
    const merged: DiscoveryMap = {
      ...existing,
      [validated.data.app]: validated.data,
    };

    const handle = await open(tmpPath, "wx");
    try {
      await handle.writeFile(JSON.stringify(merged, null, 2), "utf8");
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmpPath, resolvedPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    if (err instanceof PulseError) {
      throw err;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to write endpoint discovery file");
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

/** Reads an endpoint record for `app`; returns `null` when missing, corrupt, or invalid. */
export async function readEndpointDiscovery(
  filePath: string,
  app: PulseAppId,
): Promise<EndpointRecord | null> {
  if (!PulseAppIdSchema.safeParse(app).success) {
    return null;
  }
  const map = await readDiscoveryMapLenient(path.resolve(filePath));
  return map[app] ?? null;
}
