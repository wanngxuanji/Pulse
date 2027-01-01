import type { SilenceAnalysis, TranscriptResult } from "@pulse/protocol";

export const PREMIERE_TICKS_PER_SECOND = 254_016_000_000n;

const TICKS_PER_SECOND_NUM = Number(PREMIERE_TICKS_PER_SECOND);
const TICKS_STRING_RE = /^\d+$/;
const FLOAT_EPS = 1e-9;
const KEYFRAME_DEDUP_EPS_SEC = 1e-4;
const TRANSCRIPT_NO_SPEECH_PROB_LIMIT = 0.85;

export interface SpeechRegion {
  startSec: number;
  endSec: number;
}

export interface DuckingTrapezoid {
  t0: number;
  t1: number;
  t2: number;
  t3: number;
  speechStartSec: number;
  speechEndSec: number;
}

export interface PlannedDuckKeyframe {
  sequenceSec: number;
  sequenceTicks: string;
  sourceSec: number;
  sourceTicks: string;
  timeOffsetSec: number;
  volumeDb: number;
  linearLevel: number;
  interpolation: "linear" | "bezier" | "hold";
}

export interface DuckingClipBounds {
  startTicks: string | bigint;
  endTicks: string | bigint;
  inPointTicks: string | bigint;
  outPointTicks?: string | bigint;
  speedRatio?: number;
}

export interface PlanMusicDuckingOptions {
  clip: DuckingClipBounds;
  silenceAnalysis?: SilenceAnalysis;
  transcript?: TranscriptResult;
  speechRegions?: SpeechRegion[];
  speechOffsetSec?: number;
  normalDb?: number;
  duckDb?: number;
  attackSec?: number;
  holdBeforeSec?: number;
  holdAfterSec?: number;
  releaseSec?: number;
  mergeGapSec?: number;
  minSpeechDurationSec?: number;
  interpolation?: "linear" | "bezier" | "hold";
}

export interface DuckingPlanResult {
  clipStartTicks: string;
  clipEndTicks: string;
  normalDb: number;
  duckDb: number;
  mergedSpeechRegions: SpeechRegion[];
  trapezoids: DuckingTrapezoid[];
  keyframes: PlannedDuckKeyframe[];
  warnings: string[];
}

export function dbToPremiereLinearLevel(db: number): number {
  if (!Number.isFinite(db) || db <= -96) {
    return 0;
  }
  return Math.max(0, Math.min(1, Math.pow(10, (db - 15) / 20)));
}

export function secondsToPremiereTicks(sec: number): bigint {
  if (!Number.isFinite(sec)) {
    throw new RangeError(`Expected finite seconds, received ${String(sec)}`);
  }
  if (sec <= 0) {
    return 0n;
  }
  const wholeSec = Math.floor(sec);
  const fracSec = sec - wholeSec;
  return (
    BigInt(wholeSec) * PREMIERE_TICKS_PER_SECOND +
    BigInt(Math.round(fracSec * TICKS_PER_SECOND_NUM))
  );
}

export function premiereTicksToSeconds(ticks: bigint): number {
  const wholeSec = ticks / PREMIERE_TICKS_PER_SECOND;
  const remTicks = ticks % PREMIERE_TICKS_PER_SECOND;
  return Number(wholeSec) + Number(remTicks) / TICKS_PER_SECOND_NUM;
}

export function sequenceTicksToSourceTicks(
  seqTicks: bigint,
  clip: {
    startTicks: bigint;
    endTicks: bigint;
    inPointTicks: bigint;
    outPointTicks?: bigint;
    speedRatio?: number;
  },
): bigint {
  if (clip.endTicks < clip.startTicks) {
    throw new RangeError("clip.endTicks must be greater than or equal to clip.startTicks");
  }
  let clamped = seqTicks;
  if (clamped < clip.startTicks) {
    clamped = clip.startTicks;
  } else if (clamped > clip.endTicks) {
    clamped = clip.endTicks;
  }

  const delta = clamped - clip.startTicks;
  let sourceTicks: bigint;
  if (clip.speedRatio === undefined || clip.speedRatio === 1) {
    sourceTicks = clip.inPointTicks + delta;
  } else {
    if (!Number.isFinite(clip.speedRatio) || clip.speedRatio <= 0) {
      throw new RangeError(
        `clip.speedRatio must be a finite positive number, received ${String(clip.speedRatio)}`,
      );
    }
    sourceTicks = clip.inPointTicks + BigInt(Math.round(Number(delta) * clip.speedRatio));
  }

  if (clip.outPointTicks !== undefined && sourceTicks > clip.outPointTicks) {
    sourceTicks = clip.outPointTicks;
  }
  return sourceTicks;
}

function parseBigIntTicks(value: string | bigint, label: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new RangeError(`${label} must be a non-negative integer tick count`);
    }
    return value;
  }
  if (!TICKS_STRING_RE.test(value)) {
    throw new RangeError(`${label} must be a non-negative integer tick string`);
  }
  return BigInt(value);
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
}

export function extractSpeechRegions(
  options: Pick<
    PlanMusicDuckingOptions,
    "speechRegions" | "transcript" | "silenceAnalysis" | "speechOffsetSec"
  >,
): SpeechRegion[] {
  const offset = options.speechOffsetSec ?? 0;
  if (!Number.isFinite(offset)) {
    throw new RangeError("speechOffsetSec must be finite");
  }

  let raw: SpeechRegion[];
  if (options.speechRegions !== undefined) {
    raw = options.speechRegions;
  } else if (options.transcript !== undefined) {
    raw = options.transcript.segments
      .filter(
        (seg) =>
          seg.endSec > seg.startSec &&
          (seg.noSpeechProb === undefined || seg.noSpeechProb < TRANSCRIPT_NO_SPEECH_PROB_LIMIT),
      )
      .map((seg) => ({ startSec: seg.startSec, endSec: seg.endSec }));
  } else if (options.silenceAnalysis !== undefined) {
    raw = options.silenceAnalysis.keepSegments
      .filter((seg) => seg.endSec > seg.startSec)
      .map((seg) => ({ startSec: seg.startSec, endSec: seg.endSec }));
  } else {
    raw = [];
  }

  const shifted: SpeechRegion[] = [];
  for (const region of raw) {
    if (!Number.isFinite(region.startSec) || !Number.isFinite(region.endSec)) {
      continue;
    }
    const startSec = Math.max(0, region.startSec + offset);
    const endSec = region.endSec + offset;
    if (endSec > startSec) {
      shifted.push({ startSec, endSec });
    }
  }
  return shifted;
}

export function mergeSpeechRegions(
  regions: SpeechRegion[],
  mergeGapSec = 0.5,
  minSpeechDurationSec = 0.15,
): SpeechRegion[] {
  assertNonNegativeFinite(mergeGapSec, "mergeGapSec");
  assertNonNegativeFinite(minSpeechDurationSec, "minSpeechDurationSec");

  const valid = regions
    .filter(
      (r) =>
        Number.isFinite(r.startSec) &&
        Number.isFinite(r.endSec) &&
        r.endSec > r.startSec &&
        r.endSec - r.startSec + FLOAT_EPS >= minSpeechDurationSec,
    )
    .map((r) => ({ startSec: Math.max(0, r.startSec), endSec: r.endSec }))
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);

  const merged: SpeechRegion[] = [];
  for (const next of valid) {
    const prev = merged[merged.length - 1];
    if (prev && next.startSec - prev.endSec <= mergeGapSec + FLOAT_EPS) {
      prev.endSec = Math.max(prev.endSec, next.endSec);
    } else {
      merged.push({ startSec: next.startSec, endSec: next.endSec });
    }
  }
  return merged;
}

function evaluateTrapezoidDb(
  trap: DuckingTrapezoid,
  t: number,
  normalDb: number,
  duckDb: number,
): number {
  if (t <= trap.t0) {
    return normalDb;
  }
  if (t < trap.t1) {
    const ratio = (t - trap.t0) / (trap.t1 - trap.t0);
    return normalDb + ratio * (duckDb - normalDb);
  }
  if (t <= trap.t2) {
    return duckDb;
  }
  if (t < trap.t3) {
    const ratio = (t - trap.t2) / (trap.t3 - trap.t2);
    return duckDb + ratio * (normalDb - duckDb);
  }
  return normalDb;
}

export function planMusicDucking(options: PlanMusicDuckingOptions): DuckingPlanResult {
  const startTicks = parseBigIntTicks(options.clip.startTicks, "clip.startTicks");
  const endTicks = parseBigIntTicks(options.clip.endTicks, "clip.endTicks");
  const inPointTicks = parseBigIntTicks(options.clip.inPointTicks, "clip.inPointTicks");
  const outPointTicks =
    options.clip.outPointTicks !== undefined
      ? parseBigIntTicks(options.clip.outPointTicks, "clip.outPointTicks")
      : undefined;

  if (endTicks <= startTicks) {
    throw new RangeError("clip.endTicks must be strictly greater than clip.startTicks");
  }
  if (
    options.clip.speedRatio !== undefined &&
    (!Number.isFinite(options.clip.speedRatio) || options.clip.speedRatio <= 0)
  ) {
    throw new RangeError("clip.speedRatio must be a finite positive number");
  }

  const normalDb = options.normalDb ?? 0;
  const duckDb = options.duckDb ?? -14;
  const attackSec = options.attackSec ?? 0.25;
  const holdBeforeSec = options.holdBeforeSec ?? 0.1;
  const holdAfterSec = options.holdAfterSec ?? 0.25;
  const releaseSec = options.releaseSec ?? 0.4;
  const mergeGapSec = options.mergeGapSec ?? 0.5;
  const minSpeechDurationSec = options.minSpeechDurationSec ?? 0.15;
  const interpolation = options.interpolation ?? "bezier";

  if (!Number.isFinite(normalDb) || !Number.isFinite(duckDb)) {
    throw new RangeError("normalDb and duckDb must be finite numbers");
  }
  if (duckDb > normalDb) {
    throw new RangeError("duckDb must be less than or equal to normalDb");
  }
  assertNonNegativeFinite(attackSec, "attackSec");
  assertNonNegativeFinite(holdBeforeSec, "holdBeforeSec");
  assertNonNegativeFinite(holdAfterSec, "holdAfterSec");
  assertNonNegativeFinite(releaseSec, "releaseSec");
  assertNonNegativeFinite(mergeGapSec, "mergeGapSec");
  assertNonNegativeFinite(minSpeechDurationSec, "minSpeechDurationSec");

  const parsedClip = {
    startTicks,
    endTicks,
    inPointTicks,
    ...(outPointTicks !== undefined ? { outPointTicks } : {}),
    ...(options.clip.speedRatio !== undefined ? { speedRatio: options.clip.speedRatio } : {}),
  };

  const clipStartSec = premiereTicksToSeconds(startTicks);
  const clipEndSec = premiereTicksToSeconds(endTicks);
  const warnings: string[] = [];

  const extracted = extractSpeechRegions(options);
  const mergedSpeechRegions = mergeSpeechRegions(extracted, mergeGapSec, minSpeechDurationSec);

  if (mergedSpeechRegions.length === 0) {
    warnings.push("No speech regions detected; no ducking keyframes generated.");
    return {
      clipStartTicks: startTicks.toString(),
      clipEndTicks: endTicks.toString(),
      normalDb,
      duckDb,
      mergedSpeechRegions,
      trapezoids: [],
      keyframes: [],
      warnings,
    };
  }

  const rawTrapezoids: DuckingTrapezoid[] = mergedSpeechRegions.map((region) => ({
    t0: region.startSec - holdBeforeSec - attackSec,
    t1: region.startSec - holdBeforeSec,
    t2: region.endSec + holdAfterSec,
    t3: region.endSec + holdAfterSec + releaseSec,
    speechStartSec: region.startSec,
    speechEndSec: region.endSec,
  }));

  // Merge overlapping/touching trapezoids so timestamps are strictly non-decreasing (no zig-zags)
  const mergedTrapezoids: DuckingTrapezoid[] = [];
  for (const trap of rawTrapezoids) {
    const prev = mergedTrapezoids[mergedTrapezoids.length - 1];
    if (prev && trap.t0 <= prev.t3 + FLOAT_EPS) {
      prev.t2 = Math.max(prev.t2, trap.t2);
      prev.t3 = Math.max(prev.t3, trap.t3);
      prev.speechEndSec = Math.max(prev.speechEndSec, trap.speechEndSec);
    } else {
      mergedTrapezoids.push({ ...trap });
    }
  }

  const overlappingTrapezoids = mergedTrapezoids.filter(
    (trap) => trap.t3 > clipStartSec + FLOAT_EPS && trap.t0 < clipEndSec - FLOAT_EPS,
  );

  if (overlappingTrapezoids.length === 0) {
    warnings.push(
      "No speech regions overlap the music clip time range; no ducking keyframes generated.",
    );
    return {
      clipStartTicks: startTicks.toString(),
      clipEndTicks: endTicks.toString(),
      normalDb,
      duckDb,
      mergedSpeechRegions,
      trapezoids: [],
      keyframes: [],
      warnings,
    };
  }

  const rawPoints: Array<{ timeSec: number; volumeDb: number }> = [];
  for (const trap of overlappingTrapezoids) {
    const a = Math.max(trap.t0, clipStartSec);
    const b = Math.min(trap.t3, clipEndSec);

    rawPoints.push({
      timeSec: a,
      volumeDb: evaluateTrapezoidDb(trap, a, normalDb, duckDb),
    });

    if (trap.t1 >= clipStartSec && trap.t1 <= clipEndSec) {
      rawPoints.push({ timeSec: trap.t1, volumeDb: duckDb });
    }
    if (trap.t2 >= clipStartSec && trap.t2 <= clipEndSec) {
      rawPoints.push({ timeSec: trap.t2, volumeDb: duckDb });
    }

    rawPoints.push({
      timeSec: b,
      volumeDb: b >= trap.t3 ? normalDb : evaluateTrapezoidDb(trap, b, normalDb, duckDb),
    });
  }

  rawPoints.sort((x, y) => x.timeSec - y.timeSec || x.volumeDb - y.volumeDb);

  const dedupedPoints: Array<{ timeSec: number; volumeDb: number }> = [];
  for (const pt of rawPoints) {
    const prev = dedupedPoints[dedupedPoints.length - 1];
    if (prev && Math.abs(pt.timeSec - prev.timeSec) <= KEYFRAME_DEDUP_EPS_SEC) {
      if (pt.volumeDb < prev.volumeDb) {
        prev.volumeDb = pt.volumeDb;
      }
    } else {
      dedupedPoints.push({ timeSec: pt.timeSec, volumeDb: pt.volumeDb });
    }
  }

  const keyframes: PlannedDuckKeyframe[] = dedupedPoints.map((pt) => {
    let seqTicks: bigint;
    if (Math.abs(pt.timeSec - clipStartSec) <= FLOAT_EPS) {
      seqTicks = startTicks;
    } else if (Math.abs(pt.timeSec - clipEndSec) <= FLOAT_EPS) {
      seqTicks = endTicks;
    } else {
      seqTicks = secondsToPremiereTicks(pt.timeSec);
      if (seqTicks < startTicks) {
        seqTicks = startTicks;
      } else if (seqTicks > endTicks) {
        seqTicks = endTicks;
      }
    }

    const seqSec = premiereTicksToSeconds(seqTicks);
    const srcTicks = sequenceTicksToSourceTicks(seqTicks, parsedClip);
    const srcSec = premiereTicksToSeconds(srcTicks);
    const timeOffsetSec = premiereTicksToSeconds(seqTicks - startTicks);

    return {
      sequenceSec: seqSec,
      sequenceTicks: seqTicks.toString(),
      sourceSec: srcSec,
      sourceTicks: srcTicks.toString(),
      timeOffsetSec,
      volumeDb: pt.volumeDb,
      linearLevel: dbToPremiereLinearLevel(pt.volumeDb),
      interpolation,
    };
  });

  return {
    clipStartTicks: startTicks.toString(),
    clipEndTicks: endTicks.toString(),
    normalDb,
    duckDb,
    mergedSpeechRegions,
    trapezoids: overlappingTrapezoids,
    keyframes,
    warnings,
  };
}
