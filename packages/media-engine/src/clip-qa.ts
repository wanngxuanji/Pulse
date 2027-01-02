import fs from "node:fs/promises";
import path from "node:path";
import { CaptureClipQaSummarySchema, PulseError, type CaptureClipQaSummary } from "@pulse/protocol";
import { analyzeLoudness } from "./analysis.js";
import type { FfmpegRunner } from "./ffmpeg-runner.js";
import type { MediaProber } from "./probe.js";

/**
 * Thresholds and cache limits for single-pass visual clip QA.
 */
export const VISUAL_QA_THRESHOLDS = {
  /** Adjacent frame diff YAVG threshold below which a frame pair is considered near-identical. */
  FREEZE_DIFF_THRESHOLD: 0.35,
  /** Minimum fraction of near-identical frame pairs required to flag a clip as frozen/slideshow. */
  FREEZE_RATIO_THRESHOLD: 0.9,
  /** Minimum number of adjacent frame diffs required before judging freeze status. */
  MIN_FREEZE_DIFF_FRAMES: 2,
  /** Maximum mean luma (0..255) for a dark composition. */
  DARK_COMP_MAX_LUMA: 90,
  /** Minimum peak saturation (0..255) to qualify a dark comp as intentional motion graphics with chroma. */
  DARK_COMP_MIN_SATURATION: 25,
  /** Shadow floor applied to estimated R/G/B channel averages before computing cast imbalance ratio. */
  COLOR_CAST_SHADOW_FLOOR: 64,
  /** Minimum max/min floored RGB channel ratio required to flag severe color cast. */
  COLOR_CAST_RATIO_THRESHOLD: 1.45,
  /** Minimum absolute U or V chroma offset from neutral 128 required to flag severe color cast. */
  COLOR_CAST_CHROMA_SHIFT_THRESHOLD: 22,
  /** Mean luma below which a non-chroma dark clip is flagged as underexposed/dark. */
  UNDEREXPOSED_LUMA_THRESHOLD: 25,
  /** Mean luma above which a clip is flagged as washed out / overexposed. */
  OVEREXPOSED_LUMA_THRESHOLD: 240,
  /** Maximum number of stat-keyed entries retained in each in-memory LRU QA cache. */
  CLIP_QA_CACHE_MAX_ENTRIES: 64,
} as const;

/**
 * Single-pass FFmpeg filtergraph normalizing to 8-bit `yuv420p` and splitting into:
 * - `[s_sig]`: `blackdetect` + full `signalstats` (`YAVG`, `UAVG`, `VAVG`, `SATMAX`, ...)
 * - `[s_diff]`: `tblend=all_mode=difference` + `signalstats` (`YAVG` only)
 *
 * Both branches emit to FFmpeg stderr via `metadata=mode=print` without temp files
 * or pipe quirks across Windows, macOS, and Linux.
 */
export const VISUAL_QA_FILTERGRAPH =
  "[0:v:0]format=yuv420p,split=2[s_sig][s_diff];" +
  "[s_sig]blackdetect=d=0.1:pix_th=0.10,signalstats,metadata=mode=print[o_sig];" +
  "[s_diff]tblend=all_mode=difference,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG[o_diff]";

const VISUAL_QA_MAX_STDERR_BYTES = 32 * 1024 * 1024;

export interface VisualQaMetrics {
  hasBlackFrames: boolean;
  blackFrameCount: number;
  isFrozen: boolean;
  frozenFrameRatio: number | null;
  meanFrameDiff: number | null;
  meanLuma: number | null;
  maxSaturation: number | null;
  isDarkCompWithChroma: boolean;
  hasColorCast: boolean;
  qaWarnings: string[];
}

export interface ClipQaOptions {
  bypassCache?: boolean;
}

interface InstanceBucket {
  id: string;
  order: number;
  parsedIndex: number | null;
  yavgs: number[];
  uavgs: number[];
  vavgs: number[];
  satmaxes: number[];
  hasNonYavgKey: boolean;
}

const visualQaCache = new Map<string, VisualQaMetrics>();
const clipQaCache = new Map<string, CaptureClipQaSummary>();

function cloneVisualQaMetrics(metrics: VisualQaMetrics): VisualQaMetrics {
  return {
    ...metrics,
    qaWarnings: [...metrics.qaWarnings],
  };
}

function cloneClipQaSummary(summary: CaptureClipQaSummary): CaptureClipQaSummary {
  return {
    ...summary,
    ...(summary.qaWarnings !== undefined ? { qaWarnings: [...summary.qaWarnings] } : {}),
  };
}

function lruGet<T>(cache: Map<string, T>, key: string): T | undefined {
  const existing = cache.get(key);
  if (existing === undefined) {
    return undefined;
  }
  // Refresh recency in Map insertion order
  cache.delete(key);
  cache.set(key, existing);
  return existing;
}

function lruSet<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= VISUAL_QA_THRESHOLDS.CLIP_QA_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

/**
 * Clears the in-memory stat-keyed visual QA and combined clip QA LRU caches.
 */
export function clearClipQaCache(): void {
  visualQaCache.clear();
  clipQaCache.clear();
}

async function computeStatCacheKey(filePath: string): Promise<string | null> {
  const resolved = path.resolve(filePath);
  try {
    const stat = await fs.stat(resolved);
    return `${resolved}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function mean(values: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i]!;
  }
  return sum / values.length;
}

function maxValue(values: readonly number[]): number {
  let hi = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    if (values[i]! > hi) {
      hi = values[i]!;
    }
  }
  return hi;
}

function selectMainAndDiffBuckets(buckets: InstanceBucket[]): {
  main: InstanceBucket | null;
  diff: InstanceBucket | null;
} {
  if (buckets.length === 0) {
    return { main: null, diff: null };
  }
  if (buckets.length === 1) {
    const only = buckets[0]!;
    if (/diff/i.test(only.id) && !only.hasNonYavgKey) {
      return { main: null, diff: only };
    }
    return { main: only, diff: null };
  }

  let main: InstanceBucket | null =
    buckets.find((b) => b.hasNonYavgKey) ?? buckets.find((b) => /(?:sig|main)/i.test(b.id)) ?? null;

  let diff: InstanceBucket | null =
    buckets.find((b) => b !== main && /diff/i.test(b.id)) ??
    buckets.find((b) => b !== main && !b.hasNonYavgKey) ??
    null;

  if (main === null || diff === null) {
    const sorted = [...buckets].sort((a, b) => {
      if (a.parsedIndex !== null && b.parsedIndex !== null) {
        return a.parsedIndex - b.parsedIndex;
      }
      return a.order - b.order;
    });
    if (main === null) {
      main = sorted.find((b) => b !== diff) ?? null;
    }
    if (diff === null) {
      diff = sorted.find((b) => b !== main) ?? null;
    }
  }

  return { main, diff };
}

/**
 * Pure parser extracting blackdetect events, main-frame `signalstats` luma/chroma/saturation,
 * and `tblend=all_mode=difference` freeze/slideshow metrics from single-pass FFmpeg stderr output.
 */
export function parseVisualQaStderr(stderrText: string): VisualQaMetrics {
  const blackMatches = stderrText.match(/black_start:/g);
  const blackFrameCount = blackMatches ? blackMatches.length : 0;
  const hasBlackFrames = blackFrameCount > 0;

  const bucketMap = new Map<string, InstanceBucket>();
  let nextOrder = 0;

  const lines = stderrText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const bracketMatch = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
    if (bracketMatch === null) {
      continue;
    }
    const rawTag = bracketMatch[1]!;
    const body = bracketMatch[2]!;
    const statMatch = /^lavfi\.signalstats\.([A-Z0-9_]+)=(.+)$/.exec(body);
    if (statMatch === null) {
      continue;
    }

    const key = statMatch[1]!;
    const numericVal = Number(statMatch[2]!.trim());
    if (!Number.isFinite(numericVal)) {
      continue;
    }

    const instanceId = rawTag.split(" @ ")[0]!.trim();
    let bucket = bucketMap.get(instanceId);
    if (bucket === undefined) {
      const parsedIdxMatch = /^Parsed_metadata_(\d+)$/.exec(instanceId);
      bucket = {
        id: instanceId,
        order: nextOrder,
        parsedIndex: parsedIdxMatch !== null ? Number(parsedIdxMatch[1]) : null,
        yavgs: [],
        uavgs: [],
        vavgs: [],
        satmaxes: [],
        hasNonYavgKey: false,
      };
      nextOrder += 1;
      bucketMap.set(instanceId, bucket);
    }

    if (key === "YAVG") {
      bucket.yavgs.push(numericVal);
    } else {
      bucket.hasNonYavgKey = true;
      if (key === "UAVG") {
        bucket.uavgs.push(numericVal);
      } else if (key === "VAVG") {
        bucket.vavgs.push(numericVal);
      } else if (key === "SATMAX") {
        bucket.satmaxes.push(numericVal);
      }
    }
  }

  const { main, diff } = selectMainAndDiffBuckets(Array.from(bucketMap.values()));

  const meanLuma =
    main !== null && main.yavgs.length > 0 ? clamp(round4(mean(main.yavgs)), 0, 255) : null;
  const maxSaturation =
    main !== null && main.satmaxes.length > 0
      ? clamp(round4(maxValue(main.satmaxes)), 0, 255)
      : null;

  const isDarkCompWithChroma =
    meanLuma !== null &&
    maxSaturation !== null &&
    meanLuma < VISUAL_QA_THRESHOLDS.DARK_COMP_MAX_LUMA &&
    maxSaturation >= VISUAL_QA_THRESHOLDS.DARK_COMP_MIN_SATURATION;

  let hasColorCast = false;
  if (meanLuma !== null && main !== null && main.uavgs.length > 0 && main.vavgs.length > 0) {
    const meanU = mean(main.uavgs);
    const meanV = mean(main.vavgs);
    const dU = meanU - 128;
    const dV = meanV - 128;

    // Approximate 8-bit BT.709 YUV -> RGB channel means, floored at 64 so dark frames
    // cannot produce false-positive channel-imbalance ratios.
    const r = clamp(meanLuma + 1.5748 * dV, 0, 255);
    const g = clamp(meanLuma - 0.1873 * dU - 0.4681 * dV, 0, 255);
    const b = clamp(meanLuma + 1.8556 * dU, 0, 255);

    const floor = VISUAL_QA_THRESHOLDS.COLOR_CAST_SHADOW_FLOOR;
    const rFloored = Math.max(r, floor);
    const gFloored = Math.max(g, floor);
    const bFloored = Math.max(b, floor);

    const maxChan = Math.max(rFloored, gFloored, bFloored);
    const minChan = Math.min(rFloored, gFloored, bFloored);
    const castRatio = maxChan / minChan;
    const hasSignificantChromaShift =
      Math.abs(dU) > VISUAL_QA_THRESHOLDS.COLOR_CAST_CHROMA_SHIFT_THRESHOLD ||
      Math.abs(dV) > VISUAL_QA_THRESHOLDS.COLOR_CAST_CHROMA_SHIFT_THRESHOLD;

    hasColorCast =
      castRatio >= VISUAL_QA_THRESHOLDS.COLOR_CAST_RATIO_THRESHOLD && hasSignificantChromaShift;
  }

  const diffYavgs = diff !== null ? diff.yavgs : [];
  const meanFrameDiff = diffYavgs.length > 0 ? Math.max(0, round4(mean(diffYavgs))) : null;

  let frozenFrameRatio: number | null = null;
  let isFrozen = false;
  if (diffYavgs.length >= VISUAL_QA_THRESHOLDS.MIN_FREEZE_DIFF_FRAMES) {
    let frozenCount = 0;
    for (let i = 0; i < diffYavgs.length; i += 1) {
      if (diffYavgs[i]! < VISUAL_QA_THRESHOLDS.FREEZE_DIFF_THRESHOLD) {
        frozenCount += 1;
      }
    }
    const rawRatio = frozenCount / diffYavgs.length;
    frozenFrameRatio = clamp(round4(rawRatio), 0, 1);
    isFrozen = rawRatio >= VISUAL_QA_THRESHOLDS.FREEZE_RATIO_THRESHOLD;
  }

  const qaWarnings: string[] = [];
  if (isFrozen && frozenFrameRatio !== null && meanFrameDiff !== null) {
    qaWarnings.push(
      `Clip appears frozen or slideshow-like (${Math.round(frozenFrameRatio * 100)}% of frame diffs < ${VISUAL_QA_THRESHOLDS.FREEZE_DIFF_THRESHOLD}, mean diff ${meanFrameDiff.toFixed(2)})`,
    );
  }
  if (hasBlackFrames) {
    qaWarnings.push(
      `Detected ${blackFrameCount} black segment${blackFrameCount === 1 ? "" : "s"} in rendered clip`,
    );
  }
  if (hasColorCast && meanLuma !== null) {
    qaWarnings.push(
      `Detected severe color cast in rendered clip (mean luma ${meanLuma.toFixed(1)}/255)`,
    );
  }
  if (
    meanLuma !== null &&
    meanLuma < VISUAL_QA_THRESHOLDS.UNDEREXPOSED_LUMA_THRESHOLD &&
    !isDarkCompWithChroma
  ) {
    qaWarnings.push(
      `Clip appears severely dark or underexposed (mean luma ${meanLuma.toFixed(1)}/255)`,
    );
  } else if (meanLuma !== null && meanLuma > VISUAL_QA_THRESHOLDS.OVEREXPOSED_LUMA_THRESHOLD) {
    qaWarnings.push(
      `Clip appears washed out or overexposed (mean luma ${meanLuma.toFixed(1)}/255)`,
    );
  }

  return {
    hasBlackFrames,
    blackFrameCount,
    isFrozen,
    frozenFrameRatio,
    meanFrameDiff,
    meanLuma,
    maxSaturation,
    isDarkCompWithChroma,
    hasColorCast,
    qaWarnings,
  };
}

async function analyzeVideoVisualQaWithKey(
  runner: FfmpegRunner,
  filePath: string,
  cacheKey: string | null,
): Promise<VisualQaMetrics> {
  if (cacheKey !== null) {
    const cached = lruGet(visualQaCache, cacheKey);
    if (cached !== undefined) {
      return cloneVisualQaMetrics(cached);
    }
  }

  const result = await runner.runFfmpeg(
    [
      "-hide_banner",
      "-i",
      filePath,
      "-filter_complex",
      VISUAL_QA_FILTERGRAPH,
      "-map",
      "[o_sig]",
      "-map",
      "[o_diff]",
      "-an",
      "-f",
      "null",
      "-",
    ],
    { maxStderrBytes: VISUAL_QA_MAX_STDERR_BYTES },
  );

  const metrics = parseVisualQaStderr(result.stderrText);
  if (cacheKey !== null) {
    lruSet(visualQaCache, cacheKey, cloneVisualQaMetrics(metrics));
  }
  return metrics;
}

/**
 * Runs the single-pass FFmpeg visual QA filtergraph (`blackdetect` + `signalstats` +
 * `tblend=all_mode=difference`), caching results in a bounded stat-keyed LRU cache.
 */
export async function analyzeVideoVisualQa(
  runner: FfmpegRunner,
  filePath: string,
  opts: ClipQaOptions = {},
): Promise<VisualQaMetrics> {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "filePath must be a non-empty string");
  }

  const cacheKey = opts.bypassCache ? null : await computeStatCacheKey(filePath);
  return analyzeVideoVisualQaWithKey(runner, filePath, cacheKey);
}

/**
 * Unified clip QA helper combining cached single-pass visual QA (`blackdetect`,
 * `signalstats`, `tblend` freeze detection) with audio loudness analysis.
 * Keeps loudness fields `null` on silent/video-only clips while rethrowing
 * `ERR_DEPENDENCY_MISSING` cleanly and skipping `clipQaCache` writes on transient
 * `ERR_TIMEOUT` loudness failures.
 */
export async function analyzeClipQa(
  runner: FfmpegRunner,
  prober: MediaProber,
  filePath: string,
  opts: ClipQaOptions = {},
): Promise<CaptureClipQaSummary> {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "filePath must be a non-empty string");
  }

  const cacheKey = opts.bypassCache ? null : await computeStatCacheKey(filePath);
  if (cacheKey !== null) {
    const cached = lruGet(clipQaCache, cacheKey);
    if (cached !== undefined) {
      return cloneClipQaSummary(cached);
    }
  }

  const visual = await analyzeVideoVisualQaWithKey(runner, filePath, cacheKey);

  let isClipping: boolean | null = null;
  let integratedLufs: number | null = null;
  let truePeakDbtp: number | null = null;
  let loudnessTimedOut = false;
  const qaWarnings = [...visual.qaWarnings];

  try {
    const loudness = await analyzeLoudness(runner, prober, filePath);
    isClipping = loudness.isClipping;
    integratedLufs = loudness.integratedLufs;
    truePeakDbtp = loudness.truePeakDbtp;
    if (loudness.isClipping) {
      qaWarnings.push(
        `Audio true peak (${loudness.truePeakDbtp.toFixed(2)} dBTP) exceeds -1.0 dBTP clipping ceiling`,
      );
    }
  } catch (err) {
    if (err instanceof PulseError && err.code === "ERR_DEPENDENCY_MISSING") {
      throw err;
    }
    if (err instanceof PulseError && err.code === "ERR_TIMEOUT") {
      loudnessTimedOut = true;
    }
    // Silent, video-only, or timed-out loudness pass: leave audio loudness fields null
  }

  const summary = CaptureClipQaSummarySchema.parse({
    hasBlackFrames: visual.hasBlackFrames,
    blackFrameCount: visual.blackFrameCount,
    isClipping,
    integratedLufs,
    truePeakDbtp,
    isFrozen: visual.isFrozen,
    frozenFrameRatio: visual.frozenFrameRatio,
    meanFrameDiff: visual.meanFrameDiff,
    meanLuma: visual.meanLuma,
    maxSaturation: visual.maxSaturation,
    isDarkCompWithChroma: visual.isDarkCompWithChroma,
    hasColorCast: visual.hasColorCast,
    qaWarnings,
  });

  if (cacheKey !== null && !loudnessTimedOut) {
    lruSet(clipQaCache, cacheKey, cloneClipQaSummary(summary));
  }

  return summary;
}
