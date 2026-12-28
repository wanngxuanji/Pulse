import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import {
  MediaProbeResultSchema,
  PulseError,
  type MediaProbeResult,
  type Timebase,
} from "@pulse/protocol";
import type { FfmpegRunner } from "./ffmpeg-runner.js";

const DEFAULT_PARTIAL_HASH_BYTES = 65_536;

const STILL_IMAGE_CODECS = new Set(["mjpeg", "png", "webp", "bmp", "tiff", "gif", "ppm"]);

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_rate?: string | number;
  channels?: number;
  duration?: string | number;
  nb_frames?: string | number;
  disposition?: {
    attached_pic?: number;
  };
}

interface FfprobeFormat {
  format_name?: string;
  duration?: string | number;
}

interface FfprobeJson {
  format?: FfprobeFormat;
  streams?: FfprobeStream[];
}

export interface ParsedRationalFrameRate {
  numerator: number;
  denominator: number;
  fps: number;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

/**
 * Parses an FFprobe rational frame rate string (e.g. `"30000/1001"`, `"24/1"`, `"60"`).
 * Guards against `"0/0"`, `"0/1"`, division by zero, negative, and non-finite rates.
 */
export function parseRationalFrameRate(raw: string | undefined): ParsedRationalFrameRate | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length !== 2) {
      return null;
    }
    const numStr = parts[0]!.trim();
    const denStr = parts[1]!.trim();
    if (!/^\d+$/.test(numStr) || !/^\d+$/.test(denStr)) {
      return null;
    }
    const numerator = Number(numStr);
    const denominator = Number(denStr);
    if (
      !Number.isSafeInteger(numerator) ||
      !Number.isSafeInteger(denominator) ||
      numerator <= 0 ||
      denominator <= 0
    ) {
      return null;
    }
    const fps = numerator / denominator;
    if (!Number.isFinite(fps) || fps <= 0) {
      return null;
    }
    return { numerator, denominator, fps };
  }

  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  if (Number.isInteger(parsed)) {
    return { numerator: parsed, denominator: 1, fps: parsed };
  }

  const decimalPlaces = trimmed.split(".")[1]?.length ?? 0;
  const scale = Math.min(1_000_000, 10 ** decimalPlaces);
  const rawNum = Math.round(parsed * scale);
  const divisor = gcd(rawNum, scale);
  const numerator = rawNum / divisor;
  const denominator = scale / divisor;
  if (numerator <= 0 || denominator <= 0) {
    return null;
  }
  return { numerator, denominator, fps: numerator / denominator };
}

/**
 * Computes a SHA-256 hex digest over the first `maxBytes` (default 64 KB) of a file.
 */
export async function computePartialSha256(
  filePath: string,
  maxBytes: number = DEFAULT_PARTIAL_HASH_BYTES,
): Promise<string> {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "filePath must be a non-empty string without NUL bytes",
    );
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxBytes must be a positive safe integer");
  }

  const handle = await open(filePath, "r");
  try {
    const hash = createHash("sha256");
    const chunkSize = Math.min(maxBytes, 65_536);
    const buffer = Buffer.allocUnsafe(chunkSize);
    let remaining = maxBytes;
    let position = 0;

    while (remaining > 0) {
      const toRead = Math.min(chunkSize, remaining);
      const { bytesRead } = await handle.read(buffer, 0, toRead, position);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= bytesRead;
      position += bytesRead;
    }

    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

function isSingleFrameImageStream(stream: FfprobeStream): boolean {
  if (stream.disposition?.attached_pic === 1) {
    return true;
  }
  const codec = (stream.codec_name ?? "").toLowerCase();
  if (!STILL_IMAGE_CODECS.has(codec)) {
    return false;
  }
  if (stream.nb_frames !== undefined) {
    const frameCount = Number(stream.nb_frames);
    if (Number.isFinite(frameCount) && frameCount > 1) {
      return false;
    }
  }
  return true;
}

function parsePositiveInt(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  return n;
}

function parseNonNegativeFinite(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n;
}

export class MediaProber {
  private readonly cache = new Map<string, MediaProbeResult>();

  constructor(private readonly runner: FfmpegRunner) {}

  clearCache(): void {
    this.cache.clear();
  }

  async probe(filePath: string): Promise<MediaProbeResult> {
    if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "filePath must be a non-empty string without NUL bytes",
      );
    }

    const resolvedPath = path.resolve(filePath);

    let statBefore: Awaited<ReturnType<typeof stat>>;
    try {
      statBefore = await stat(resolvedPath);
    } catch (err) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Media file is not accessible: ${resolvedPath}`,
        { path: resolvedPath },
        { cause: err },
      );
    }

    if (!statBefore.isFile()) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Media path is not a regular file: ${resolvedPath}`,
        {
          path: resolvedPath,
        },
      );
    }

    const cacheKey = `${resolvedPath}:${statBefore.size}:${statBefore.mtimeMs}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const fingerprintSha256_64k = await computePartialSha256(resolvedPath);

    const ffprobeResult = await this.runner.runFfprobe([
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      resolvedPath,
    ]);

    let statAfter: Awaited<ReturnType<typeof stat>>;
    try {
      statAfter = await stat(resolvedPath);
    } catch (err) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Media file disappeared during probe: ${resolvedPath}`,
        { path: resolvedPath },
        { cause: err },
      );
    }

    if (statAfter.size !== statBefore.size || statAfter.mtimeMs !== statBefore.mtimeMs) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Media file changed during probe; refusing stale metadata: ${resolvedPath}`,
        {
          path: resolvedPath,
          before: { size: statBefore.size, mtimeMs: statBefore.mtimeMs },
          after: { size: statAfter.size, mtimeMs: statAfter.mtimeMs },
        },
      );
    }

    let parsed: FfprobeJson;
    try {
      parsed = JSON.parse(ffprobeResult.stdoutText) as FfprobeJson;
    } catch (err) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "ffprobe returned malformed JSON output",
        { path: resolvedPath },
        { cause: err },
      );
    }

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const warnings: string[] = [];

    const primaryVideo = streams.find(
      (stream) => stream.codec_type === "video" && !isSingleFrameImageStream(stream),
    );
    const primaryAudio = streams.find((stream) => stream.codec_type === "audio");

    const hasVideo = primaryVideo !== undefined;
    const hasAudio = primaryAudio !== undefined;

    const audioSampleRate = parsePositiveInt(primaryAudio?.sample_rate);
    const audioChannels = parsePositiveInt(primaryAudio?.channels);

    let fps = 0;
    let timebase: Timebase = {
      numerator: 1,
      denominator: audioSampleRate ?? 1000,
    };

    if (primaryVideo !== undefined) {
      const parsedRate =
        parseRationalFrameRate(primaryVideo.avg_frame_rate) ??
        parseRationalFrameRate(primaryVideo.r_frame_rate);
      if (parsedRate !== null) {
        fps = parsedRate.fps;
        timebase = {
          numerator: parsedRate.numerator,
          denominator: parsedRate.denominator,
        };
      } else {
        warnings.push("Primary video stream has invalid or zero frame rate; defaulted fps to 0");
      }
    }

    let durationSec = parseNonNegativeFinite(parsed.format?.duration);
    if (durationSec === undefined) {
      const streamDurations = streams
        .map((s) => parseNonNegativeFinite(s.duration))
        .filter((d): d is number => d !== undefined);
      if (streamDurations.length > 0) {
        durationSec = Math.max(...streamDurations);
      } else {
        durationSec = 0;
        warnings.push("Media duration was missing from ffprobe output; defaulted to 0");
      }
    }

    const rawFormatName = parsed.format?.format_name?.trim();
    const formatName = rawFormatName && rawFormatName.length > 0 ? rawFormatName : "unknown";

    const width = hasVideo ? parsePositiveInt(primaryVideo?.width) : undefined;
    const height = hasVideo ? parsePositiveInt(primaryVideo?.height) : undefined;
    const videoCodec =
      hasVideo && primaryVideo?.codec_name && primaryVideo.codec_name.trim().length > 0
        ? primaryVideo.codec_name.trim()
        : undefined;
    const audioCodec =
      hasAudio && primaryAudio?.codec_name && primaryAudio.codec_name.trim().length > 0
        ? primaryAudio.codec_name.trim()
        : undefined;

    const result = MediaProbeResultSchema.parse({
      provenance: {
        schemaVersion: 1,
        path: resolvedPath,
        fingerprintSha256_64k,
        sizeBytes: statBefore.size,
        mtimeMs: statBefore.mtimeMs,
        durationSec,
        fps,
        timebase,
      },
      formatName,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(videoCodec !== undefined ? { videoCodec } : {}),
      ...(audioCodec !== undefined ? { audioCodec } : {}),
      ...(audioSampleRate !== undefined ? { audioSampleRate } : {}),
      ...(audioChannels !== undefined ? { audioChannels } : {}),
      hasVideo,
      hasAudio,
      warnings,
    });

    this.cache.set(cacheKey, result);
    return result;
  }
}
