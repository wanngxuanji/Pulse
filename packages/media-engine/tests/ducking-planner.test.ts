import type { MediaProvenance, SilenceAnalysis, TranscriptResult } from "@pulse/protocol";
import { describe, expect, it } from "vitest";
import {
  PREMIERE_TICKS_PER_SECOND,
  dbToPremiereLinearLevel,
  extractSpeechRegions,
  mergeSpeechRegions,
  planMusicDucking,
  premiereTicksToSeconds,
  secondsToPremiereTicks,
  sequenceTicksToSourceTicks,
} from "../src/index.js";

const SAMPLE_PROVENANCE: MediaProvenance = {
  schemaVersion: 1,
  path: "C:\\Media\\dialogue.wav",
  fingerprintSha256_64k: "a".repeat(64),
  sizeBytes: 512_000,
  mtimeMs: 1_735_300_000_000,
  durationSec: 20,
  fps: 30,
  timebase: { numerator: 30, denominator: 1 },
};

describe("ducking-planner (Premiere speech-aware music ducking)", () => {
  describe("Premiere ticks and Volume > Level math (Review Focus #2)", () => {
    it("exports exact PREMIERE_TICKS_PER_SECOND = 254_016_000_000n", () => {
      expect(PREMIERE_TICKS_PER_SECOND).toBe(254_016_000_000n);
    });

    it("converts dB to Premiere Volume > Level via exact 10^((dB - 15) / 20) with clamping", () => {
      expect(dbToPremiereLinearLevel(0)).toBeCloseTo(Math.pow(10, -15 / 20), 12);
      expect(dbToPremiereLinearLevel(0)).toBeCloseTo(0.1778279410038923, 12);
      expect(dbToPremiereLinearLevel(15)).toBe(1);
      expect(dbToPremiereLinearLevel(24)).toBe(1);
      expect(dbToPremiereLinearLevel(-6)).toBeCloseTo(Math.pow(10, -21 / 20), 12);
      expect(dbToPremiereLinearLevel(-14)).toBeCloseTo(Math.pow(10, -29 / 20), 12);
      expect(dbToPremiereLinearLevel(-96)).toBe(0);
      expect(dbToPremiereLinearLevel(-120)).toBe(0);
      expect(dbToPremiereLinearLevel(Number.NaN)).toBe(0);
      expect(dbToPremiereLinearLevel(Number.NEGATIVE_INFINITY)).toBe(0);
      expect(dbToPremiereLinearLevel(Number.POSITIVE_INFINITY)).toBe(0);
    });

    it("converts seconds <-> Premiere BigInt ticks accurately and clamps negative seconds to 0n", () => {
      expect(secondsToPremiereTicks(0)).toBe(0n);
      expect(secondsToPremiereTicks(-2.5)).toBe(0n);
      expect(secondsToPremiereTicks(1)).toBe(254_016_000_000n);
      expect(secondsToPremiereTicks(1.5)).toBe(381_024_000_000n);
      expect(secondsToPremiereTicks(1 / 30)).toBe(8_467_200_000n);
      // Preserves exact BigInt precision even beyond 10 hours (> MAX_SAFE_INTEGER ticks)
      expect(secondsToPremiereTicks(40_000)).toBe(40_000n * 254_016_000_000n);
      expect(premiereTicksToSeconds(40_000n * 254_016_000_000n)).toBe(40_000);
      expect(premiereTicksToSeconds(381_024_000_000n)).toBe(1.5);
      expect(() => secondsToPremiereTicks(Number.NaN)).toThrow();
    });

    it("maps sequenceTicks to sourceTicks using exact BigInt arithmetic with inPointTicks, clamping, and speedRatio", () => {
      const clip = {
        startTicks: 5n * PREMIERE_TICKS_PER_SECOND,
        endTicks: 15n * PREMIERE_TICKS_PER_SECOND,
        inPointTicks: 3n * PREMIERE_TICKS_PER_SECOND + 123_456_789n,
        outPointTicks: 12n * PREMIERE_TICKS_PER_SECOND,
      };

      // Exact BigInt offset (no float drift)
      expect(sequenceTicksToSourceTicks(7n * PREMIERE_TICKS_PER_SECOND + 1n, clip)).toBe(
        5n * PREMIERE_TICKS_PER_SECOND + 123_456_790n,
      );

      // Clamps below clip.startTicks to inPointTicks
      expect(sequenceTicksToSourceTicks(1n * PREMIERE_TICKS_PER_SECOND, clip)).toBe(
        clip.inPointTicks,
      );

      // Clamps above clip.endTicks and also clamps to outPointTicks
      expect(sequenceTicksToSourceTicks(20n * PREMIERE_TICKS_PER_SECOND, clip)).toBe(
        clip.outPointTicks,
      );

      // Supports speedRatio != 1
      const fastClip = {
        startTicks: 2n * PREMIERE_TICKS_PER_SECOND,
        endTicks: 10n * PREMIERE_TICKS_PER_SECOND,
        inPointTicks: 1n * PREMIERE_TICKS_PER_SECOND,
        speedRatio: 2,
      };
      expect(sequenceTicksToSourceTicks(5n * PREMIERE_TICKS_PER_SECOND, fastClip)).toBe(
        7n * PREMIERE_TICKS_PER_SECOND,
      );

      const slowClip = {
        startTicks: 0n,
        endTicks: 10n * PREMIERE_TICKS_PER_SECOND,
        inPointTicks: 4n * PREMIERE_TICKS_PER_SECOND,
        speedRatio: 0.5,
      };
      expect(sequenceTicksToSourceTicks(6n * PREMIERE_TICKS_PER_SECOND, slowClip)).toBe(
        7n * PREMIERE_TICKS_PER_SECOND,
      );

      // Rejects invalid speedRatio
      expect(() =>
        sequenceTicksToSourceTicks(2n * PREMIERE_TICKS_PER_SECOND, {
          ...fastClip,
          speedRatio: 0,
        }),
      ).toThrow();
      expect(() =>
        sequenceTicksToSourceTicks(2n * PREMIERE_TICKS_PER_SECOND, {
          ...fastClip,
          speedRatio: -1,
        }),
      ).toThrow();
    });
  });

  describe("extractSpeechRegions & mergeSpeechRegions", () => {
    it("prioritizes explicit speechRegions > transcript > silenceAnalysis and applies speechOffsetSec", () => {
      const transcript: TranscriptResult = {
        provenance: SAMPLE_PROVENANCE,
        language: "en",
        backend: "faster-whisper",
        segments: [
          { index: 0, startSec: 1.0, endSec: 2.5, text: "Hello", noSpeechProb: 0.1, words: [] },
          { index: 1, startSec: 3.0, endSec: 4.5, text: "[noise]", noSpeechProb: 0.9, words: [] },
          { index: 2, startSec: 5.0, endSec: 6.0, text: "World", words: [] },
        ],
        timingAdjustments: [],
        warnings: [],
      };
      const silenceAnalysis: SilenceAnalysis = {
        provenance: SAMPLE_PROVENANCE,
        thresholdDb: -32,
        minDurationSec: 0.35,
        keepMarginSec: 0.1,
        silenceRegions: [],
        keepSegments: [{ startSec: 8.0, endSec: 10.0, startFrame: 240, endFrame: 300 }],
        warnings: [],
      };

      // Priority 1: explicit speechRegions
      expect(
        extractSpeechRegions({
          speechRegions: [{ startSec: 0.5, endSec: 1.5 }],
          transcript,
          silenceAnalysis,
          speechOffsetSec: 2.0,
        }),
      ).toEqual([{ startSec: 2.5, endSec: 3.5 }]);

      // Priority 2: transcript filters out noSpeechProb >= 0.85
      expect(
        extractSpeechRegions({
          transcript,
          silenceAnalysis,
          speechOffsetSec: -1.5,
        }),
      ).toEqual([
        { startSec: 0, endSec: 1.0 },
        { startSec: 3.5, endSec: 4.5 },
      ]);

      // Priority 3: silenceAnalysis.keepSegments
      expect(extractSpeechRegions({ silenceAnalysis })).toEqual([{ startSec: 8.0, endSec: 10.0 }]);
    });

    it("filters short blips below minSpeechDurationSec, sorts, and merges gaps <= mergeGapSec", () => {
      const merged = mergeSpeechRegions(
        [
          { startSec: 5.0, endSec: 6.0 },
          { startSec: 1.0, endSec: 1.1 }, // 0.10s < 0.15s -> dropped
          { startSec: 2.0, endSec: 3.0 },
          { startSec: 3.4, endSec: 4.0 }, // gap 0.4s <= 0.5s -> merged with [2, 3]
        ],
        0.5,
        0.15,
      );
      expect(merged).toEqual([
        { startSec: 2.0, endSec: 4.0 },
        { startSec: 5.0, endSec: 6.0 },
      ]);
    });
  });

  describe("planMusicDucking (Review Focus #1 & #2)", () => {
    it("generates exact 4-point trapezoid keyframes with sequenceTicks, sourceTicks, and linearLevel", () => {
      const plan = planMusicDucking({
        clip: {
          startTicks: (2n * PREMIERE_TICKS_PER_SECOND).toString(),
          endTicks: (20n * PREMIERE_TICKS_PER_SECOND).toString(),
          inPointTicks: (5n * PREMIERE_TICKS_PER_SECOND).toString(),
          outPointTicks: (25n * PREMIERE_TICKS_PER_SECOND).toString(),
        },
        speechRegions: [{ startSec: 6.0, endSec: 10.0 }],
        normalDb: 0,
        duckDb: -14,
        attackSec: 0.25,
        holdBeforeSec: 0.1,
        holdAfterSec: 0.25,
        releaseSec: 0.4,
        interpolation: "bezier",
      });

      expect(plan.trapezoids).toEqual([
        {
          t0: 5.65,
          t1: 5.9,
          t2: 10.25,
          t3: 10.65,
          speechStartSec: 6.0,
          speechEndSec: 10.0,
        },
      ]);
      expect(plan.keyframes).toHaveLength(4);
      expect(plan.keyframes.map((k) => k.sequenceSec)).toEqual([5.65, 5.9, 10.25, 10.65]);
      expect(plan.keyframes.map((k) => k.volumeDb)).toEqual([0, -14, -14, 0]);
      expect(plan.keyframes.map((k) => k.timeOffsetSec)).toEqual([3.65, 3.9, 8.25, 8.65]);
      expect(plan.keyframes.map((k) => k.sourceSec)).toEqual([8.65, 8.9, 13.25, 13.65]);
      expect(plan.keyframes[0]!.sequenceTicks).toBe(secondsToPremiereTicks(5.65).toString());
      expect(plan.keyframes[0]!.sourceTicks).toBe(secondsToPremiereTicks(8.65).toString());
      expect(plan.keyframes[0]!.linearLevel).toBeCloseTo(dbToPremiereLinearLevel(0), 12);
      expect(plan.keyframes[1]!.linearLevel).toBeCloseTo(dbToPremiereLinearLevel(-14), 12);
      expect(plan.keyframes.every((k) => k.interpolation === "bezier")).toBe(true);
      expect(plan.warnings).toEqual([]);
    });

    it("merges overlapping [t0..t3] attack/release trapezoids into one continuous ducked region with strictly non-decreasing timestamps", () => {
      // Gap between speech regions is 0.6s > mergeGapSec (0.2s), so speech regions stay separate,
      // but Trapezoid 1 ends at t3 = 4.65s while Trapezoid 2 begins at t0 = 4.25s (overlap!).
      const plan = planMusicDucking({
        clip: {
          startTicks: 0n,
          endTicks: 15n * PREMIERE_TICKS_PER_SECOND,
          inPointTicks: 0n,
        },
        speechRegions: [
          { startSec: 2.0, endSec: 4.0 },
          { startSec: 4.6, endSec: 6.0 },
        ],
        mergeGapSec: 0.2,
        attackSec: 0.25,
        holdBeforeSec: 0.1,
        holdAfterSec: 0.25,
        releaseSec: 0.4,
        normalDb: 0,
        duckDb: -16,
      });

      expect(plan.mergedSpeechRegions).toHaveLength(2);
      expect(plan.trapezoids).toEqual([
        {
          t0: 1.65,
          t1: 1.9,
          t2: 6.25,
          t3: 6.65,
          speechStartSec: 2.0,
          speechEndSec: 6.0,
        },
      ]);
      expect(plan.keyframes.map((k) => k.sequenceSec)).toEqual([1.65, 1.9, 6.25, 6.65]);
      expect(plan.keyframes.map((k) => k.volumeDb)).toEqual([0, -16, -16, 0]);
      // Verify strictly non-decreasing sequenceSec and sequenceTicks
      for (let i = 1; i < plan.keyframes.length; i += 1) {
        expect(plan.keyframes[i]!.sequenceSec).toBeGreaterThanOrEqual(
          plan.keyframes[i - 1]!.sequenceSec,
        );
        expect(BigInt(plan.keyframes[i]!.sequenceTicks)).toBeGreaterThanOrEqual(
          BigInt(plan.keyframes[i - 1]!.sequenceTicks),
        );
      }
    });

    it("clamps attack ramp crossing clipStartSec with exact linear dB interpolation (no out-of-bounds keyframes, no full-volume pop)", () => {
      // Speech [2.0, 5.0] -> t0 = 1.65, t1 = 1.90, t2 = 5.25, t3 = 5.65
      // clipStartSec = 1.75 falls 40% into attack ramp (1.65 -> 1.90)
      // Expected dB at 1.75: 0 + 0.4 * (-14 - 0) = -5.6 dB
      const plan = planMusicDucking({
        clip: {
          startTicks: secondsToPremiereTicks(1.75),
          endTicks: secondsToPremiereTicks(10.0),
          inPointTicks: secondsToPremiereTicks(0.5),
        },
        speechRegions: [{ startSec: 2.0, endSec: 5.0 }],
        normalDb: 0,
        duckDb: -14,
        attackSec: 0.25,
        holdBeforeSec: 0.1,
        holdAfterSec: 0.25,
        releaseSec: 0.4,
      });

      expect(plan.keyframes).toHaveLength(4);
      expect(plan.keyframes[0]!.sequenceSec).toBeCloseTo(1.75, 9);
      expect(plan.keyframes[0]!.timeOffsetSec).toBe(0);
      expect(plan.keyframes[0]!.volumeDb).toBeCloseTo(-5.6, 9);
      expect(plan.keyframes[0]!.linearLevel).toBeCloseTo(dbToPremiereLinearLevel(-5.6), 12);
      expect(plan.keyframes[1]!.sequenceSec).toBeCloseTo(1.9, 9);
      expect(plan.keyframes[1]!.volumeDb).toBe(-14);
      expect(plan.keyframes[2]!.sequenceSec).toBeCloseTo(5.25, 9);
      expect(plan.keyframes[2]!.volumeDb).toBe(-14);
      expect(plan.keyframes[3]!.sequenceSec).toBeCloseTo(5.65, 9);
      expect(plan.keyframes[3]!.volumeDb).toBe(0);
    });

    it("clamps release ramp crossing clipEndSec with exact linear dB interpolation (no out-of-bounds keyframes, no full-volume pop)", () => {
      // Speech [2.0, 5.0] -> t0 = 1.65, t1 = 1.90, t2 = 5.25, t3 = 5.65
      // clipEndSec = 5.45 falls 50% into release ramp (5.25 -> 5.65)
      // Expected dB at 5.45: -14 + 0.5 * (0 - (-14)) = -7.0 dB
      const plan = planMusicDucking({
        clip: {
          startTicks: 0n,
          endTicks: secondsToPremiereTicks(5.45),
          inPointTicks: 0n,
        },
        speechRegions: [{ startSec: 2.0, endSec: 5.0 }],
        normalDb: 0,
        duckDb: -14,
        attackSec: 0.25,
        holdBeforeSec: 0.1,
        holdAfterSec: 0.25,
        releaseSec: 0.4,
      });

      expect(plan.keyframes).toHaveLength(4);
      expect(plan.keyframes[0]!.sequenceSec).toBeCloseTo(1.65, 9);
      expect(plan.keyframes[0]!.volumeDb).toBe(0);
      expect(plan.keyframes[1]!.sequenceSec).toBeCloseTo(1.9, 9);
      expect(plan.keyframes[1]!.volumeDb).toBe(-14);
      expect(plan.keyframes[2]!.sequenceSec).toBeCloseTo(5.25, 9);
      expect(plan.keyframes[2]!.volumeDb).toBe(-14);
      expect(plan.keyframes[3]!.sequenceSec).toBeCloseTo(5.45, 9);
      expect(plan.keyframes[3]!.volumeDb).toBeCloseTo(-7.0, 9);
      expect(plan.keyframes[3]!.linearLevel).toBeCloseTo(dbToPremiereLinearLevel(-7.0), 12);
    });

    it("clamps cleanly when speech spans entire clip or clip starts at 0 during attack", () => {
      // Speech spans [0.0, 10.0], clip is [2.0, 6.0] -> holds duckDb across clip
      const spanning = planMusicDucking({
        clip: {
          startTicks: secondsToPremiereTicks(2.0),
          endTicks: secondsToPremiereTicks(6.0),
          inPointTicks: 0n,
        },
        speechRegions: [{ startSec: 0.0, endSec: 10.0 }],
        normalDb: 0,
        duckDb: -12,
      });
      expect(spanning.keyframes.map((k) => k.sequenceSec)).toEqual([2.0, 6.0]);
      expect(spanning.keyframes.map((k) => k.volumeDb)).toEqual([-12, -12]);

      // Clip starts at 0 with speech at [0.2, 2.0] (t0 = -0.15, t1 = 0.1) -> interpolated -8.4 dB at t=0
      const atZero = planMusicDucking({
        clip: {
          startTicks: 0n,
          endTicks: secondsToPremiereTicks(5.0),
          inPointTicks: 0n,
        },
        speechRegions: [{ startSec: 0.2, endSec: 2.0 }],
        normalDb: 0,
        duckDb: -14,
        attackSec: 0.25,
        holdBeforeSec: 0.1,
        holdAfterSec: 0.25,
        releaseSec: 0.4,
      });
      expect(atZero.keyframes[0]!.sequenceSec).toBe(0);
      expect(atZero.keyframes[0]!.volumeDb).toBeCloseTo(-8.4, 9);
    });

    it("returns zero keyframes with warning when no speech overlaps the music clip", () => {
      const plan = planMusicDucking({
        clip: {
          startTicks: secondsToPremiereTicks(10.0),
          endTicks: secondsToPremiereTicks(20.0),
          inPointTicks: 0n,
        },
        speechRegions: [{ startSec: 1.0, endSec: 3.0 }],
      });

      expect(plan.mergedSpeechRegions).toEqual([{ startSec: 1.0, endSec: 3.0 }]);
      expect(plan.keyframes).toEqual([]);
      expect(plan.warnings.length).toBeGreaterThan(0);
    });

    it("deduplicates coincident keyframes within 1e-4s keeping the lower dB on tie", () => {
      const plan = planMusicDucking({
        clip: {
          startTicks: 0n,
          endTicks: secondsToPremiereTicks(10.0),
          inPointTicks: 0n,
        },
        speechRegions: [{ startSec: 2.0, endSec: 4.0 }],
        normalDb: 0,
        duckDb: -14,
        attackSec: 0,
        holdBeforeSec: 0,
        holdAfterSec: 0,
        releaseSec: 0.4,
      });

      // t0 = t1 = 2.0 -> deduplicated to single keyframe at 2.0 with lower dB (-14)
      expect(plan.keyframes.map((k) => k.sequenceSec)).toEqual([2.0, 4.0, 4.4]);
      expect(plan.keyframes.map((k) => k.volumeDb)).toEqual([-14, -14, 0]);
    });

    it("validates clip bounds and duckDb <= normalDb", () => {
      expect(() =>
        planMusicDucking({
          clip: { startTicks: 100n, endTicks: 100n, inPointTicks: 0n },
          speechRegions: [],
        }),
      ).toThrow(/endTicks/i);
      expect(() =>
        planMusicDucking({
          clip: { startTicks: 0n, endTicks: 1000n, inPointTicks: 0n },
          speechRegions: [],
          normalDb: -10,
          duckDb: -5,
        }),
      ).toThrow(/duckDb/i);
    });
  });
});
