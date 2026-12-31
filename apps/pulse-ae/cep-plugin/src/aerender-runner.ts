import { execFile, spawn, type ExecFileException, type ExecFileOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultKillProcessTree, type KillTreeFn, type SpawnFn } from "@pulse/media-engine";
import { PulseError } from "@pulse/protocol";

const DEFAULT_AERENDER_TIMEOUT_MS = 90_000;
const MAX_CAPTURE_OUTPUT_BYTES = 1024 * 1024; // 1 MiB
const GPU_OOM_CODE_RE = /(?:^|[^\d])19969(?:[^\d]|$)/;
const GPU_RENDER_ERR_RE = /\b(?:gpu|opencl|cuda|metal)\b/i;

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: (
    error: ExecFileException | null,
    stdout: string | Buffer,
    stderr: string | Buffer,
  ) => void,
) => unknown;

export interface FindAerenderOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  accessImpl?: (filePath: string) => Promise<void>;
}

export interface AerenderClipOptions {
  aerenderPath: string;
  projectPath: string;
  compName: string;
  startFrame: number;
  endFrame: number;
  outputPath: string;
  outputModuleTemplate?: string;
  preferSoftwareFallback?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  spawnImpl?: SpawnFn;
  execFileImpl?: ExecFileFn;
  killTreeImpl?: KillTreeFn;
  useTempProjectCopy?: boolean;
  copyProjectImpl?: (srcProjectPath: string, dstProjectPath: string) => Promise<void>;
  maxOutputBytes?: number;
}

export interface AerenderClipResult {
  outputPath: string;
  usedSoftwareFallback: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  warnings: string[];
}

interface SingleRunOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/**
 * Returns candidate paths for the Adobe After Effects `aerender` CLI binary
 * ordered from newest (2026) to older (2024) releases.
 */
export function resolveDefaultAerenderPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates: string[] = [];
  const envOverride = env.PULSE_AERENDER_PATH?.trim();
  if (envOverride && envOverride.length > 0) {
    candidates.push(envOverride);
  }

  if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    candidates.push(
      path.win32.join(
        programFiles,
        "Adobe",
        "Adobe After Effects 2026",
        "Support Files",
        "aerender.exe",
      ),
      path.win32.join(
        programFiles,
        "Adobe",
        "Adobe After Effects 2025",
        "Support Files",
        "aerender.exe",
      ),
      path.win32.join(
        programFiles,
        "Adobe",
        "Adobe After Effects 2024",
        "Support Files",
        "aerender.exe",
      ),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Adobe After Effects 2026/aerender",
      "/Applications/Adobe After Effects 2025/aerender",
      "/Applications/Adobe After Effects 2024/aerender",
    );
  }

  return Array.from(new Set(candidates));
}

/**
 * Resolves the first accessible `aerender` binary path on disk, or `null` if unavailable.
 * When `configuredPath` is supplied, only that explicit path is checked.
 */
export async function findAerenderBinary(
  configuredPath?: string,
  options?: FindAerenderOptions,
): Promise<string | null> {
  const accessFn = options?.accessImpl ?? ((p: string) => fs.access(p));
  const trimmedConfigured = configuredPath?.trim();
  const candidates =
    trimmedConfigured && trimmedConfigured.length > 0
      ? [trimmedConfigured]
      : resolveDefaultAerenderPath(options?.platform, options?.env);

  for (const candidate of candidates) {
    try {
      await accessFn(candidate);
      return candidate;
    } catch {
      // Candidate not accessible; try next path
    }
  }
  return null;
}

function assertSafeArg(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\u0000")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `${label} must be a non-empty string without NUL bytes`,
    );
  }
}

function isGpuOomError(exitCode: number | null, stdout: string, stderr: string): boolean {
  if (exitCode === 0) {
    return false;
  }
  if (exitCode === 19969) {
    return true;
  }
  const combined = `${stdout}\n${stderr}`;
  return GPU_OOM_CODE_RE.test(combined) || GPU_RENDER_ERR_RE.test(combined);
}

function appendBounded(
  chunks: Buffer[],
  currentBytes: number,
  incoming: Buffer,
  maxBytes: number,
): number {
  if (currentBytes >= maxBytes) {
    return currentBytes;
  }
  const remaining = maxBytes - currentBytes;
  if (incoming.length <= remaining) {
    chunks.push(incoming);
    return currentBytes + incoming.length;
  }
  chunks.push(incoming.subarray(0, remaining));
  return maxBytes;
}

function runViaExecFile(
  execFileFn: ExecFileFn,
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Promise<SingleRunOutcome> {
  if (signal?.aborted) {
    return Promise.reject(new PulseError("ERR_TIMEOUT", "aerender execution aborted before start"));
  }

  return new Promise<SingleRunOutcome>((resolve, reject) => {
    const startedAt = Date.now();
    execFileFn(
      binary,
      args,
      {
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: maxOutputBytes,
        signal,
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;
        const stdoutStr = Buffer.isBuffer(stdout) ? stdout.toString("utf8") : String(stdout ?? "");
        const stderrStr = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");

        if (!error) {
          resolve({
            exitCode: 0,
            signal: null,
            stdout: stdoutStr.slice(0, maxOutputBytes),
            stderr: stderrStr.slice(0, maxOutputBytes),
            durationMs,
          });
          return;
        }

        const errCode = (error as NodeJS.ErrnoException).code;
        if (errCode === "ENOENT") {
          reject(
            new PulseError(
              "ERR_DEPENDENCY_MISSING",
              `aerender binary not found at ${binary}`,
              { binary, code: "ENOENT" },
              { cause: error },
            ),
          );
          return;
        }
        if (error.killed || errCode === "ABORT_ERR" || signal?.aborted) {
          reject(
            new PulseError(
              "ERR_TIMEOUT",
              `aerender timed out or was aborted after ${timeoutMs}ms`,
              {
                binary,
                timeoutMs,
              },
            ),
          );
          return;
        }

        const numericExit = typeof error.code === "number" ? error.code : 1;
        resolve({
          exitCode: numericExit,
          signal: error.signal ?? null,
          stdout: stdoutStr.slice(0, maxOutputBytes),
          stderr: stderrStr.slice(0, maxOutputBytes),
          durationMs,
        });
      },
    );
  });
}

function runViaSpawn(
  spawnFn: SpawnFn,
  killTreeFn: KillTreeFn,
  platform: NodeJS.Platform,
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Promise<SingleRunOutcome> {
  if (signal?.aborted) {
    return Promise.reject(new PulseError("ERR_TIMEOUT", "aerender execution aborted before spawn"));
  }

  return new Promise<SingleRunOutcome>((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawnFn(binary, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const failAndKill = (err: PulseError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void Promise.resolve(killTreeFn(child, platform))
        .catch(() => undefined)
        .finally(() => {
          reject(err);
        });
    };

    const onAbort = (): void => {
      failAndKill(
        new PulseError("ERR_TIMEOUT", "aerender execution aborted by signal", { binary }),
      );
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      failAndKill(
        new PulseError("ERR_TIMEOUT", `aerender timed out after ${timeoutMs}ms`, {
          binary,
          timeoutMs,
        }),
      );
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, buf, maxOutputBytes);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes = appendBounded(stderrChunks, stderrBytes, buf, maxOutputBytes);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === "ENOENT") {
        reject(
          new PulseError(
            "ERR_DEPENDENCY_MISSING",
            `aerender binary not found at ${binary}`,
            { binary, code: "ENOENT" },
            { cause: err },
          ),
        );
        return;
      }
      reject(
        new PulseError(
          "ERR_HOST_EXECUTION",
          `Failed to spawn aerender: ${err.message}`,
          { binary, code: err.code },
          { cause: err },
        ),
      );
    });

    child.on("close", (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        signal: closeSignal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

function buildErrorMessage(outcome: SingleRunOutcome, label: string): string {
  const snippet = (outcome.stderr.trim() || outcome.stdout.trim()).slice(0, 400);
  return `${label} exited with code ${outcome.exitCode ?? "null"}${outcome.signal ? ` (signal ${outcome.signal})` : ""}${snippet ? `: ${snippet}` : ""}`;
}

/**
 * Renders a composition frame range via Adobe After Effects `aerender` (`shell: false`).
 * When a GPU/VRAM error (including code 19969) occurs and `preferSoftwareFallback` is true,
 * deletes any partial output file and retries once with `-mfr OFF`.
 */
export async function runAerenderClip(options: AerenderClipOptions): Promise<AerenderClipResult> {
  assertSafeArg(options.aerenderPath, "aerenderPath");
  assertSafeArg(options.projectPath, "projectPath");
  assertSafeArg(options.compName, "compName");
  assertSafeArg(options.outputPath, "outputPath");
  if (options.outputModuleTemplate !== undefined) {
    assertSafeArg(options.outputModuleTemplate, "outputModuleTemplate");
  }

  if (!Number.isInteger(options.startFrame) || options.startFrame < 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "startFrame must be a non-negative integer");
  }
  if (!Number.isInteger(options.endFrame) || options.endFrame < options.startFrame) {
    throw new PulseError("ERR_INVALID_PARAMS", "endFrame must be an integer >= startFrame");
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_AERENDER_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "timeoutMs must be a positive finite number");
  }
  const maxOutputBytes = options.maxOutputBytes ?? MAX_CAPTURE_OUTPUT_BYTES;
  if (!Number.isFinite(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxOutputBytes must be a positive finite number");
  }

  const preferSoftwareFallback = options.preferSoftwareFallback ?? true;
  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawnImpl ?? spawn;
  const killTreeFn = options.killTreeImpl ?? defaultKillProcessTree;

  if (options.signal?.aborted) {
    throw new PulseError("ERR_TIMEOUT", "aerender execution aborted before spawn");
  }

  const hasMockRunner = options.spawnImpl !== undefined || options.execFileImpl !== undefined;
  let tempProjectDir: string | null = null;
  let effectiveProjectPath = options.projectPath;

  const shouldAttemptTempCopy = options.useTempProjectCopy !== false;
  if (shouldAttemptTempCopy) {
    const allowSkipOnMissing =
      hasMockRunner && options.copyProjectImpl === undefined && options.useTempProjectCopy !== true;
    let sourceExists = true;
    if (allowSkipOnMissing) {
      try {
        await fs.access(options.projectPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          sourceExists = false;
        } else {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `Failed to access After Effects project for aerender copy: ${options.projectPath}`,
            { projectPath: options.projectPath, code },
            { cause: err },
          );
        }
      }
    }

    if (sourceExists) {
      const rawExt = path.extname(options.projectPath);
      const ext = /^\.aepx?$/i.test(rawExt) ? rawExt : ".aep";
      const createdDir = path.join(
        os.tmpdir(),
        `pulse-aerender-${process.pid}-${randomBytes(8).toString("hex")}`,
      );
      const tempProjectPath = path.join(createdDir, `project${ext}`);
      const copyFn =
        options.copyProjectImpl ?? ((src: string, dst: string) => fs.copyFile(src, dst));
      try {
        await fs.mkdir(createdDir, { mode: 0o700 });
        tempProjectDir = createdDir;
        await copyFn(options.projectPath, tempProjectPath);
        effectiveProjectPath = tempProjectPath;
      } catch (err) {
        if (tempProjectDir) {
          await fs.rm(tempProjectDir, { recursive: true, force: true }).catch(() => undefined);
          tempProjectDir = null;
        }
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Failed to copy After Effects project to private temp path before aerender: ${options.projectPath}`,
          { projectPath: options.projectPath },
          { cause: err },
        );
      }
    }
  }

  try {
    const baseArgs = [
      "-project",
      effectiveProjectPath,
      "-comp",
      options.compName,
      "-s",
      String(options.startFrame),
      "-e",
      String(options.endFrame),
      ...(options.outputModuleTemplate !== undefined
        ? ["-OMtemplate", options.outputModuleTemplate]
        : []),
      "-output",
      options.outputPath,
    ];

    const executeAttempt = (
      args: readonly string[],
      attemptTimeoutMs: number,
    ): Promise<SingleRunOutcome> => {
      if (options.execFileImpl && !options.spawnImpl) {
        return runViaExecFile(
          options.execFileImpl,
          options.aerenderPath,
          args,
          attemptTimeoutMs,
          maxOutputBytes,
          options.signal,
        );
      }
      return runViaSpawn(
        spawnFn,
        killTreeFn,
        platform,
        options.aerenderPath,
        args,
        attemptTimeoutMs,
        maxOutputBytes,
        options.signal,
      );
    };

    const runAttemptWithCleanup = async (
      args: readonly string[],
      attemptTimeoutMs: number,
    ): Promise<SingleRunOutcome> => {
      try {
        return await executeAttempt(args, attemptTimeoutMs);
      } catch (err) {
        if (!(err instanceof PulseError && err.code === "ERR_DEPENDENCY_MISSING")) {
          await fs.unlink(options.outputPath).catch(() => undefined);
        }
        throw err;
      }
    };

    const deadlineMs = Date.now() + timeoutMs;
    const first = await runAttemptWithCleanup(baseArgs, timeoutMs);

    if (first.exitCode === 0) {
      return {
        outputPath: options.outputPath,
        usedSoftwareFallback: false,
        exitCode: 0,
        stdout: first.stdout,
        stderr: first.stderr,
        durationMs: first.durationMs,
        warnings: [],
      };
    }

    await fs.unlink(options.outputPath).catch(() => undefined);

    if (preferSoftwareFallback && isGpuOomError(first.exitCode, first.stdout, first.stderr)) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new PulseError(
          "ERR_TIMEOUT",
          `aerender timed out after ${timeoutMs}ms before software fallback retry`,
          {
            binary: options.aerenderPath,
            timeoutMs,
            usedSoftwareFallback: false,
          },
        );
      }
      const warnings = [
        `aerender encountered a GPU/MFR render error (${buildErrorMessage(first, "aerender")}); retried with software fallback (-mfr OFF)`,
      ];
      const retry = await runAttemptWithCleanup([...baseArgs, "-mfr", "OFF"], remainingMs);
      if (retry.exitCode === 0) {
        return {
          outputPath: options.outputPath,
          usedSoftwareFallback: true,
          exitCode: 0,
          stdout: retry.stdout,
          stderr: retry.stderr,
          durationMs: first.durationMs + retry.durationMs,
          warnings,
        };
      }

      await fs.unlink(options.outputPath).catch(() => undefined);
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        buildErrorMessage(retry, "aerender software fallback (-mfr OFF)"),
        {
          exitCode: retry.exitCode,
          usedSoftwareFallback: true,
          stderr: retry.stderr.slice(0, 4096),
        },
      );
    }

    throw new PulseError("ERR_HOST_EXECUTION", buildErrorMessage(first, "aerender"), {
      exitCode: first.exitCode,
      usedSoftwareFallback: false,
      stderr: first.stderr.slice(0, 4096),
    });
  } finally {
    if (tempProjectDir) {
      await fs.rm(tempProjectDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// Re-export execFile type compatibility helper if needed by callers
export type { ExecFileOptions };
export const defaultExecFile: ExecFileFn = execFile;
