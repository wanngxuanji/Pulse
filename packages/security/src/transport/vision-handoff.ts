import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PulseError, Sha256HexSchema, VISION_HANDOFF_DIR_NAME } from "@pulse/protocol";

export const DEFAULT_VISION_HANDOFF_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_VISION_HANDOFF_TTL_MS = 5 * 60 * 1000;

const VISION_FRAME_FILE_RE = /^pulse-frame-[0-9a-f-]+\.(?:png|jpe?g)$/i;
const VISION_SWEEP_FILE_RE = /^pulse-frame-[0-9a-f-]+\.(?:png|jpe?g|tmp)$/i;
const IO_RETRY_LIMIT = 5;

export interface WriteVisionHandoffOptions {
  handoffDir?: string;
  extension?: "png" | "jpeg";
  maxBytes?: number;
  sweepStale?: boolean;
  staleTtlMs?: number;
}

export interface VisionHandoffWriteResult {
  framePath: string;
  sha256: string;
  byteLength: number;
}

export interface ReadVisionHandoffOptions {
  handoffDir?: string;
  maxBytes?: number;
}

export interface SweepVisionHandoffOptions {
  handoffDir?: string;
  maxAgeMs?: number;
  nowMs?: number;
}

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

function normalizeForContainment(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyInsideDir(parentDir: string, candidatePath: string): boolean {
  const normParent = normalizeForContainment(parentDir);
  const normCandidate = normalizeForContainment(candidatePath);
  const rel = path.relative(normParent, normCandidate);
  if (rel.length === 0 || rel === "." || rel === "..") {
    return false;
  }
  if (
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  if (rel.includes(path.sep) || rel.includes("/") || rel.includes("\\")) {
    return false;
  }
  return true;
}

/** Returns the default loopback vision handoff directory under the system temp dir. */
export function getDefaultVisionHandoffDir(baseTempDir?: string): string {
  return path.join(baseTempDir ?? os.tmpdir(), VISION_HANDOFF_DIR_NAME);
}

/**
 * Atomically writes a captured vision frame into the dedicated handoff directory
 * with owner-only permissions and returns its canonical path and SHA-256 digest.
 */
export async function writeVisionHandoffFile(
  bytes: Buffer,
  opts?: WriteVisionHandoffOptions,
): Promise<VisionHandoffWriteResult> {
  const maxBytes = opts?.maxBytes ?? DEFAULT_VISION_HANDOFF_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxBytes must be a positive integer");
  }

  const extension = opts?.extension ?? "png";
  if (extension !== "png" && extension !== "jpeg") {
    throw new PulseError("ERR_INVALID_PARAMS", "extension must be 'png' or 'jpeg'");
  }

  if (!Buffer.isBuffer(bytes) || bytes.byteLength <= 0 || bytes.byteLength > maxBytes) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      !Buffer.isBuffer(bytes) || bytes.byteLength <= 0
        ? "Vision handoff payload must be a non-empty Buffer"
        : `Vision handoff payload exceeds maxBytes (${maxBytes})`,
    );
  }

  const handoffDir = opts?.handoffDir ?? getDefaultVisionHandoffDir();
  if (handoffDir.trim().length === 0 || handoffDir.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid vision handoff directory");
  }

  let dirReal: string;
  try {
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(handoffDir, 0o700).catch(() => undefined);
    }
    dirReal = await realpath(handoffDir);
  } catch {
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to prepare vision handoff directory");
  }

  if (opts?.sweepStale !== false) {
    await sweepStaleVisionHandoffFiles({
      handoffDir: dirReal,
      maxAgeMs: opts?.staleTtlMs ?? DEFAULT_VISION_HANDOFF_TTL_MS,
    }).catch(() => undefined);
  }

  const id = randomUUID();
  const tmpPath = path.join(dirReal, `pulse-frame-${id}.tmp`);
  const finalPath = path.join(dirReal, `pulse-frame-${id}.${extension}`);

  try {
    const handle = await open(tmpPath, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600);
    }
    await renameWithRetry(tmpPath, finalPath);
    if (process.platform !== "win32") {
      await chmod(finalPath, 0o600);
    }
    const canonicalPath = await realpath(finalPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      framePath: canonicalPath,
      sha256,
      byteLength: bytes.byteLength,
    };
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    if (err instanceof PulseError) {
      throw err;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to write vision handoff file");
  }
}

/**
 * Verifies strict handoff-directory containment, non-symlink regular file status,
 * size bounds, and constant-time SHA-256 integrity, then unlinks the handoff file.
 * Paths failing containment/symlink/filename checks are rejected without unlinking.
 */
export async function readAndConsumeVisionHandoffFile(
  framePath: string,
  expectedSha256: string,
  opts?: ReadVisionHandoffOptions,
): Promise<Buffer> {
  if (typeof framePath !== "string" || framePath.trim().length === 0 || framePath.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid vision handoff framePath");
  }
  if (!Sha256HexSchema.safeParse(expectedSha256).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Expected 64-char lowercase hex SHA-256");
  }

  const maxBytes = opts?.maxBytes ?? DEFAULT_VISION_HANDOFF_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxBytes must be a positive integer");
  }

  const handoffDir = opts?.handoffDir ?? getDefaultVisionHandoffDir();
  if (handoffDir.trim().length === 0 || handoffDir.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid vision handoff directory");
  }

  let dirReal: string;
  try {
    dirReal = await realpath(handoffDir);
  } catch {
    if (!isStrictlyInsideDir(handoffDir, framePath)) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        "Vision handoff path escapes handoff directory",
      );
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Vision handoff directory not found");
  }

  let lst;
  try {
    lst = await lstat(framePath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      if (!isStrictlyInsideDir(dirReal, framePath) && !isStrictlyInsideDir(handoffDir, framePath)) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          "Vision handoff path escapes handoff directory",
        );
      }
      throw new PulseError("ERR_HOST_EXECUTION", "Vision handoff file not found");
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to inspect vision handoff file");
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "Vision handoff target must be a regular non-symlink file",
    );
  }

  let fileReal: string;
  try {
    fileReal = await realpath(framePath);
  } catch {
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to resolve vision handoff file path");
  }

  if (!isStrictlyInsideDir(dirReal, fileReal)) {
    throw new PulseError("ERR_PERMISSION_DENIED", "Vision handoff path escapes handoff directory");
  }

  const baseName = path.basename(fileReal);
  if (
    !VISION_FRAME_FILE_RE.test(baseName) ||
    !VISION_FRAME_FILE_RE.test(path.basename(framePath))
  ) {
    throw new PulseError("ERR_PERMISSION_DENIED", "Vision handoff filename is not permitted");
  }

  try {
    const st = await stat(fileReal);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        st.size <= 0
          ? "Vision handoff file is empty"
          : `Vision handoff file exceeds maxBytes (${maxBytes})`,
      );
    }

    const bytes = await readFile(fileReal);
    if (bytes.byteLength <= 0 || bytes.byteLength > maxBytes) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        bytes.byteLength <= 0
          ? "Vision handoff file is empty"
          : `Vision handoff file exceeds maxBytes (${maxBytes})`,
      );
    }

    const actualSha256 = createHash("sha256").update(bytes).digest("hex");
    const actualBuf = Buffer.from(actualSha256, "hex");
    const expectedBuf = Buffer.from(expectedSha256, "hex");
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new PulseError("ERR_AUTH_INVALID", "Vision handoff SHA-256 verification failed");
    }

    return bytes;
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to read vision handoff file");
  } finally {
    await unlink(fileReal).catch(() => undefined);
  }
}

/**
 * Deletes stale `pulse-frame-*.{png,jpg,jpeg,tmp}` regular files in `handoffDir`
 * older than `maxAgeMs`. Never throws when the directory does not exist.
 */
export async function sweepStaleVisionHandoffFiles(
  opts?: SweepVisionHandoffOptions,
): Promise<number> {
  const handoffDir = opts?.handoffDir ?? getDefaultVisionHandoffDir();
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_VISION_HANDOFF_TTL_MS;
  const nowMs = opts?.nowMs ?? Date.now();

  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxAgeMs must be a non-negative finite number");
  }
  if (!Number.isFinite(nowMs)) {
    throw new PulseError("ERR_INVALID_PARAMS", "nowMs must be a finite number");
  }

  let entries: string[];
  try {
    entries = await readdir(handoffDir);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return 0;
    }
    throw new PulseError("ERR_HOST_EXECUTION", "Failed to list vision handoff directory");
  }

  let deleted = 0;
  for (const entry of entries) {
    if (!VISION_SWEEP_FILE_RE.test(entry)) {
      continue;
    }
    const fullPath = path.join(handoffDir, entry);
    let st;
    try {
      st = await lstat(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      continue;
    }
    if (nowMs - st.mtimeMs >= maxAgeMs) {
      try {
        await unlink(fullPath);
        deleted += 1;
      } catch {
        // Ignore concurrent deletion or transient errors during best-effort sweep
      }
    }
  }

  return deleted;
}
