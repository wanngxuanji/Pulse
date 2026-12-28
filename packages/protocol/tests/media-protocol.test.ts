import { describe, expect, it } from "vitest";
import {
  BeatEventSchema,
  BeatGridAnalysisSchema,
  EditPlanStepSchema,
  KeepSegmentSchema,
  LoudnessReportSchema,
  MediaProbeResultSchema,
  MediaProvenanceSchema,
  PULSE_ERROR_CODES,
  PlanValidationReceiptSchema,
  PulseError,
  PulseErrorCodeSchema,
  RationalTimeSchema,
  SceneAnalysisSchema,
  SceneCutSchema,
  SfxItemSchema,
  SfxLicenseSchema,
  SfxSearchParamsSchema,
  SfxSearchResultSchema,
  ShotIntervalSchema,
  SilenceAnalysisSchema,
  SilenceRegionSchema,
  TimebaseSchema,
  TranscriptResultSchema,
  TranscriptSegmentSchema,
  TranscriptWordSchema,
} from "../src/index.js";

const VALID_SHA256 = "a".repeat(64);

const VALID_PROVENANCE = {
  schemaVersion: 1 as const,
  path: "D:/Footage/interview.mp4",
  fingerprintSha256_64k: VALID_SHA256,
  sizeBytes: 10_485_760,
  mtimeMs: 1700000000000,
  durationSec: 120.5,
  fps: 29.97,
  timebase: { numerator: 30000, denominator: 1001 },
};

describe("@pulse/protocol media engine and SFX schemas", () => {
  describe("ERR_DEPENDENCY_MISSING error code", () => {
    it("includes ERR_DEPENDENCY_MISSING in PULSE_ERROR_CODES and PulseError", () => {
      expect(PULSE_ERROR_CODES).toContain("ERR_DEPENDENCY_MISSING");
      expect(PulseErrorCodeSchema.parse("ERR_DEPENDENCY_MISSING")).toBe("ERR_DEPENDENCY_MISSING");

      const err = new PulseError("ERR_DEPENDENCY_MISSING", "ffmpeg not found on PATH", {
        binary: "ffmpeg",
      });
      expect(err.code).toBe("ERR_DEPENDENCY_MISSING");
      expect(err.toRpcError()).toEqual({
        code: "ERR_DEPENDENCY_MISSING",
        message: "ffmpeg not found on PATH",
        details: { binary: "ffmpeg" },
      });
    });
  });

  describe("RationalTimeSchema and MediaProvenanceSchema", () => {
    it("validates rational times, timebase, and media provenance", () => {
      expect(TimebaseSchema.parse({ numerator: 24000, denominator: 1001 })).toEqual({
        numerator: 24000,
        denominator: 1001,
      });

      const rt = RationalTimeSchema.parse({
        numerator: 0,
        denominator: 24,
        fps: 24,
        frame: 0,
        seconds: 0,
      });
      expect(rt.frame).toBe(0);

      const prov = MediaProvenanceSchema.parse(VALID_PROVENANCE);
      expect(prov.schemaVersion).toBe(1);

      // Audio-only provenance with fps: 0 is allowed
      expect(
        MediaProvenanceSchema.parse({
          ...VALID_PROVENANCE,
          path: "D:/Audio/voice.wav",
          fps: 0,
          timebase: { numerator: 1, denominator: 48000 },
        }).fps,
      ).toBe(0);
    });

    it("rejects non-finite numbers, invalid schemaVersion, bad fingerprint, and extra keys", () => {
      expect(() =>
        RationalTimeSchema.parse({
          numerator: 10,
          denominator: 0,
          fps: 30,
          frame: 10,
          seconds: 0.333,
        }),
      ).toThrow();

      expect(() =>
        RationalTimeSchema.parse({
          numerator: 10,
          denominator: 30,
          fps: Number.NaN,
          frame: 10,
          seconds: 0.333,
        }),
      ).toThrow();

      expect(() =>
        RationalTimeSchema.parse({
          numerator: 10,
          denominator: 30,
          fps: 30,
          frame: 10,
          seconds: Number.POSITIVE_INFINITY,
        }),
      ).toThrow();

      expect(() =>
        MediaProvenanceSchema.parse({
          ...VALID_PROVENANCE,
          schemaVersion: 2,
        }),
      ).toThrow();

      expect(() =>
        MediaProvenanceSchema.parse({
          ...VALID_PROVENANCE,
          fingerprintSha256_64k: "not-a-sha256",
        }),
      ).toThrow();

      expect(() =>
        MediaProvenanceSchema.parse({
          ...VALID_PROVENANCE,
          extraField: true,
        }),
      ).toThrow();
    });
  });

  describe("MediaProbeResultSchema", () => {
    it("validates audio/video probe output and defaults warnings", () => {
      const probe = MediaProbeResultSchema.parse({
        provenance: VALID_PROVENANCE,
        formatName: "mov,mp4,m4a,3gp,3g2,mj2",
        width: 1920,
        height: 1080,
        videoCodec: "h264",
        audioCodec: "aac",
        audioSampleRate: 48000,
        audioChannels: 2,
        hasVideo: true,
        hasAudio: true,
      });
      expect(probe.warnings).toEqual([]);
      expect(probe.width).toBe(1920);
    });

    it("rejects non-positive dimensions and unknown keys", () => {
      expect(() =>
        MediaProbeResultSchema.parse({
          provenance: VALID_PROVENANCE,
          formatName: "mp4",
          width: 0,
          hasVideo: true,
          hasAudio: false,
          warnings: [],
        }),
      ).toThrow();

      expect(() =>
        MediaProbeResultSchema.parse({
          provenance: VALID_PROVENANCE,
          formatName: "mp4",
          hasVideo: true,
          hasAudio: false,
          warnings: [],
          unknownProp: 1,
        }),
      ).toThrow();
    });
  });

  describe("SilenceRegionSchema, KeepSegmentSchema, and SilenceAnalysisSchema", () => {
    it("validates silence regions, keep segments, and full silence analysis", () => {
      const silence = SilenceRegionSchema.parse({
        startSec: 1.5,
        endSec: 3.0,
        durationSec: 1.5,
        avgDb: -48.5,
      });
      expect(silence.avgDb).toBe(-48.5);

      const keep = KeepSegmentSchema.parse({
        startSec: 0,
        endSec: 1.5,
        startFrame: 0,
        endFrame: 45,
      });
      expect(keep.endFrame).toBe(45);

      const analysis = SilenceAnalysisSchema.parse({
        provenance: VALID_PROVENANCE,
        thresholdDb: -35,
        minDurationSec: 0.4,
        keepMarginSec: 0.1,
        silenceRegions: [silence],
        keepSegments: [keep],
        warnings: [],
      });
      expect(analysis.silenceRegions).toHaveLength(1);
    });

    it("rejects endSec <= startSec, endFrame < startFrame, and non-finite dB values", () => {
      expect(() =>
        SilenceRegionSchema.parse({
          startSec: 2.0,
          endSec: 2.0,
          durationSec: 0.1,
          avgDb: -40,
        }),
      ).toThrow();

      expect(() =>
        SilenceRegionSchema.parse({
          startSec: 3.0,
          endSec: 2.0,
          durationSec: 1.0,
          avgDb: -40,
        }),
      ).toThrow();

      expect(() =>
        SilenceRegionSchema.parse({
          startSec: 1.0,
          endSec: 2.0,
          durationSec: 1.0,
          avgDb: Number.NEGATIVE_INFINITY,
        }),
      ).toThrow();

      expect(() =>
        KeepSegmentSchema.parse({
          startSec: 2.0,
          endSec: 2.0,
          startFrame: 60,
          endFrame: 60,
        }),
      ).toThrow();

      expect(() =>
        KeepSegmentSchema.parse({
          startSec: 1.0,
          endSec: 2.0,
          startFrame: 60,
          endFrame: 30,
        }),
      ).toThrow();
    });
  });

  describe("BeatEventSchema and BeatGridAnalysisSchema", () => {
    it("validates beat events and beat grid analysis", () => {
      const beat = BeatEventSchema.parse({
        index: 0,
        bar: 1,
        beat: 1,
        nominalSec: 0.5,
        snappedSec: 0.5,
        frame: 15,
        residualMs: -2.4,
        strength: 0.95,
        isDownbeat: true,
      });
      expect(beat.isDownbeat).toBe(true);

      const grid = BeatGridAnalysisSchema.parse({
        provenance: VALID_PROVENANCE,
        bpm: 120,
        fps: 30,
        offsetSec: 0.05,
        beatsPerBar: 4,
        beats: [beat],
        warnings: [],
      });
      expect(grid.bpm).toBe(120);
    });

    it("rejects out-of-range strength and non-finite or non-positive bpm", () => {
      expect(() =>
        BeatEventSchema.parse({
          index: 0,
          bar: 1,
          beat: 1,
          nominalSec: 0.5,
          snappedSec: 0.5,
          frame: 15,
          residualMs: 0,
          strength: 1.5,
          isDownbeat: true,
        }),
      ).toThrow();

      expect(() =>
        BeatGridAnalysisSchema.parse({
          provenance: VALID_PROVENANCE,
          bpm: 0,
          fps: 30,
          offsetSec: 0,
          beatsPerBar: 4,
          beats: [],
        }),
      ).toThrow();

      expect(() =>
        BeatGridAnalysisSchema.parse({
          provenance: VALID_PROVENANCE,
          bpm: Number.NaN,
          fps: 30,
          offsetSec: 0,
          beatsPerBar: 4,
          beats: [],
        }),
      ).toThrow();
    });
  });

  describe("SceneCutSchema, ShotIntervalSchema, and SceneAnalysisSchema", () => {
    it("validates scene cuts, shot intervals, and scene analysis", () => {
      const cut = SceneCutSchema.parse({
        timestampSec: 4.0,
        frame: 120,
        confidence: 0.87,
      });
      const shot = ShotIntervalSchema.parse({
        index: 0,
        startSec: 0,
        endSec: 4.0,
        startFrame: 0,
        endFrame: 120,
      });
      const analysis = SceneAnalysisSchema.parse({
        provenance: VALID_PROVENANCE,
        method: "ffmpeg-scdet",
        threshold: 0.35,
        cuts: [cut],
        shots: [shot],
      });
      expect(analysis.shots).toHaveLength(1);
    });

    it("rejects inverted shot intervals and out-of-range cut confidence", () => {
      expect(() =>
        ShotIntervalSchema.parse({
          index: 0,
          startSec: 4.0,
          endSec: 4.0,
          startFrame: 120,
          endFrame: 120,
        }),
      ).toThrow();

      expect(() =>
        ShotIntervalSchema.parse({
          index: 0,
          startSec: 5.0,
          endSec: 4.0,
          startFrame: 150,
          endFrame: 120,
        }),
      ).toThrow();

      expect(() =>
        SceneCutSchema.parse({
          timestampSec: 4.0,
          frame: 120,
          confidence: 1.1,
        }),
      ).toThrow();
    });
  });

  describe("LoudnessReportSchema", () => {
    it("validates loudness reports and rejects non-finite measurements", () => {
      const report = LoudnessReportSchema.parse({
        provenance: VALID_PROVENANCE,
        integratedLufs: -14.2,
        truePeakDbtp: -1.1,
        loudnessRangeLu: 6.4,
        isClipping: false,
        blackLeadSec: 0,
        warnings: [],
      });
      expect(report.isClipping).toBe(false);

      expect(() =>
        LoudnessReportSchema.parse({
          provenance: VALID_PROVENANCE,
          integratedLufs: Number.NaN,
          truePeakDbtp: -1.0,
          loudnessRangeLu: 5.0,
          isClipping: false,
          blackLeadSec: 0,
        }),
      ).toThrow();
    });
  });

  describe("Transcript schemas", () => {
    it("validates word, segment, and transcript result schemas", () => {
      const word = TranscriptWordSchema.parse({
        word: "Hello",
        startSec: 0.1,
        endSec: 0.4,
        probability: 0.98,
      });
      const segment = TranscriptSegmentSchema.parse({
        index: 0,
        startSec: 0.1,
        endSec: 1.2,
        text: "Hello world",
        noSpeechProb: 0.02,
        words: [word],
      });
      const transcript = TranscriptResultSchema.parse({
        provenance: VALID_PROVENANCE,
        language: "en",
        backend: "faster-whisper",
        segments: [segment],
        timingAdjustments: ["Clamped overlap on segment 0"],
        warnings: [],
      });
      expect(transcript.segments[0]?.words[0]?.word).toBe("Hello");
    });

    it("rejects inverted word or segment timestamps", () => {
      expect(() =>
        TranscriptWordSchema.parse({
          word: "oops",
          startSec: 1.0,
          endSec: 0.5,
        }),
      ).toThrow();

      expect(() =>
        TranscriptSegmentSchema.parse({
          index: 0,
          startSec: 2.0,
          endSec: 1.0,
          text: "inverted",
          words: [],
        }),
      ).toThrow();
    });
  });

  describe("SFX catalog and search schemas", () => {
    it("validates allowlisted licenses, defaults, and search results", () => {
      expect(SfxLicenseSchema.parse("LOCAL")).toBe("LOCAL");
      expect(SfxLicenseSchema.parse("CC0")).toBe("CC0");
      expect(SfxLicenseSchema.parse("CC-BY")).toBe("CC-BY");

      const defaults = SfxSearchParamsSchema.parse({ query: "whoosh" });
      expect(defaults).toEqual({
        query: "whoosh",
        allowedLicenses: ["LOCAL", "CC0", "CC-BY"],
        limit: 10,
      });

      const item = SfxItemSchema.parse({
        id: "sfx-whoosh-01",
        source: "cc0-manifest",
        name: "Fast Whoosh",
        tags: ["whoosh", "transition"],
        durationSec: 0.45,
        license: "CC0",
        downloadUrl: "https://example.com/sfx/whoosh-01.wav",
        sha256: VALID_SHA256,
      });

      const result = SfxSearchResultSchema.parse({
        items: [item],
        totalMatches: 1,
        warnings: [],
      });
      expect(result.items[0]?.license).toBe("CC0");
    });

    it("rejects non-allowlisted licenses, invalid duration bounds, and over-limit queries", () => {
      expect(() => SfxLicenseSchema.parse("CC-BY-NC")).toThrow();
      expect(() => SfxLicenseSchema.parse("ALL-RIGHTS-RESERVED")).toThrow();

      expect(() =>
        SfxSearchParamsSchema.parse({
          query: "riser",
          allowedLicenses: ["CC-BY-NC"],
        }),
      ).toThrow();

      expect(() =>
        SfxSearchParamsSchema.parse({
          query: "riser",
          allowedLicenses: ["ALL-RIGHTS-RESERVED"],
        }),
      ).toThrow();

      expect(() =>
        SfxSearchParamsSchema.parse({
          query: "riser",
          limit: 51,
        }),
      ).toThrow();

      expect(() =>
        SfxSearchParamsSchema.parse({
          query: "riser",
          minDurationSec: 5,
          maxDurationSec: 2,
        }),
      ).toThrow();
    });
  });

  describe("EditPlanStepSchema and PlanValidationReceiptSchema", () => {
    it("validates edit plan steps and validation receipts", () => {
      const step = EditPlanStepSchema.parse({
        id: "step-1",
        kind: "trim",
        startSec: 1.0,
        endSec: 4.5,
        trackIndex: 0,
        sourcePath: "D:/Footage/clip.mp4",
      });
      expect(step.kind).toBe("trim");

      const receipt = PlanValidationReceiptSchema.parse({
        valid: true,
        errors: [],
        warnings: ["Frame-snapped 2 cuts"],
      });
      expect(receipt.valid).toBe(true);
    });

    it("rejects invalid edit plan step kind or endSec <= startSec", () => {
      expect(() =>
        EditPlanStepSchema.parse({
          id: "step-2",
          kind: "trim",
          startSec: 5.0,
          endSec: 5.0,
        }),
      ).toThrow();

      expect(() =>
        EditPlanStepSchema.parse({
          id: "step-3",
          kind: "delete_all",
          startSec: 0,
        }),
      ).toThrow();
    });
  });
});
