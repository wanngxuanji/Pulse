import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { PulseError } from "@pulse/protocol";

export interface StageAndPublishOptions {
  destinationPath: string;
  immutableInputPaths?: string[];
  overwrite?: boolean;
  writeTemp: (tempPath: string) => Promise<void>;
  verifyTemp?: (tempPath: string) => Promise<void>;
}

const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  // Credential & secret directories/files across Windows, macOS, Linux
  /(?:^|\/)\.(?:ssh|aws|gnupg|kube|docker|netrc|npmrc|pypirc)(?:\/|$)/i,
  // Windows system & credential stores
  /^[a-z]:\/windows\/(?:system32|syswow64|winsxs|security)(?:\/|$)/i,
  /^[a-z]:\/programdata\/microsoft\/crypto(?:\/|$)/i,
  /\/appdata\/roaming\/microsoft\/(?:credentials|protect)(?:\/|$)/i,
  // Windows device / extended namespace escapes
  /^\/\/[.?]\//i,
  // POSIX & macOS system directories
  /^\/(?:etc|private\/etc|proc|sys|dev|boot|sbin|usr\/sbin|system\/library|library\/keychains)(?:\/|$)/i,
];

function assertValidPathString(value: string, fieldName: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `${fieldName} must be a non-empty string without NUL bytes`,
    );
  }
}

function normalizePosixSlashes(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function assertNotSensitivePath(targetPath: string): void {
  const normalized = normalizePosixSlashes(targetPath);
  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    if (pattern.test(normalized)) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Refusing to write to sensitive system or credential path: ${targetPath}`,
        { path: targetPath },
      );
    }
  }
}

function normalizeForComparison(filePath: string): string {
  const resolved = path.normalize(path.resolve(filePath));
  const parsed = path.parse(resolved);
  const trimmed = resolved.length > parsed.root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Resolves the realpath of the deepest existing ancestor of `targetPath`
 * and re-attaches any non-existent trailing path segments.
 * This catches symlinked/junctioned parent directories before any file is written.
 */
async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = await realpath(current);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

async function tryLstat(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Best-effort cleanup; avoid masking the primary error.
    }
  }
}

async function allocateTempPath(directory: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = path.join(directory, `.pulse_tmp_${randomUUID()}`);
    const existing = await tryLstat(candidate);
    if (existing === null) {
      return candidate;
    }
  }
  throw new PulseError(
    "ERR_HOST_EXECUTION",
    `Failed to allocate a unique temporary staging path in ${directory}`,
  );
}

/**
 * Stages output into a hidden same-directory temporary file (`.pulse_tmp_<uuid>`),
 * runs optional verification, and atomically publishes it to `destinationPath`.
 *
 * Guarantees:
 * - Refuses NUL bytes, sensitive system/credential paths, symlink targets, and immutable inputs.
 * - Resolves parent directory realpaths to catch symlink/junction escapes.
 * - Cleans up the staged temporary file on any write, verification, or publish failure.
 */
export async function stageAndPublishFile(
  opts: StageAndPublishOptions,
): Promise<{ publishedPath: string }> {
  assertValidPathString(opts.destinationPath, "destinationPath");
  if (typeof opts.writeTemp !== "function") {
    throw new PulseError("ERR_INVALID_PARAMS", "writeTemp must be a function");
  }

  const overwrite = opts.overwrite === true;
  const resolvedDest = path.resolve(opts.destinationPath);

  assertNotSensitivePath(opts.destinationPath);
  assertNotSensitivePath(resolvedDest);

  // Check the un-followed destination first so direct symlinks are rejected immediately.
  const initialStat = await tryLstat(resolvedDest);
  if (initialStat !== null) {
    if (initialStat.isSymbolicLink()) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Refusing to publish to symbolic link target: ${resolvedDest}`,
        { destinationPath: resolvedDest },
      );
    }
    if (initialStat.isDirectory()) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Destination path is a directory: ${resolvedDest}`,
        { destinationPath: resolvedDest },
      );
    }
  }

  // Canonicalize the parent directory to detect symlink/junction escapes.
  const canonicalParent = await canonicalizePath(path.dirname(resolvedDest));
  const canonicalDest = path.join(canonicalParent, path.basename(resolvedDest));

  assertNotSensitivePath(canonicalDest);

  // Re-check canonical destination for symlink/directory if parent was redirected.
  if (normalizeForComparison(canonicalDest) !== normalizeForComparison(resolvedDest)) {
    const canonicalStat = await tryLstat(canonicalDest);
    if (canonicalStat !== null) {
      if (canonicalStat.isSymbolicLink()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Refusing to publish to symbolic link target: ${canonicalDest}`,
          { destinationPath: canonicalDest },
        );
      }
      if (canonicalStat.isDirectory()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Destination path is a directory: ${canonicalDest}`,
          { destinationPath: canonicalDest },
        );
      }
    }
  }

  // Enforce immutable input protection (handles relative, mixed-case Win32, and symlinked parents).
  const immutableKeys = new Set<string>();
  for (const inputPath of opts.immutableInputPaths ?? []) {
    assertValidPathString(inputPath, "immutableInputPaths entry");
    immutableKeys.add(normalizeForComparison(path.resolve(inputPath)));
    immutableKeys.add(normalizeForComparison(await canonicalizePath(inputPath)));
  }

  if (
    immutableKeys.has(normalizeForComparison(resolvedDest)) ||
    immutableKeys.has(normalizeForComparison(canonicalDest))
  ) {
    throw new PulseError("ERR_PERMISSION_DENIED", "Refusing to overwrite immutable input file", {
      destinationPath: resolvedDest,
    });
  }

  if (initialStat !== null && !overwrite) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Destination file already exists and overwrite is disabled: ${resolvedDest}`,
      { destinationPath: resolvedDest },
    );
  }

  await mkdir(canonicalParent, { recursive: true });
  const tempPath = await allocateTempPath(canonicalParent);

  try {
    await opts.writeTemp(tempPath);

    const stagedStat = await tryLstat(tempPath);
    if (stagedStat === null || stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Staged temporary file is missing or not a regular file: ${tempPath}`,
      );
    }

    if (opts.verifyTemp !== undefined) {
      await opts.verifyTemp(tempPath);
    }

    // Re-check target right before publish to narrow TOCTOU races.
    const prePublishStat = await tryLstat(canonicalDest);
    if (prePublishStat !== null) {
      if (prePublishStat.isSymbolicLink()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Refusing to publish to symbolic link target: ${canonicalDest}`,
          { destinationPath: canonicalDest },
        );
      }
      if (prePublishStat.isDirectory()) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Destination path is a directory: ${canonicalDest}`,
          { destinationPath: canonicalDest },
        );
      }
      if (!overwrite) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Destination file already exists and overwrite is disabled: ${canonicalDest}`,
          { destinationPath: canonicalDest },
        );
      }
    }

    if (overwrite) {
      await rename(tempPath, canonicalDest);
    } else {
      try {
        await link(tempPath, canonicalDest);
        await unlink(tempPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Destination file already exists and overwrite is disabled: ${canonicalDest}`,
            { destinationPath: canonicalDest },
            { cause: err },
          );
        }
        if (
          code === "EPERM" ||
          code === "EACCES" ||
          code === "EXDEV" ||
          code === "ENOTSUP" ||
          code === "ENOSYS"
        ) {
          const raceStat = await tryLstat(canonicalDest);
          if (raceStat !== null) {
            throw new PulseError(
              "ERR_PERMISSION_DENIED",
              `Destination file already exists and overwrite is disabled: ${canonicalDest}`,
              { destinationPath: canonicalDest },
            );
          }
          await rename(tempPath, canonicalDest);
        } else {
          throw err;
        }
      }
    }

    return { publishedPath: canonicalDest };
  } finally {
    await safeUnlink(tempPath);
  }
}
