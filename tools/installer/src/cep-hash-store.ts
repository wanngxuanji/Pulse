import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface InstalledCepRecord {
  bundleId: string;
  version: string | null;
  contentSha256: string;
  signed: boolean;
  installedAt: string;
  mode: "copy" | "symlink";
}

export interface InstalledCepHashStore {
  schemaVersion: 1;
  apps: Partial<Record<PulseAppId, InstalledCepRecord>>;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function assertSafeHashFilePath(hashFilePath: string): string {
  if (typeof hashFilePath !== "string" || hashFilePath.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "hashFilePath must be a non-empty string");
  }
  if (hashFilePath.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "hashFilePath must not contain NUL bytes");
  }
  return path.resolve(hashFilePath);
}

function validateInstalledCepRecord(raw: unknown, app: PulseAppId): InstalledCepRecord {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': expected object`,
    );
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.bundleId !== "string" || rec.bundleId.trim().length === 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': missing bundleId`,
    );
  }
  if (rec.version !== null && typeof rec.version !== "string") {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': version must be string or null`,
    );
  }
  if (typeof rec.contentSha256 !== "string" || !SHA256_HEX_RE.test(rec.contentSha256)) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': contentSha256 must be 64-char hex`,
    );
  }
  if (typeof rec.signed !== "boolean") {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': signed must be boolean`,
    );
  }
  if (typeof rec.installedAt !== "string" || rec.installedAt.trim().length === 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': installedAt must be ISO timestamp string`,
    );
  }
  if (rec.mode !== "copy" && rec.mode !== "symlink") {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid installed CEP hash record for '${app}': mode must be 'copy' or 'symlink'`,
    );
  }

  return {
    bundleId: rec.bundleId,
    version: rec.version,
    contentSha256: rec.contentSha256.toLowerCase(),
    signed: rec.signed,
    installedAt: rec.installedAt,
    mode: rec.mode,
  };
}

function validateStore(raw: unknown): InstalledCepHashStore {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PulseError("ERR_INVALID_PARAMS", "installed-cep-hash.json root must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Unsupported installed-cep-hash.json schemaVersion: ${String(obj.schemaVersion)}`,
    );
  }
  if (typeof obj.apps !== "object" || obj.apps === null || Array.isArray(obj.apps)) {
    throw new PulseError("ERR_INVALID_PARAMS", "installed-cep-hash.json 'apps' must be an object");
  }

  const apps: Partial<Record<PulseAppId, InstalledCepRecord>> = {};
  for (const [key, value] of Object.entries(obj.apps as Record<string, unknown>)) {
    const parsedApp = PulseAppIdSchema.safeParse(key);
    if (!parsedApp.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Unsupported Pulse app '${key}' in installed-cep-hash.json`,
      );
    }
    if (value !== undefined) {
      apps[parsedApp.data] = validateInstalledCepRecord(value, parsedApp.data);
    }
  }

  return {
    schemaVersion: 1,
    apps,
  };
}

/**
 * Reads the external CEP hash marker store (`installed-cep-hash.json` outside `CEP/extensions/`).
 * Returns an empty v1 store when the file does not yet exist.
 */
export async function readInstalledCepHashStore(
  hashFilePath: string,
): Promise<InstalledCepHashStore> {
  const resolved = assertSafeHashFilePath(hashFilePath);

  let rawText: string;
  try {
    rawText = await fs.readFile(resolved, "utf8");
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { schemaVersion: 1, apps: {} };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Failed to parse installed CEP hash store JSON at '${resolved}'`,
    );
  }

  return validateStore(parsed);
}

/**
 * Atomically writes the external CEP hash marker store (`installed-cep-hash.json` outside
 * `CEP/extensions/`) via temp-file + rename so partial writes never corrupt version tracking.
 */
export async function writeInstalledCepHashStore(
  hashFilePath: string,
  store: InstalledCepHashStore,
): Promise<void> {
  const resolved = assertSafeHashFilePath(hashFilePath);
  const validated = validateStore(store);

  const parentDir = path.dirname(resolved);
  await fs.mkdir(parentDir, { recursive: true });

  const tmpPath = path.join(
    parentDir,
    `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;

  try {
    await fs.writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmpPath, resolved);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
