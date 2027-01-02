import { describe, expect, it } from "vitest";
import {
  AE_METHODS,
  AeCaptureClipParamsSchema,
  AeCaptureClipResultSchema,
  AeGetLiveContextParamsSchema,
  AeGetLiveContextResultSchema,
  AeSelectedLayerRefSchema,
  CaptureClipFilmstripSchema,
  CaptureClipModeSchema,
  CaptureClipQaSummarySchema,
  LiveContextSummarySchema,
  PREMIERE_METHODS,
  PremiereCaptureClipParamsSchema,
  PremiereCaptureClipResultSchema,
  PremiereCheckpointCreateParamsSchema,
  PremiereCheckpointSequenceParamsSchema,
  PremiereCheckpointSequenceResultSchema,
} from "../src/index.js";

const SAMPLE_FILMSTRIP = {
  mimeType: "image/png" as const,
  base64: "iVBORw0KGgo=",
  width: 1920,
  height: 1080,
  times: [0, 1, 2, 3, 4, 5],
  byteLength: 4096,
};

const SAMPLE_QA = {
  hasBlackFrames: false,
  blackFrameCount: 0,
  isClipping: false,
  integratedLufs: -14.2,
  truePeakDbtp: -1.5,
};

const SAMPLE_AE_COMP = {
  id: 7,
  name: "Hero Intro",
  width: 1920,
  height: 1080,
  frameRate: 30,
  duration: 12,
  numLayers: 4,
};

describe("@pulse/protocol M4 shared live-context and capture clip contracts", () => {
  it("validates LiveContextSummarySchema with bounds and .strict()", () => {
    const premiereSummary = LiveContextSummarySchema.parse({
      app: "premiere",
      hasActiveTarget: true,
      targetName: "Main Edit",
      timecode: "00:00:12:15",
      playheadSec: 12.5,
      selectionCount: 2,
      selectionLabels: ["intro.mp4", "vo.wav"],
      updatedAt: 1700000000000,
    });
    expect(premiereSummary.app).toBe("premiere");
    expect(premiereSummary.selectionLabels).toHaveLength(2);

    const idleAeSummary = LiveContextSummarySchema.parse({
      app: "after-effects",
      hasActiveTarget: false,
      targetName: null,
      timecode: null,
      playheadSec: null,
      selectionCount: 0,
      selectionLabels: [],
      updatedAt: 0,
    });
    expect(idleAeSummary.hasActiveTarget).toBe(false);

    // Accepts max 10 selectionLabels, rejects 11
    expect(
      LiveContextSummarySchema.parse({
        app: "after-effects",
        hasActiveTarget: true,
        targetName: "Hero",
        timecode: "00:00:00:00",
        playheadSec: 0,
        selectionCount: 10,
        selectionLabels: Array.from({ length: 10 }, (_, i) => `Layer ${i + 1}`),
        updatedAt: 1700000000001,
      }).selectionLabels,
    ).toHaveLength(10);

    expect(() =>
      LiveContextSummarySchema.parse({
        app: "after-effects",
        hasActiveTarget: true,
        targetName: "Hero",
        timecode: "00:00:00:00",
        playheadSec: 0,
        selectionCount: 11,
        selectionLabels: Array.from({ length: 11 }, (_, i) => `Layer ${i + 1}`),
        updatedAt: 1700000000001,
      }),
    ).toThrow();

    // Rejects invalid app, negative playheadSec, and unknown keys (.strict())
    expect(() =>
      LiveContextSummarySchema.parse({
        app: "davinci",
        hasActiveTarget: false,
        targetName: null,
        timecode: null,
        playheadSec: null,
        selectionCount: 0,
        selectionLabels: [],
        updatedAt: 1,
      }),
    ).toThrow();

    expect(() =>
      LiveContextSummarySchema.parse({
        app: "premiere",
        hasActiveTarget: true,
        targetName: "Main",
        timecode: "00:00:00:00",
        playheadSec: -0.1,
        selectionCount: 0,
        selectionLabels: [],
        updatedAt: 1,
      }),
    ).toThrow();

    expect(() =>
      LiveContextSummarySchema.parse({
        app: "premiere",
        hasActiveTarget: false,
        targetName: null,
        timecode: null,
        playheadSec: null,
        selectionCount: 0,
        selectionLabels: [],
        updatedAt: 1,
        extraKey: true,
      }),
    ).toThrow();
  });

  it("validates CaptureClipQaSummarySchema, CaptureClipFilmstripSchema, and CaptureClipModeSchema with .strict()", () => {
    expect(CaptureClipModeSchema.parse("mp4")).toBe("mp4");
    expect(CaptureClipModeSchema.parse("filmstrip_fallback")).toBe("filmstrip_fallback");
    expect(() => CaptureClipModeSchema.parse("gif")).toThrow();

    expect(CaptureClipQaSummarySchema.parse(SAMPLE_QA).integratedLufs).toBe(-14.2);
    expect(
      CaptureClipQaSummarySchema.parse({
        hasBlackFrames: true,
        blackFrameCount: 3,
        isClipping: null,
        integratedLufs: null,
        truePeakDbtp: null,
      }).isClipping,
    ).toBeNull();
    expect(() =>
      CaptureClipQaSummarySchema.parse({
        ...SAMPLE_QA,
        blackFrameCount: -1,
      }),
    ).toThrow();
    expect(() =>
      CaptureClipQaSummarySchema.parse({
        ...SAMPLE_QA,
        integratedLufs: Number.NaN,
      }),
    ).toThrow();
    expect(() =>
      CaptureClipQaSummarySchema.parse({
        ...SAMPLE_QA,
        unknown: true,
      }),
    ).toThrow();

    // Extended visual QA fields (Task 3.1): optional for backward compatibility, validated strictly when present
    const fullVisualQa = CaptureClipQaSummarySchema.parse({
      ...SAMPLE_QA,
      isFrozen: false,
      frozenFrameRatio: 0.1,
      meanFrameDiff: 4.75,
      meanLuma: 62.5,
      maxSaturation: 84,
      isDarkCompWithChroma: true,
      hasColorCast: false,
      qaWarnings: ["Detected 1 black segment in rendered clip"],
    });
    expect(fullVisualQa.isFrozen).toBe(false);
    expect(fullVisualQa.frozenFrameRatio).toBe(0.1);
    expect(fullVisualQa.meanFrameDiff).toBe(4.75);
    expect(fullVisualQa.meanLuma).toBe(62.5);
    expect(fullVisualQa.maxSaturation).toBe(84);
    expect(fullVisualQa.isDarkCompWithChroma).toBe(true);
    expect(fullVisualQa.hasColorCast).toBe(false);
    expect(fullVisualQa.qaWarnings).toEqual(["Detected 1 black segment in rendered clip"]);

    const nullableVisualQa = CaptureClipQaSummarySchema.parse({
      ...SAMPLE_QA,
      isFrozen: false,
      frozenFrameRatio: null,
      meanFrameDiff: null,
      meanLuma: null,
      maxSaturation: null,
      isDarkCompWithChroma: false,
      hasColorCast: false,
      qaWarnings: [],
    });
    expect(nullableVisualQa.frozenFrameRatio).toBeNull();
    expect(nullableVisualQa.meanLuma).toBeNull();

    // Reject out-of-range visual QA values and extra keys
    expect(() =>
      CaptureClipQaSummarySchema.parse({ ...SAMPLE_QA, frozenFrameRatio: 1.05 }),
    ).toThrow();
    expect(() =>
      CaptureClipQaSummarySchema.parse({ ...SAMPLE_QA, frozenFrameRatio: -0.01 }),
    ).toThrow();
    expect(() => CaptureClipQaSummarySchema.parse({ ...SAMPLE_QA, meanFrameDiff: -0.1 })).toThrow();
    expect(() => CaptureClipQaSummarySchema.parse({ ...SAMPLE_QA, meanLuma: 256 })).toThrow();
    expect(() => CaptureClipQaSummarySchema.parse({ ...SAMPLE_QA, meanLuma: -1 })).toThrow();
    expect(() => CaptureClipQaSummarySchema.parse({ ...SAMPLE_QA, maxSaturation: 256 })).toThrow();
    expect(() =>
      CaptureClipQaSummarySchema.parse({ ...fullVisualQa, unexpectedField: 123 }),
    ).toThrow();

    expect(CaptureClipFilmstripSchema.parse(SAMPLE_FILMSTRIP).times).toHaveLength(6);
    expect(
      CaptureClipFilmstripSchema.parse({
        ...SAMPLE_FILMSTRIP,
        times: [0],
      }).times,
    ).toHaveLength(1);
    expect(
      CaptureClipFilmstripSchema.parse({
        ...SAMPLE_FILMSTRIP,
        times: [0, 1, 2, 3, 4, 5, 6, 7, 8],
      }).times,
    ).toHaveLength(9);

    expect(() =>
      CaptureClipFilmstripSchema.parse({
        ...SAMPLE_FILMSTRIP,
        mimeType: "image/jpeg",
      }),
    ).toThrow();
    expect(() =>
      CaptureClipFilmstripSchema.parse({
        ...SAMPLE_FILMSTRIP,
        times: [],
      }),
    ).toThrow();
    expect(() =>
      CaptureClipFilmstripSchema.parse({
        ...SAMPLE_FILMSTRIP,
        times: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      }),
    ).toThrow();
    expect(() =>
      CaptureClipFilmstripSchema.parse({
        ...SAMPLE_FILMSTRIP,
        extra: 1,
      }),
    ).toThrow();
  });
});

describe("@pulse/protocol M4 Premiere Pro contracts", () => {
  it("exposes all 22 M4 PREMIERE_METHODS including premiere.capture_clip", () => {
    expect(Object.keys(PREMIERE_METHODS).length).toBeGreaterThanOrEqual(22);
    expect(PREMIERE_METHODS.CAPTURE_CLIP).toBe("premiere.capture_clip");
  });

  it("keeps PremiereCheckpointCreateParamsSchema and create result backward-compatible with optional _Pulse_Backups fields", () => {
    // Existing M2 payload still parses
    const legacyParams = PremiereCheckpointCreateParamsSchema.parse({
      action: "create",
      sequenceId: "seq-001",
      label: "before-edit",
    });
    expect(legacyParams.backupBinName).toBeUndefined();
    expect(legacyParams.maxBackups).toBeUndefined();

    // New M4 optional fields parse and trim
    const m4Params = PremiereCheckpointSequenceParamsSchema.parse({
      action: "create",
      backupBinName: "  _Pulse_Backups  ",
      maxBackups: 15,
    });
    expect(m4Params.action).toBe("create");
    if (m4Params.action === "create") {
      expect(m4Params.backupBinName).toBe("_Pulse_Backups");
      expect(m4Params.maxBackups).toBe(15);
    }

    // Bounds & .strict() on checkpoint create params
    expect(() =>
      PremiereCheckpointCreateParamsSchema.parse({
        action: "create",
        backupBinName: "   ",
      }),
    ).toThrow();
    expect(() =>
      PremiereCheckpointCreateParamsSchema.parse({
        action: "create",
        backupBinName: "a".repeat(65),
      }),
    ).toThrow();
    expect(() =>
      PremiereCheckpointCreateParamsSchema.parse({
        action: "create",
        maxBackups: 0,
      }),
    ).toThrow();
    expect(() =>
      PremiereCheckpointCreateParamsSchema.parse({
        action: "create",
        maxBackups: 51,
      }),
    ).toThrow();
    expect(() =>
      PremiereCheckpointCreateParamsSchema.parse({
        action: "create",
        unknownField: true,
      }),
    ).toThrow();

    // Existing M2 create result still parses
    const legacyResult = PremiereCheckpointSequenceResultSchema.parse({
      action: "create",
      sourceSequenceId: "seq-001",
      checkpointSequenceId: "seq-002",
      checkpointName: "[checkpoint] Main",
      videoTrackCount: 3,
      audioTrackCount: 3,
      clipCount: 8,
    });
    expect(legacyResult.action).toBe("create");

    // New M4 create result with backupBinPath & prunedCount
    const m4Result = PremiereCheckpointSequenceResultSchema.parse({
      action: "create",
      sourceSequenceId: "seq-001",
      checkpointSequenceId: "seq-002",
      checkpointName: "[checkpoint] Main",
      videoTrackCount: 3,
      audioTrackCount: 3,
      clipCount: 8,
      backupBinPath: "/_Pulse_Backups",
      prunedCount: 2,
    });
    if (m4Result.action === "create") {
      expect(m4Result.backupBinPath).toBe("/_Pulse_Backups");
      expect(m4Result.prunedCount).toBe(2);
    }

    expect(() =>
      PremiereCheckpointSequenceResultSchema.parse({
        action: "create",
        sourceSequenceId: "seq-001",
        checkpointSequenceId: "seq-002",
        checkpointName: "[checkpoint] Main",
        videoTrackCount: 3,
        audioTrackCount: 3,
        clipCount: 8,
        prunedCount: -1,
      }),
    ).toThrow();
  });

  it("validates PremiereCaptureClipParamsSchema defaults, bounds, presetPath, range checks, and .strict()", () => {
    expect(PremiereCaptureClipParamsSchema.parse({})).toEqual({
      durationSec: 5,
      includeFilmstrip: true,
      filmstripCount: 6,
      allowFilmstripFallback: true,
    });

    const fullWin = PremiereCaptureClipParamsSchema.parse({
      sequenceId: "seq-001",
      startSec: 2,
      endSec: 32,
      durationSec: 30,
      presetPath: "C:\\Presets\\MatchSource.epr",
      includeFilmstrip: true,
      filmstripCount: 2,
      allowFilmstripFallback: false,
      outputPath: "D:/Exports/clip.mp4",
    });
    expect(fullWin.endSec).toBe(32);
    expect(fullWin.filmstripCount).toBe(2);

    const fullPosix = PremiereCaptureClipParamsSchema.parse({
      startSec: 0,
      endSec: 10,
      presetPath: "/Library/Presets/H264.EPR",
      filmstripCount: 9,
    });
    expect(fullPosix.filmstripCount).toBe(9);

    // Reject endSec <= startSec
    expect(() =>
      PremiereCaptureClipParamsSchema.parse({
        startSec: 5,
        endSec: 5,
      }),
    ).toThrow();
    expect(() =>
      PremiereCaptureClipParamsSchema.parse({
        startSec: 8,
        endSec: 4,
      }),
    ).toThrow();

    // Reject endSec - startSec > 30
    expect(() =>
      PremiereCaptureClipParamsSchema.parse({
        startSec: 1,
        endSec: 31.01,
      }),
    ).toThrow();

    // Reject durationSec <= 0 or > 30
    expect(() => PremiereCaptureClipParamsSchema.parse({ durationSec: 0 })).toThrow();
    expect(() => PremiereCaptureClipParamsSchema.parse({ durationSec: 30.1 })).toThrow();

    // Reject filmstripCount out of 2..9
    expect(() => PremiereCaptureClipParamsSchema.parse({ filmstripCount: 1 })).toThrow();
    expect(() => PremiereCaptureClipParamsSchema.parse({ filmstripCount: 10 })).toThrow();

    // Reject relative or non-.epr presetPath
    for (const badPreset of [
      "presets/MatchSource.epr",
      "C:/Presets/MatchSource.mp4",
      "/Library/Presets/MatchSource.sqpreset",
      "Match Source - High bitrate",
    ]) {
      expect(() =>
        PremiereCaptureClipParamsSchema.parse({
          presetPath: badPreset,
        }),
      ).toThrow();
    }

    // Reject unknown keys (.strict())
    expect(() =>
      PremiereCaptureClipParamsSchema.parse({
        unknownFlag: true,
      }),
    ).toThrow();
  });

  it("validates PremiereCaptureClipResultSchema for mp4 and filmstrip_fallback modes with .strict()", () => {
    const mp4Res = PremiereCaptureClipResultSchema.parse({
      sequenceName: "Main Edit",
      mode: "mp4",
      startSec: 0,
      endSec: 5,
      durationSec: 5,
      width: 1920,
      height: 1080,
      clipPath: "D:/Temp/preview.mp4",
      mimeType: "video/mp4",
      byteLength: 204800,
      filmstrip: SAMPLE_FILMSTRIP,
      qa: SAMPLE_QA,
    });
    expect(mp4Res.warnings).toEqual([]);
    expect(mp4Res.mode).toBe("mp4");

    const fallbackRes = PremiereCaptureClipResultSchema.parse({
      sequenceName: "Main Edit",
      mode: "filmstrip_fallback",
      startSec: 2,
      endSec: 7,
      durationSec: 5,
      width: 1920,
      height: 1080,
      clipPath: null,
      mimeType: "image/png",
      byteLength: 4096,
      filmstrip: SAMPLE_FILMSTRIP,
      warnings: ["AME preset unavailable; returned filmstrip fallback"],
    });
    expect(fallbackRes.clipPath).toBeNull();
    expect(fallbackRes.warnings).toHaveLength(1);

    expect(() =>
      PremiereCaptureClipResultSchema.parse({
        sequenceName: "Main Edit",
        mode: "mp4",
        startSec: 0,
        endSec: 5,
        durationSec: 5,
        width: 1920,
        height: 1080,
        clipPath: "D:/Temp/preview.mp4",
        mimeType: "video/mp4",
        byteLength: 204800,
        extra: "nope",
      }),
    ).toThrow();
  });
});

describe("@pulse/protocol M4 After Effects contracts", () => {
  it("exposes all 19 M4 AE_METHODS including ae.get_live_context and ae.capture_clip", () => {
    expect(Object.keys(AE_METHODS).length).toBeGreaterThanOrEqual(19);
    expect(AE_METHODS.GET_LIVE_CONTEXT).toBe("ae.get_live_context");
    expect(AE_METHODS.CAPTURE_CLIP).toBe("ae.capture_clip");
  });

  it("validates AeSelectedLayerRefSchema, AeGetLiveContextParamsSchema, and AeGetLiveContextResultSchema with .strict()", () => {
    const selectedLayer = AeSelectedLayerRefSchema.parse({
      index: 1,
      name: "Headline",
      layerType: "TextLayer",
    });
    expect(selectedLayer.index).toBe(1);

    expect(() =>
      AeSelectedLayerRefSchema.parse({
        index: 0,
        name: "Headline",
        layerType: "TextLayer",
      }),
    ).toThrow();
    expect(() =>
      AeSelectedLayerRefSchema.parse({
        index: 1,
        name: "Headline",
        layerType: "TextLayer",
        extra: true,
      }),
    ).toThrow();

    expect(AeGetLiveContextParamsSchema.parse({})).toEqual({});
    expect(AeGetLiveContextParamsSchema.parse({ compId: 7, compName: "Hero Intro" }).compId).toBe(
      7,
    );
    expect(() => AeGetLiveContextParamsSchema.parse({ compId: 0 })).toThrow();
    expect(() => AeGetLiveContextParamsSchema.parse({ bogus: 1 })).toThrow();

    const activeCtx = AeGetLiveContextResultSchema.parse({
      hasActiveComp: true,
      comp: SAMPLE_AE_COMP,
      projectPath: "D:/Projects/Launch.aep",
      playheadSec: 2.5,
      timecode: "00:00:02:15",
      workAreaStartSec: 0,
      workAreaDurationSec: 6,
      selectedLayers: [selectedLayer],
    });
    expect(activeCtx.selectedLayers).toHaveLength(1);

    const idleCtx = AeGetLiveContextResultSchema.parse({
      hasActiveComp: false,
      comp: null,
      playheadSec: null,
      timecode: null,
      workAreaStartSec: null,
      workAreaDurationSec: null,
    });
    expect(idleCtx.selectedLayers).toEqual([]);
    expect(idleCtx.hasActiveComp).toBe(false);

    expect(() =>
      AeGetLiveContextResultSchema.parse({
        hasActiveComp: false,
        comp: null,
        playheadSec: null,
        timecode: null,
        workAreaStartSec: null,
        workAreaDurationSec: null,
        unexpected: "value",
      }),
    ).toThrow();
  });

  it("validates AeCaptureClipParamsSchema defaults, bounds, range checks, and .strict()", () => {
    expect(AeCaptureClipParamsSchema.parse({})).toEqual({
      durationSec: 5,
      includeFilmstrip: true,
      filmstripCount: 6,
      allowFilmstripFallback: true,
      preferSoftwareFallback: true,
    });

    const full = AeCaptureClipParamsSchema.parse({
      compId: 7,
      compName: "Hero Intro",
      startSec: 0,
      endSec: 30,
      durationSec: 30,
      includeFilmstrip: false,
      filmstripCount: 2,
      allowFilmstripFallback: false,
      preferSoftwareFallback: false,
      outputPath: "D:/Exports/hero.mp4",
    });
    expect(full.preferSoftwareFallback).toBe(false);
    expect(full.filmstripCount).toBe(2);

    expect(AeCaptureClipParamsSchema.parse({ filmstripCount: 9 }).filmstripCount).toBe(9);

    // Reject endSec <= startSec
    expect(() => AeCaptureClipParamsSchema.parse({ startSec: 3, endSec: 3 })).toThrow();
    expect(() => AeCaptureClipParamsSchema.parse({ startSec: 5, endSec: 2 })).toThrow();

    // Reject endSec - startSec > 30
    expect(() => AeCaptureClipParamsSchema.parse({ startSec: 0, endSec: 30.5 })).toThrow();

    // Reject durationSec <= 0 or > 30
    expect(() => AeCaptureClipParamsSchema.parse({ durationSec: 0 })).toThrow();
    expect(() => AeCaptureClipParamsSchema.parse({ durationSec: 31 })).toThrow();

    // Reject filmstripCount out of 2..9
    expect(() => AeCaptureClipParamsSchema.parse({ filmstripCount: 1 })).toThrow();
    expect(() => AeCaptureClipParamsSchema.parse({ filmstripCount: 10 })).toThrow();

    // Reject unknown keys (.strict())
    expect(() => AeCaptureClipParamsSchema.parse({ unknownProp: 42 })).toThrow();
  });

  it("validates AeCaptureClipResultSchema with defaults and .strict()", () => {
    const mp4Res = AeCaptureClipResultSchema.parse({
      compName: "Hero Intro",
      mode: "mp4",
      startSec: 0,
      endSec: 5,
      durationSec: 5,
      width: 1920,
      height: 1080,
      clipPath: "D:/Temp/hero.mp4",
      mimeType: "video/mp4",
      byteLength: 512000,
      filmstrip: SAMPLE_FILMSTRIP,
      qa: SAMPLE_QA,
    });
    expect(mp4Res.usedSoftwareFallback).toBe(false);
    expect(mp4Res.warnings).toEqual([]);

    const fallbackRes = AeCaptureClipResultSchema.parse({
      compName: "Hero Intro",
      mode: "filmstrip_fallback",
      startSec: 1,
      endSec: 6,
      durationSec: 5,
      width: 1920,
      height: 1080,
      clipPath: null,
      mimeType: "image/png",
      byteLength: 4096,
      usedSoftwareFallback: true,
      filmstrip: SAMPLE_FILMSTRIP,
      warnings: ["aerender unavailable; returned filmstrip fallback"],
    });
    expect(fallbackRes.usedSoftwareFallback).toBe(true);
    expect(fallbackRes.clipPath).toBeNull();

    expect(() =>
      AeCaptureClipResultSchema.parse({
        compName: "Hero Intro",
        mode: "mp4",
        startSec: 0,
        endSec: 5,
        durationSec: 5,
        width: 1920,
        height: 1080,
        clipPath: "D:/Temp/hero.mp4",
        mimeType: "video/mp4",
        byteLength: 512000,
        unknownKey: true,
      }),
    ).toThrow();
  });
});
