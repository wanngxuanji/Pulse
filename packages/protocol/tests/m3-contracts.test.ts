import { describe, expect, it } from "vitest";
import {
  AE_METHODS,
  AeAddLayerParamsSchema,
  AeApplyEffectParamsSchema,
  AeApplyEffectResultSchema,
  AeBatchExecuteParamsSchema,
  AeBatchExecuteResultSchema,
  AeBatchStepSchema,
  AeCaptureFrameParamsSchema,
  AeCaptureFrameResultSchema,
  AeMaskAndMatteParamsSchema,
  AeMaskAndMatteResultSchema,
  AeModifyLayerParamsSchema,
  AeModifyLayerResultSchema,
  AeMotionReviewFindingSchema,
  AePrecomposeParamsSchema,
  AePrecomposeResultSchema,
  AeSetPropertyParamsSchema,
  AeSetPropertyResultSchema,
  AeStyleTextParamsSchema,
  AeStyleTextResultSchema,
  AeTextAnimateParamsSchema,
  AeTextAnimateResultSchema,
  PREMIERE_METHODS,
  PremiereAssetKindSchema,
  PremiereBatchExecuteParamsSchema,
  PremiereBatchExecuteResultSchema,
  PremiereBatchStepReceiptSchema,
  PremiereBatchStepSchema,
  PremiereClipComponentSchema,
  PremiereClipEffectParamSchema,
  PremiereGetLiveContextParamsSchema,
  PremiereGetLiveContextResultSchema,
  PremiereInspectClipEffectsParamsSchema,
  PremiereInspectClipEffectsResultSchema,
  PremiereInstalledAssetSchema,
  PremiereListInstalledAssetsParamsSchema,
  PremiereListInstalledAssetsResultSchema,
  PremiereMogrtControlSchema,
  PremierePlaceMogrtParamsSchema,
  PremierePlaceMogrtResultSchema,
  PremiereSelectedClipRefSchema,
  ProjectStyleTelemetrySchema,
  ReferenceBreakdownTelemetrySchema,
  SkillCatalogEntrySchema,
  SkillInstallResultSchema,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
} from "../src/index.js";

const SAMPLE_SEQUENCE = {
  sequenceId: "seq-001",
  name: "Main Edit",
  width: 1920,
  height: 1080,
  frameRate: 29.97,
  timebaseTicks: "8475667200",
  durationSec: 60,
  videoTrackCount: 3,
  audioTrackCount: 3,
};

const SAMPLE_PROVENANCE = {
  schemaVersion: 1 as const,
  path: "D:/Footage/reference.mp4",
  fingerprintSha256_64k: "a".repeat(64),
  sizeBytes: 1048576,
  mtimeMs: 1700000000000,
  durationSec: 45.5,
  fps: 30,
  timebase: { numerator: 1, denominator: 30 },
};

describe("@pulse/protocol M3 Premiere discovery/co-editor contracts", () => {
  it("exposes all 21 M3 PREMIERE_METHODS including the 5 M3 co-editor methods", () => {
    expect(Object.keys(PREMIERE_METHODS).length).toBeGreaterThanOrEqual(21);
    expect(PREMIERE_METHODS.LIST_INSTALLED_ASSETS).toBe("premiere.list_installed_assets");
    expect(PREMIERE_METHODS.INSPECT_CLIP_EFFECTS).toBe("premiere.inspect_clip_effects");
    expect(PREMIERE_METHODS.GET_LIVE_CONTEXT).toBe("premiere.get_live_context");
    expect(PREMIERE_METHODS.PLACE_MOGRT).toBe("premiere.place_mogrt");
    expect(PREMIERE_METHODS.BATCH_EXECUTE).toBe("premiere.batch_execute");
  });

  it("validates asset discovery schemas including MOGRT controls, readOnly presets, and warnings default", () => {
    for (const kind of [
      "video_effect",
      "audio_effect",
      "video_transition",
      "audio_transition",
      "mogrt",
      "lut",
      "preset",
    ] as const) {
      expect(PremiereAssetKindSchema.parse(kind)).toBe(kind);
    }
    expect(() => PremiereAssetKindSchema.parse("plugin")).toThrow();

    const control = PremiereMogrtControlSchema.parse({
      id: "ctrl-1",
      name: "Tiêu đề chính",
      controlType: "text",
      defaultValue: "Xin chào",
    });
    expect(control.controlType).toBe("text");

    const mogrtAsset = PremiereInstalledAssetSchema.parse({
      kind: "mogrt",
      name: "Lower Third Modern",
      path: "C:/Templates/LowerThird.mogrt",
      source: "filesystem",
      controls: [control],
    });
    expect(mogrtAsset.readOnly).toBe(false);
    expect(mogrtAsset.controls).toHaveLength(1);

    const presetAsset = PremiereInstalledAssetSchema.parse({
      kind: "preset",
      name: "Cinema Vignette",
      path: "C:/Presets/Effect Presets.prfpset",
      source: "filesystem",
      readOnly: true,
    });
    expect(presetAsset.readOnly).toBe(true);

    expect(() =>
      PremiereInstalledAssetSchema.parse({
        kind: "lut",
        name: "Rec709",
        extraUnknown: true,
      }),
    ).toThrow();

    const params = PremiereListInstalledAssetsParamsSchema.parse({
      kinds: ["mogrt", "lut"],
      search: "lower",
    });
    expect(params.includeMogrtControls).toBe(true);
    expect(() => PremiereListInstalledAssetsParamsSchema.parse({ kinds: [] })).toThrow();
    expect(() => PremiereListInstalledAssetsParamsSchema.parse({ extra: 1 })).toThrow();

    const result = PremiereListInstalledAssetsResultSchema.parse({
      assets: [mogrtAsset, presetAsset],
      totalCount: 2,
    });
    expect(result.warnings).toEqual([]);
    expect(() =>
      PremiereListInstalledAssetsResultSchema.parse({
        assets: [],
        totalCount: 0,
        extra: "nope",
      }),
    ).toThrow();
  });

  it("validates inspect_clip_effects params and result schemas with .strict()", () => {
    const params = PremiereInspectClipEffectsParamsSchema.parse({
      target: { mediaType: "video", trackIndex: 0, clipIndex: 1 },
    });
    expect(params.includePropertyValues).toBe(true);
    expect(() =>
      PremiereInspectClipEffectsParamsSchema.parse({
        target: { mediaType: "video", trackIndex: 0 },
      }),
    ).toThrow();
    expect(() =>
      PremiereInspectClipEffectsParamsSchema.parse({
        target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
        bogus: true,
      }),
    ).toThrow();

    const param = PremiereClipEffectParamSchema.parse({
      displayName: "Amount",
      value: 25,
    });
    expect(param.isTimeVarying).toBe(false);

    const comp = PremiereClipComponentSchema.parse({
      displayName: "Sharpen",
      matchName: "AE.ADBE Sharpen",
      properties: [param],
    });

    const result = PremiereInspectClipEffectsResultSchema.parse({
      sequenceId: "seq-001",
      clipName: "intro.mp4",
      mediaType: "video",
      trackIndex: 0,
      clipIndex: 1,
      components: [comp],
    });
    expect(result.warnings).toEqual([]);
    expect(result.components[0]?.properties[0]?.displayName).toBe("Amount");
    expect(() =>
      PremiereInspectClipEffectsResultSchema.parse({
        sequenceId: "seq-001",
        clipName: "intro.mp4",
        mediaType: "video",
        trackIndex: 0,
        clipIndex: 1,
        components: [],
        unknownField: 123,
      }),
    ).toThrow();
  });

  it("validates get_live_context params and result schemas with .strict()", () => {
    expect(PremiereGetLiveContextParamsSchema.parse({})).toEqual({
      includeEffects: true,
    });
    expect(() => PremiereGetLiveContextParamsSchema.parse({ bad: 1 })).toThrow();

    const selectedClip = PremiereSelectedClipRefSchema.parse({
      mediaType: "video",
      trackIndex: 0,
      clipIndex: 2,
      name: "broll.mp4",
      startSec: 10,
      endSec: 15,
      startTicks: "2540160000000",
      endTicks: "3810240000000",
    });
    expect(selectedClip.disabled).toBe(false);
    expect(selectedClip.effects).toEqual([]);

    const ctx = PremiereGetLiveContextResultSchema.parse({
      hasActiveSequence: true,
      sequence: SAMPLE_SEQUENCE,
      playheadSec: 12.5,
      playheadTicks: "3175200000000",
      timecode: "00:00:12:15",
      selectedVideoClips: [selectedClip],
      selectedAudioClips: [],
      undoStackIndex: 8,
    });
    expect(ctx.selectedVideoClips).toHaveLength(1);
    expect(() =>
      PremiereGetLiveContextResultSchema.parse({
        hasActiveSequence: false,
        sequence: null,
        playheadSec: 0,
        playheadTicks: "0",
        timecode: "00:00:00:00",
        extra: true,
      }),
    ).toThrow();
  });

  it("validates place_mogrt requiring .mogrt extension case-insensitively", () => {
    const validLower = PremierePlaceMogrtParamsSchema.parse({
      mogrtPath: "C:/Templates/Title.mogrt",
      timeSec: 4.0,
      textParams: { Title: "Hello World" },
    });
    expect(validLower.videoTrackOffset).toBe(0);
    expect(validLower.audioTrackOffset).toBe(0);

    const validUpper = PremierePlaceMogrtParamsSchema.parse({
      mogrtPath: "/Users/editor/Templates/LOWER_THIRD.MOGRT",
      timeSec: 0,
      videoTrackOffset: 1,
      params: { Scale: 110 },
    });
    expect(validUpper.videoTrackOffset).toBe(1);

    for (const badPath of [
      "C:/Templates/Title.mp4",
      "C:/Templates/Title.prfpset",
      "C:/Templates/mogrt",
      "",
    ]) {
      expect(() =>
        PremierePlaceMogrtParamsSchema.parse({
          mogrtPath: badPath,
          timeSec: 0,
        }),
      ).toThrow();
    }

    expect(() =>
      PremierePlaceMogrtParamsSchema.parse({
        mogrtPath: "C:/Templates/Title.mogrt",
        timeSec: 0,
        unknownKey: true,
      }),
    ).toThrow();

    const res = PremierePlaceMogrtResultSchema.parse({
      sequenceId: "seq-001",
      mogrtPath: "C:/Templates/Title.mogrt",
      videoTrackIndex: 1,
      clipIndex: 0,
      startSec: 4,
      endSec: 9,
      startTicks: "1016064000000",
      endTicks: "2286144000000",
      updatedParams: ["Title"],
      availableControls: ["Title", "Subtitle"],
    });
    expect(res.warnings).toEqual([]);
  });

  it("validates premiere batch_execute step bounds (1..50), defaults, and nested-batch rejection", () => {
    const step = PremiereBatchStepSchema.parse({
      id: "s1",
      method: "premiere.razor_timeline",
      params: { timeSec: 5 },
    });
    expect(step.method).toBe("premiere.razor_timeline");

    const batch = PremiereBatchExecuteParamsSchema.parse({
      steps: [step],
    });
    expect(batch.autoCheckpoint).toBe(false);
    expect(batch.stopOnError).toBe(true);

    // Reject empty steps
    expect(() => PremiereBatchExecuteParamsSchema.parse({ steps: [] })).toThrow();

    // Reject > 50 steps
    const steps51 = Array.from({ length: 51 }, (_, i) => ({
      method: "premiere.razor_timeline",
      params: { timeSec: i + 1 },
    }));
    expect(() => PremiereBatchExecuteParamsSchema.parse({ steps: steps51 })).toThrow();

    // Accept exactly 50 steps
    expect(
      PremiereBatchExecuteParamsSchema.parse({ steps: steps51.slice(0, 50) }).steps,
    ).toHaveLength(50);

    // Reject nested premiere.batch_execute
    expect(() =>
      PremiereBatchStepSchema.parse({
        method: "premiere.batch_execute",
        params: { steps: [] },
      }),
    ).toThrow();

    // Reject non-premiere method
    expect(() =>
      PremiereBatchStepSchema.parse({
        method: "ae.add_layer",
        params: {},
      }),
    ).toThrow();

    const receipt = PremiereBatchStepReceiptSchema.parse({
      index: 0,
      id: "s1",
      method: "premiere.razor_timeline",
      ok: true,
      result: { clipsCreated: 1 },
    });

    const result = PremiereBatchExecuteResultSchema.parse({
      sequenceId: "seq-001",
      ok: true,
      checkpointSequenceId: null,
      totalSteps: 1,
      completedSteps: 1,
      failedStepIndex: null,
      receipts: [receipt],
    });
    expect(result.warnings).toEqual([]);
  });
});

describe("@pulse/protocol M3 After Effects Pro Motion contracts", () => {
  it("exposes all 17 M3 AE_METHODS including the 6 M3 pro motion methods", () => {
    expect(Object.keys(AE_METHODS).length).toBeGreaterThanOrEqual(17);
    expect(AE_METHODS.MODIFY_LAYER).toBe("ae.modify_layer");
    expect(AE_METHODS.PRECOMPOSE).toBe("ae.precompose");
    expect(AE_METHODS.STYLE_TEXT).toBe("ae.style_text");
    expect(AE_METHODS.TEXT_ANIMATE).toBe("ae.text_animate");
    expect(AE_METHODS.MASK_AND_MATTE).toBe("ae.mask_and_matte");
    expect(AE_METHODS.BATCH_EXECUTE).toBe("ae.batch_execute");
  });

  it("upgrades AeAddLayerParamsSchema while preserving M1 backward compatibility", () => {
    // M1 backward-compatible payload
    const m1Text = AeAddLayerParamsSchema.parse({
      kind: "text",
      name: "Hero Title",
      text: "Pulse",
    });
    expect(m1Text.kind).toBe("text");

    // New M3 layer kinds and options
    const camera = AeAddLayerParamsSchema.parse({
      kind: "camera",
      name: "Main Cam",
      focalLength: 50,
      position: [960, 540, -1500],
      threeD: true,
    });
    expect(camera.focalLength).toBe(50);

    const light = AeAddLayerParamsSchema.parse({
      kind: "light",
      name: "Key Light",
      lightType: "spot",
      color: [1, 0.95, 0.9],
    });
    expect(light.lightType).toBe("spot");

    const precomp = AeAddLayerParamsSchema.parse({
      kind: "precomp",
      name: "Lower Third",
      sourceCompId: 12,
      inPoint: 1,
      outPoint: 6,
    });
    expect(precomp.sourceCompId).toBe(12);

    const footage = AeAddLayerParamsSchema.parse({
      kind: "footage",
      name: "Hero Clip",
      footagePath: "D:/Footage/hero.mp4",
    });
    expect(footage.footagePath).toBe("D:/Footage/hero.mp4");

    const boxText = AeAddLayerParamsSchema.parse({
      kind: "text",
      name: "Paragraph",
      text: "Hello box text",
      boxSize: [800, 300],
      textStyle: {
        font: "Inter-Bold",
        fontSize: 48,
        fillColor: [1, 1, 1],
        justification: "center",
      },
      anchorPoint: [0, 0],
    });
    expect(boxText.boxSize).toEqual([800, 300]);

    const shape = AeAddLayerParamsSchema.parse({
      kind: "shape",
      name: "Card BG",
      shapeSpec: {
        type: "rect",
        size: [600, 200],
        roundness: 24,
        fillColor: [0.1, 0.1, 0.15],
        strokeColor: [1, 1, 1],
        strokeWidth: 2,
      },
    });
    expect(shape.shapeSpec?.type).toBe("rect");
  });

  it("upgrades AeSetPropertyParamsSchema with numeric path indices, interp, springConfig, and expressionError", () => {
    const springParams = AeSetPropertyParamsSchema.parse({
      layerIndex: 1,
      propertyPath: [1, "ADBE Transform Group", "ADBE Position"],
      keyframes: [
        { time: 0, value: [960, 640] },
        { time: 0.4, value: [960, 540] },
      ],
      interp: "spring",
      springConfig: { stiffness: 220, damping: 16, mass: 1 },
    });
    expect(springParams.propertyPath[0]).toBe(1);
    expect(springParams.interp).toBe("spring");

    // Reject 0 or negative or float indices in propertyPath
    expect(() =>
      AeSetPropertyParamsSchema.parse({
        propertyPath: [0, "ADBE Opacity"],
        value: 50,
      }),
    ).toThrow();
    expect(() =>
      AeSetPropertyParamsSchema.parse({
        propertyPath: [-1, "ADBE Opacity"],
        value: 50,
      }),
    ).toThrow();
    expect(() =>
      AeSetPropertyParamsSchema.parse({
        propertyPath: [1.5, "ADBE Opacity"],
        value: 50,
      }),
    ).toThrow();
    expect(() =>
      AeSetPropertyParamsSchema.parse({
        propertyPath: [""],
        value: 50,
      }),
    ).toThrow();

    const res = AeSetPropertyResultSchema.parse({
      compName: "Main",
      layerIndex: 1,
      propertyPath: [1, "ADBE Transform Group", "ADBE Position"],
      applied: { valueSet: false, keyframesSet: 2, expressionSet: true },
      expressionError: null,
    });
    expect(res.expressionError).toBeNull();
  });

  it("upgrades AeApplyEffectParamsSchema for actions, inline params, and .ffx presets", () => {
    // M1 backward compat: add with matchName
    const m1Add = AeApplyEffectParamsSchema.parse({ matchName: "ADBE Glow2" });
    expect(m1Add.action).toBe("add");

    // Preset .ffx (case-insensitive)
    const presetAdd = AeApplyEffectParamsSchema.parse({
      layerIndex: 1,
      presetPath: "C:/Presets/FadeIn.FFX",
    });
    expect(presetAdd.action).toBe("add");

    // Reject non-.ffx presetPath
    expect(() =>
      AeApplyEffectParamsSchema.parse({
        layerIndex: 1,
        presetPath: "C:/Presets/FadeIn.cube",
      }),
    ).toThrow();

    // Non-add actions with effectIndex
    expect(
      AeApplyEffectParamsSchema.parse({
        layerIndex: 1,
        action: "remove",
        effectIndex: 2,
      }).action,
    ).toBe("remove");

    expect(
      AeApplyEffectParamsSchema.parse({
        layerIndex: 1,
        action: "set",
        effectIndex: 1,
        params: { Blurriness: 18 },
      }).params,
    ).toEqual({ Blurriness: 18 });

    // Reject set without params
    expect(() =>
      AeApplyEffectParamsSchema.parse({
        layerIndex: 1,
        action: "set",
        effectIndex: 1,
      }),
    ).toThrow();

    // Reject add with nothing identifying effect or preset
    expect(() => AeApplyEffectParamsSchema.parse({ layerIndex: 1 })).toThrow();

    // Reject remove without effectIndex / matchName / displayName
    expect(() => AeApplyEffectParamsSchema.parse({ layerIndex: 1, action: "remove" })).toThrow();

    const res = AeApplyEffectResultSchema.parse({
      compName: "Main",
      layerIndex: 1,
      effectName: "Glow",
      effectMatchName: "ADBE Glow2",
      effectIndex: 1,
      action: "add",
      paramsApplied: ["Glow Radius"],
    });
    expect(res.paramsApplied).toEqual(["Glow Radius"]);
  });

  it("upgrades AeCaptureFrameParamsSchema for contact-sheet mode and rejects times length > 9", () => {
    const sheet = AeCaptureFrameParamsSchema.parse({
      times: [0, 1, 2, 3],
      columns: 2,
    });
    expect(sheet.times).toEqual([0, 1, 2, 3]);
    expect(sheet.columns).toBe(2);

    // Reject empty times and > 9 times
    expect(() => AeCaptureFrameParamsSchema.parse({ times: [] })).toThrow();
    expect(() =>
      AeCaptureFrameParamsSchema.parse({ times: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] }),
    ).toThrow();

    // Reject invalid columns
    expect(() => AeCaptureFrameParamsSchema.parse({ times: [0, 1], columns: 0 })).toThrow();
    expect(() => AeCaptureFrameParamsSchema.parse({ times: [0, 1], columns: 5 })).toThrow();

    const res = AeCaptureFrameResultSchema.parse({
      mimeType: "image/png",
      base64: "iVBORw0KGgo=",
      width: 1920,
      height: 1080,
      time: 0,
      times: [0, 1, 2, 3],
      isContactSheet: true,
      compName: "Main",
      byteLength: 8,
    });
    expect(res.isContactSheet).toBe(true);
    expect(res.times).toHaveLength(4);
  });

  it("validates all 6 new AE Pro Motion schemas", () => {
    const mod = AeModifyLayerParamsSchema.parse({
      layerIndex: 1,
      blendMode: "screen",
      motionBlur: true,
      threeD: true,
      parentIndex: 2,
      separateDimensions: true,
      inPoint: 0,
      outPoint: 5,
    });
    expect(mod.action).toBe("update");
    expect(() =>
      AeModifyLayerParamsSchema.parse({ layerIndex: 1, inPoint: 5, outPoint: 5 }),
    ).toThrow();
    expect(() => AeModifyLayerParamsSchema.parse({ layerIndex: 1, action: "reorder" })).toThrow();
    expect(
      AeModifyLayerResultSchema.parse({
        compName: "Main",
        action: "update",
        updatedFields: ["blendMode", "motionBlur"],
      }).updatedFields,
    ).toHaveLength(2);

    const precompParams = AePrecomposeParamsSchema.parse({
      layerIndices: [1, 2],
      name: "Title Group",
    });
    expect(precompParams.moveAllAttributes).toBe(true);
    expect(() => AePrecomposeParamsSchema.parse({ layerIndices: [], name: "Empty" })).toThrow();
    expect(
      AePrecomposeResultSchema.parse({
        parentCompName: "Main",
        precomp: {
          id: 9,
          name: "Title Group",
          width: 1920,
          height: 1080,
          frameRate: 30,
          duration: 10,
          numLayers: 2,
        },
        precompLayer: {
          index: 1,
          name: "Title Group",
          layerType: "AVLayer",
          enabled: true,
          inPoint: 0,
          outPoint: 10,
          startTime: 0,
          effectMatchNames: [],
        },
        movedLayerCount: 2,
      }).movedLayerCount,
    ).toBe(2);

    const styleParams = AeStyleTextParamsSchema.parse({
      layerIndex: 1,
      font: "Inter-Bold",
      fontSize: 72,
      leading: 80,
      autoLeading: false,
      strokeColor: [0, 0, 0],
      strokeWidth: 4,
      applyStroke: true,
    });
    expect(styleParams.fontSize).toBe(72);
    expect(() => AeStyleTextParamsSchema.parse({ layerIndex: 1 })).toThrow();
    expect(
      AeStyleTextResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        layerName: "Headline",
        appliedProperties: ["font", "fontSize", "leading"],
      }).appliedProperties,
    ).toHaveLength(3);

    const animParams = AeTextAnimateParamsSchema.parse({
      layerIndex: 1,
      preset: "fade_up",
      basedOn: "words",
      clipToBoundsMask: true,
    });
    expect(animParams.selectorMode).toBe("range");
    expect(
      AeTextAnimateResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        layerName: "Headline",
        animatorName: "Fade Up",
        preset: "fade_up",
        basedOn: "words",
        clipMaskAdded: true,
      }).clipMaskAdded,
    ).toBe(true);

    const maskParams = AeMaskAndMatteParamsSchema.parse({
      layerIndex: 1,
      mask: {
        shape: { type: "rect", left: 100, top: 100, width: 500, height: 200 },
        feather: [12, 12],
      },
      trackMatte: { type: "alpha", matteLayerIndex: 2 },
    });
    expect(maskParams.mask?.mode).toBe("add");
    expect(() => AeMaskAndMatteParamsSchema.parse({ layerIndex: 1 })).toThrow();
    expect(
      AeMaskAndMatteResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        layerName: "Footage",
        maskIndex: 1,
        maskName: "Mask 1",
        trackMatteType: "alpha",
        matteLayerIndex: 2,
      }).trackMatteType,
    ).toBe("alpha");

    const finding = AeMotionReviewFindingSchema.parse({
      code: "linear_only_keyframes",
      severity: "warning",
      layerIndex: 1,
      layerName: "Headline",
      message: "Position keyframes use linear interpolation only",
    });

    const step = AeBatchStepSchema.parse({
      id: "bg",
      method: "ae.add_layer",
      params: { kind: "solid", name: "BG" },
    });
    const batch = AeBatchExecuteParamsSchema.parse({
      steps: [step],
      reviewMotion: true,
    });
    expect(batch.undoGroupName).toBe("Pulse: batch");
    expect(batch.stopOnError).toBe(true);

    expect(() => AeBatchExecuteParamsSchema.parse({ steps: [] })).toThrow();
    expect(() =>
      AeBatchExecuteParamsSchema.parse({
        steps: Array.from({ length: 51 }, () => ({ method: "ae.add_layer", params: {} })),
      }),
    ).toThrow();
    expect(() => AeBatchStepSchema.parse({ method: "ae.batch_execute", params: {} })).toThrow();

    const batchRes = AeBatchExecuteResultSchema.parse({
      ok: true,
      undoGroupName: "Pulse: batch",
      totalSteps: 1,
      completedSteps: 1,
      failedStepIndex: null,
      receipts: [{ index: 0, id: "bg", method: "ae.add_layer", ok: true }],
      reviewFindings: [finding],
    });
    expect(batchRes.reviewFindings).toHaveLength(1);
  });
});

describe("@pulse/protocol M3 Skills & Learning contracts", () => {
  it("validates SkillTargetAgent, SkillInstallScope, SkillCatalogEntry, and SkillInstallResult with .strict()", () => {
    for (const agent of ["claude", "antigravity", "codex"] as const) {
      expect(SkillTargetAgentSchema.parse(agent)).toBe(agent);
    }
    expect(() => SkillTargetAgentSchema.parse("cursor")).toThrow();

    expect(SkillInstallScopeSchema.parse("project")).toBe("project");
    expect(SkillInstallScopeSchema.parse("user")).toBe("user");
    expect(() => SkillInstallScopeSchema.parse("global")).toThrow();

    const entry = SkillCatalogEntrySchema.parse({
      name: "pulse-premiere-coeditor",
      description: "Realtime co-editing workflow for Adobe Premiere Pro 2025",
      license: "MIT",
      sourceDir: "D:/Code Project/Pulse/.agents/skills/pulse-premiere-coeditor",
      skillFilePath: "D:/Code Project/Pulse/.agents/skills/pulse-premiere-coeditor/SKILL.md",
      isPulseNative: true,
    });
    expect(entry.tags).toEqual([]);
    expect(() =>
      SkillCatalogEntrySchema.parse({
        ...entry,
        unexpected: true,
      }),
    ).toThrow();

    const installRes = SkillInstallResultSchema.parse({
      scope: "project",
      results: [
        {
          target: "claude",
          scope: "project",
          destinationDir: "D:/MyProject/.claude/skills",
          installedSkills: ["pulse-premiere-coeditor"],
        },
      ],
    });
    expect(installRes.dryRun).toBe(false);
    expect(installRes.warnings).toEqual([]);
    expect(installRes.results[0]?.skippedSkills).toEqual([]);
    expect(() =>
      SkillInstallResultSchema.parse({
        ...installRes,
        unknownKey: "nope",
      }),
    ).toThrow();
  });

  it("validates ProjectStyleTelemetrySchema and ReferenceBreakdownTelemetrySchema with .strict()", () => {
    const prStyle = ProjectStyleTelemetrySchema.parse({
      app: "premiere",
      projectName: "Launch.prproj",
      resolution: { width: 1920, height: 1080, frameRate: 29.97 },
      durationSec: 120,
      pacing: {
        clipCount: 40,
        averageShotLengthSec: 3.0,
        cutsPerMinute: 20,
        markerCount: 6,
        markersPerMinute: 3,
      },
      tracks: { videoTrackCount: 3, audioTrackCount: 4 },
      effectFrequencies: [{ name: "Lumetri Color", count: 12 }],
    });
    expect(prStyle.schemaVersion).toBe(1);
    expect(prStyle.warnings).toEqual([]);

    const aeStyle = ProjectStyleTelemetrySchema.parse({
      app: "ae",
      projectName: "TitlePack.aep",
      durationSec: 15,
      composition: {
        compCount: 3,
        layerCount: 18,
        layerTypes: { TextLayer: 6, ShapeLayer: 8, AVLayer: 4 },
        expressionCount: 5,
        keyframedPropertyCount: 22,
      },
      effectFrequencies: [{ name: "Glow", matchName: "ADBE Glow2", count: 4 }],
    });
    expect(aeStyle.composition?.expressionCount).toBe(5);
    expect(() =>
      ProjectStyleTelemetrySchema.parse({
        ...aeStyle,
        unknownField: 1,
      }),
    ).toThrow();

    const refBreakdown = ReferenceBreakdownTelemetrySchema.parse({
      provenance: SAMPLE_PROVENANCE,
      formatName: "mov,mp4,m4a,3gp,3g2,mj2",
      width: 1920,
      height: 1080,
      hasVideo: true,
      hasAudio: true,
      scenes: {
        cutCount: 14,
        shotCount: 15,
        averageShotLengthSec: 3.03,
        cutsPerMinute: 18.46,
        cutTimestampsSec: [2.5, 5.1],
      },
      rhythm: {
        bpm: 124,
        beatsPerBar: 4,
        beatCount: 94,
        offsetSec: 0.12,
      },
      loudness: {
        integratedLufs: -14.2,
        truePeakDbtp: -1.1,
        loudnessRangeLu: 5.4,
        isClipping: false,
        blackLeadSec: 0,
      },
    });
    expect(refBreakdown.schemaVersion).toBe(1);
    expect(refBreakdown.warnings).toEqual([]);

    // Reject invalid provenance fingerprint
    expect(() =>
      ReferenceBreakdownTelemetrySchema.parse({
        ...refBreakdown,
        provenance: { ...SAMPLE_PROVENANCE, fingerprintSha256_64k: "not-a-sha256" },
      }),
    ).toThrow();

    // Reject unknown field (.strict())
    expect(() =>
      ReferenceBreakdownTelemetrySchema.parse({
        ...refBreakdown,
        extra: "bad",
      }),
    ).toThrow();
  });
});
