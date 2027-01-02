import fs from "node:fs/promises";
import path from "node:path";
import { PulseError } from "@pulse/protocol";
import { sanitizeFfmpegNumber, type FfmpegRunner, type RunOptions } from "./ffmpeg-runner.js";

export const DEFAULT_MAX_BATCH_CAPTURE_BYTES = 12 * 1024 * 1024;
export const DEFAULT_MAX_FRAME_CAPTURE_BYTES = 4 * 1024 * 1024;
export const MAX_BATCH_CAPTURE_FRAMES = 32;

export interface BatchKeyframeCaptureOptions {
  outputDir: string;
  filenamePrefix?: string;
  scaleWidth?: number;
  maxTotalBytes?: number;
  maxFrameBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CapturedKeyframeEntry {
  index: number;
  timeSec: number;
  filePath: string;
  byteLength: number;
}

export interface BatchKeyframeCaptureResult {
  filePath: string;
  frames: CapturedKeyframeEntry[];
  totalBytes: number;
  usedFallback: boolean;
  warnings: string[];
}

function isFatalRunnerError(err: unknown): err is PulseError {
  return (
    err instanceof PulseError &&
    (err.code === "ERR_DEPENDENCY_MISSING" || err.code === "ERR_TIMEOUT")
  );
}

function sanitizeFilenamePrefix(raw: string | undefined): string {
  if (raw === undefined) {
    return "frame";
  }
  if (typeof raw !== "string" || raw.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "filenamePrefix must be a string without NUL bytes");
  }
  const sanitized = raw.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized : "frame";
}

async function statRegularFileSize(filePath: string): Promise<number | null> {
  try {
    const info = await fs.stat(filePath);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function cleanupBatchFiles(filePaths: readonly string[]): Promise<void> {
  await Promise.all(
    filePaths.map((target) =>
      fs.rm(target, { force: true }).catch(() => {
        // Ignore cleanup errors so primary failure is preserved
      }),
    ),
  );
}

/**
 * Captures multiple video keyframes in a single multi-`-ss` FFmpeg invocation,
 * falling back to per-frame captures ONLY for missing/empty frames and enforcing
 * strict per-frame and total byte-size caps with fail-closed cleanup.
 */
export async function captureKeyframesBatch(
  runner: FfmpegRunner,
  filePath: string,
  timesSec: number[],
  opts?: BatchKeyframeCaptureOptions,
): Promise<BatchKeyframeCaptureResult> {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "filePath must be a non-empty string without NUL bytes",
    );
  }

  const outputDir = opts?.outputDir;
  if (typeof outputDir !== "string" || outputDir.trim().length === 0 || outputDir.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "outputDir must be a non-empty string without NUL bytes",
    );
  }

  if (!Array.isArray(timesSec) || timesSec.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "timesSec must be a non-empty array of timestamps");
  }
  if (timesSec.length > MAX_BATCH_CAPTURE_FRAMES) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `timesSec length (${timesSec.length}) exceeds MAX_BATCH_CAPTURE_FRAMES (${MAX_BATCH_CAPTURE_FRAMES})`,
      { count: timesSec.length, maxFrames: MAX_BATCH_CAPTURE_FRAMES },
    );
  }

  const normalizedTimes: number[] = [];
  const sanitizedTimes: string[] = [];
  for (let i = 0; i < timesSec.length; i += 1) {
    const t = timesSec[i];
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `timesSec[${i}] must be a non-negative finite number`,
        { index: i, value: String(t) },
      );
    }
    const cleanTime = Object.is(t, -0) ? 0 : t;
    normalizedTimes.push(cleanTime);
    sanitizedTimes.push(sanitizeFfmpegNumber(cleanTime, `timesSec[${i}]`));
  }

  const filenamePrefix = sanitizeFilenamePrefix(opts?.filenamePrefix);

  let scaleArgs: string[] = [];
  if (opts?.scaleWidth !== undefined) {
    if (!Number.isSafeInteger(opts.scaleWidth) || opts.scaleWidth <= 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "scaleWidth must be a positive integer");
    }
    const widthStr = sanitizeFfmpegNumber(opts.scaleWidth, "scaleWidth");
    scaleArgs = ["-vf", `scale=${widthStr}:-2`];
  }

  const maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_BATCH_CAPTURE_BYTES;
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxTotalBytes must be a positive integer");
  }

  const maxFrameBytes = opts?.maxFrameBytes ?? DEFAULT_MAX_FRAME_CAPTURE_BYTES;
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxFrameBytes must be a positive integer");
  }

  if (
    opts?.timeoutMs !== undefined &&
    (typeof opts.timeoutMs !== "number" || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)
  ) {
    throw new PulseError("ERR_INVALID_PARAMS", "timeoutMs must be a positive finite number");
  }

  const resolvedOutputDir = path.resolve(outputDir);
  await fs.mkdir(resolvedOutputDir, { recursive: true });

  const outputPaths = normalizedTimes.map((_, i) =>
    path.join(resolvedOutputDir, `${filenamePrefix}_${String(i).padStart(3, "0")}.png`),
  );

  // Remove any pre-existing files at target paths so stale data cannot masquerade as fresh output
  await cleanupBatchFiles(outputPaths);

  const runOpts: RunOptions = {
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };

  // Single-call multi--ss FFmpeg invocation:
  // ["-y", "-ss", t0, "-i", filePath, ..., "-map", "0:v:0", "-frames:v", "1", ...scaleArgs, out0, ...]
  const batchArgs: string[] = ["-y"];
  for (let i = 0; i < sanitizedTimes.length; i += 1) {
    batchArgs.push("-ss", sanitizedTimes[i]!, "-i", filePath);
  }
  for (let i = 0; i < outputPaths.length; i += 1) {
    batchArgs.push("-map", `${i}:v:0`, "-frames:v", "1", ...scaleArgs, outputPaths[i]!);
  }

  let usedFallback = false;
  const warnings: string[] = [];

  try {
    await runner.runFfmpeg(batchArgs, runOpts);
  } catch (err) {
    // Discard any partial/truncated files written before a failed batch exit
    await cleanupBatchFiles(outputPaths);
    if (opts?.signal?.aborted || isFatalRunnerError(err)) {
      throw err;
    }
    usedFallback = true;
    const reason = err instanceof Error ? err.message : String(err);
    warnings.push(
      `Single-call multi--ss batch capture failed (${reason}); falling back to per-frame capture`,
    );
  }

  // Inspect outputs and run per-frame fallback ONLY for missing or zero-byte frames
  const missingIndices: number[] = [];
  for (let i = 0; i < outputPaths.length; i += 1) {
    const size = await statRegularFileSize(outputPaths[i]!);
    if (size === null || size <= 0) {
      missingIndices.push(i);
    }
  }

  if (missingIndices.length > 0) {
    if (opts?.signal?.aborted) {
      await cleanupBatchFiles(outputPaths);
      throw new PulseError("ERR_TIMEOUT", "Batch keyframe capture aborted by signal", {
        filePath,
      });
    }

    if (!usedFallback) {
      usedFallback = true;
      warnings.push(
        `Single-call batch capture left missing or empty frames (${missingIndices.join(", ")}); retrying per-frame capture`,
      );
    }

    for (const idx of missingIndices) {
      if (opts?.signal?.aborted) {
        await cleanupBatchFiles(outputPaths);
        throw new PulseError("ERR_TIMEOUT", "Batch keyframe capture aborted by signal", {
          filePath,
          frameIndex: idx,
        });
      }

      const singleArgs = [
        "-y",
        "-ss",
        sanitizedTimes[idx]!,
        "-i",
        filePath,
        "-frames:v",
        "1",
        ...scaleArgs,
        outputPaths[idx]!,
      ];

      try {
        await runner.runFfmpeg(singleArgs, runOpts);
      } catch (err) {
        await cleanupBatchFiles(outputPaths);
        if (opts?.signal?.aborted || isFatalRunnerError(err)) {
          throw err;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Per-frame fallback capture failed for frame ${idx} at ${normalizedTimes[idx]}s: ${reason}`,
          {
            filePath,
            frameIndex: idx,
            timeSec: normalizedTimes[idx],
          },
          { cause: err },
        );
      }

      const fallbackSize = await statRegularFileSize(outputPaths[idx]!);
      if (fallbackSize === null || fallbackSize <= 0) {
        await cleanupBatchFiles(outputPaths);
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Per-frame fallback capture produced a missing or empty file for frame ${idx} at ${normalizedTimes[idx]}s`,
          {
            filePath,
            frameIndex: idx,
            timeSec: normalizedTimes[idx],
            outputPath: outputPaths[idx],
          },
        );
      }
    }
  }

  // Verify every frame exists, is non-empty, and satisfies per-frame and total byte caps
  const frames: CapturedKeyframeEntry[] = [];
  let totalBytes = 0;

  for (let i = 0; i < outputPaths.length; i += 1) {
    const outPath = outputPaths[i]!;
    const size = await statRegularFileSize(outPath);
    if (size === null || size <= 0) {
      await cleanupBatchFiles(outputPaths);
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Captured keyframe ${i} is missing or empty after capture`,
        { filePath, frameIndex: i, outputPath: outPath },
      );
    }

    totalBytes += size;

    if (size > maxFrameBytes) {
      await cleanupBatchFiles(outputPaths);
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Captured keyframe ${i} (${size} bytes) exceeds maxFrameBytes cap (${maxFrameBytes} bytes)`,
        {
          filePath,
          frameIndex: i,
          frameBytes: size,
          totalBytes,
          maxTotalBytes,
          maxFrameBytes,
        },
      );
    }

    if (totalBytes > maxTotalBytes) {
      await cleanupBatchFiles(outputPaths);
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Batch keyframe capture total size (${totalBytes} bytes) exceeds maxTotalBytes cap (${maxTotalBytes} bytes)`,
        {
          filePath,
          frameIndex: i,
          totalBytes,
          maxTotalBytes,
          maxFrameBytes,
        },
      );
    }

    frames.push({
      index: i,
      timeSec: normalizedTimes[i]!,
      filePath: outPath,
      byteLength: size,
    });
  }

  return {
    filePath,
    frames,
    totalBytes,
    usedFallback,
    warnings,
  };
}
