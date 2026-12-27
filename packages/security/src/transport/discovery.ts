import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import { z } from "zod";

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

async function readDiscoveryMapLenient(filePath: string): Promise<DiscoveryMap> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch {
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

/** Atomically merges an endpoint record into `endpoints.json` via temp file + rename. */
export async function writeEndpointDiscovery(
  filePath: string,
  entry: EndpointRecord,
): Promise<void> {
  const validated = EndpointRecordSchema.safeParse(entry);
  if (!validated.success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid endpoint discovery record");
  }

  const resolvedPath = path.resolve(filePath);
  await mkdir(path.dirname(resolvedPath), { recursive: true });

  const existing = await readDiscoveryMapLenient(resolvedPath);
  const merged: DiscoveryMap = {
    ...existing,
    [validated.data.app]: validated.data,
  };

  const tmpPath = `${resolvedPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tmpPath, "wx");
    try {
      await handle.writeFile(JSON.stringify(merged, null, 2), "utf8");
    } finally {
      await handle.close();
    }
    await rename(tmpPath, resolvedPath);
  } catch {
    await unlink(tmpPath).catch(() => {});
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to write endpoint discovery file");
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
