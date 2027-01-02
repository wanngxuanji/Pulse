import { describe, expect, it } from "vitest";
import {
  AE_METHODS,
  AeAddLayerParamsSchema,
  AeAddLayerResultSchema,
  AeApplyEffectParamsSchema,
  AeApplyEffectResultSchema,
  AeCaptureFrameParamsSchema,
  AeCaptureFrameResultSchema,
  AeCompDetailResultSchema,
  AeCompSummarySchema,
  AeCreateCompParamsSchema,
  AeCreateCompResultSchema,
  AeEffectInfoSchema,
  AeEssentialGraphicsControllerSchema,
  AeEssentialGraphicsParamsSchema,
  AeEssentialGraphicsPropertyInputSchema,
  AeEssentialGraphicsResultSchema,
  AeFontInfoSchema,
  AeGetCompDetailParamsSchema,
  AeGetLayerPropertiesParamsSchema,
  AeGetLiveContextResultSchema,
  AeHealthCheckResultSchema,
  AeKeyframeInputSchema,
  AeKeyframeInterpNameSchema,
  AeLayerPropertiesResultSchema,
  AeLayerStyleNameSchema,
  AeLayerSummarySchema,
  AeLayoutActionSchema,
  AeLayoutAlignTargetSchema,
  AeLayoutAnchorPresetSchema,
  AeLayoutDistributeAxisSchema,
  AeLayoutDistributeModeSchema,
  AeLayoutLayerBoundsSchema,
  AeLayoutParamsSchema,
  AeLayoutRectSchema,
  AeLayoutReferenceSchema,
  AeLayoutResultSchema,
  AeLayoutScaleLayersModeSchema,
  AeLayoutUpdatedLayerSchema,
  AeListEffectsParamsSchema,
  AeListEffectsResultSchema,
  AeListFontsParamsSchema,
  AeListFontsResultSchema,
  AeModifyLayerParamsSchema,
  AeModifyLayerResultSchema,
  AeMotionReviewFindingSchema,
  AeProjectStateSchema,
  AePropertyKeyframeSchema,
  AePropertyNodeSchema,
  AeRenderOverlayParamsSchema,
  AeRenderOverlayResultSchema,
  AeCompTimeSampleSchema,
  AeSampleCompParamsSchema,
  AeSampleCompResultSchema,
  AeSampledLayerSchema,
  AeSampledPropertySchema,
  AeCameraEaseSchema,
  AeCameraHandheldSchema,
  AeCameraMoveTypeSchema,
  AeCameraTypeSchema,
  AeCameraWaypointSchema,
  AeComp3dRendererSchema,
  AeLightFalloffSchema,
  AeScene3dActionSchema,
  AeScene3dParamsSchema,
  AeScene3dResultSchema,
  AeSetPropertyParamsSchema,
  AeSetPropertyResultSchema,
  AeShapeFillStyleSchema,
  AeShapeGroupInputSchema,
  AeShapeGroupTransformSchema,
  AeShapeOperatorSpecSchema,
  AeShapeOperatorTypeSchema,
  AeShapeOpsActionSchema,
  AeShapeOpsParamsSchema,
  AeShapeOpsResultSchema,
  AeShapePathPrimitiveSchema,
  AeShapeStrokeStyleSchema,
  AeShapeValueSchema,
  AeStrokeLineCapSchema,
  AeStrokeLineJoinSchema,
  AeStyleTextParamsSchema,
  AeStyleTextResultSchema,
  AeTextAnimateParamsSchema,
  AeTextCharacterRangeStyleSchema,
  AeTextDocumentSummarySchema,
  AeUndoLastResultSchema,
  AeVec3Schema,
  ApprovalDecisionSchema,
  ApprovalRequestSchema,
  type AeCameraEase,
  type AeCameraMoveType,
  type AeCameraType,
  type AeComp3dRenderer,
  type AeCompTimeSample,
  type AeEssentialGraphicsController,
  type AeEssentialGraphicsParams,
  type AeEssentialGraphicsPropertyInput,
  type AeEssentialGraphicsResult,
  type AeFontInfo,
  type AeKeyframeInterpName,
  type AeLayerStyleName,
  type AeLayoutAction,
  type AeLayoutParams,
  type AeLayoutResult,
  type AeLightFalloff,
  type AeListFontsParams,
  type AeListFontsResult,
  type AeMotionReviewFinding,
  type AePropertyKeyframe,
  type AePropertyNode,
  type AeSampleCompParams,
  type AeSampleCompResult,
  type AeSampledLayer,
  type AeSampledProperty,
  type AeScene3dAction,
  type AeScene3dParams,
  type AeScene3dResult,
  type AeShapeOperatorType,
  type AeShapeOpsAction,
  type AeShapeOpsParams,
  type AeShapeOpsResult,
  type AeShapeValue,
  type AeTextCharacterRangeStyle,
  type AeTextDocumentSummary,
} from "../src/index.js";

describe("@pulse/protocol AE domain and approval schemas", () => {
  describe("AE_METHODS", () => {
    it("exposes all 11 M1 After Effects RPC method constants", () => {
      expect(AE_METHODS).toMatchObject({
        HEALTH_CHECK: "ae.health_check",
        GET_PROJECT_STATE: "ae.get_project_state",
        LIST_EFFECTS: "ae.list_effects",
        GET_COMP_DETAIL: "ae.get_comp_detail",
        GET_LAYER_PROPERTIES: "ae.get_layer_properties",
        CREATE_COMP: "ae.create_comp",
        ADD_LAYER: "ae.add_layer",
        APPLY_EFFECT: "ae.apply_effect",
        SET_PROPERTY: "ae.set_property",
        UNDO_LAST: "ae.undo_last",
        CAPTURE_FRAME: "ae.capture_frame",
      });
    });
  });

  describe("Core AE schemas", () => {
    it("validates AeEffectInfoSchema and rejects missing required fields", () => {
      const effect = AeEffectInfoSchema.parse({
        displayName: "Gaussian Blur",
        matchName: "ADBE Gaussian Blur 2",
        category: "Blur & Sharpen",
        version: "1.0",
        isThirdParty: false,
      });
      expect(effect.isThirdParty).toBe(false);

      expect(() =>
        AeEffectInfoSchema.parse({
          displayName: "",
          matchName: "ADBE Glow2",
          category: "Stylize",
          version: "1.0",
          isThirdParty: false,
        }),
      ).toThrow();
    });

    it("validates recursive AePropertyNodeSchema trees and rejects invalid numKeys", () => {
      const tree: AePropertyNode = {
        name: "Transform",
        matchName: "ADBE Transform Group",
        propertyValueType: "NO_VALUE",
        value: null,
        numKeys: 0,
        expressionEnabled: false,
        children: [
          {
            name: "Opacity",
            matchName: "ADBE Opacity",
            propertyValueType: "OneD",
            value: 100,
            numKeys: 2,
            expressionEnabled: true,
            expression: "time * 10",
            minValue: 0,
            maxValue: 100,
          },
          {
            name: "Nested Group",
            matchName: "ADBE Group",
            propertyValueType: "NO_VALUE",
            value: null,
            numKeys: 0,
            expressionEnabled: false,
            children: [
              {
                name: "Position",
                matchName: "ADBE Position",
                propertyValueType: "ThreeD_SPATIAL",
                value: [960, 540, 0],
                numKeys: 0,
                expressionEnabled: false,
              },
            ],
          },
        ],
      };

      const parsed = AePropertyNodeSchema.parse(tree);
      expect(parsed.children?.[1]?.children?.[0]?.matchName).toBe("ADBE Position");

      expect(() =>
        AePropertyNodeSchema.parse({
          name: "Opacity",
          matchName: "ADBE Opacity",
          propertyValueType: "OneD",
          value: 50,
          numKeys: -1,
          expressionEnabled: false,
        }),
      ).toThrow();
    });

    it("validates comp, layer, and project state schemas", () => {
      const comp = AeCompSummarySchema.parse({
        id: 1,
        name: "Main",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 10,
        numLayers: 2,
      });

      const layer = AeLayerSummarySchema.parse({
        index: 1,
        name: "Title",
        layerType: "TextLayer",
        enabled: true,
        inPoint: 0,
        outPoint: 5,
        startTime: 0,
        parentIndex: null,
        effectMatchNames: ["ADBE Glow2"],
      });
      expect(layer.effectMatchNames).toEqual(["ADBE Glow2"]);

      const project = AeProjectStateSchema.parse({
        projectName: "Demo.aep",
        projectPath: "D:/Projects/Demo.aep",
        numItems: 4,
        activeComp: comp,
        comps: [comp],
      });
      expect(project.activeComp?.name).toBe("Main");
    });
  });

  describe("AE method param and result schemas", () => {
    it("applies AeCaptureFrameParamsSchema defaults and rejects out-of-range scale", () => {
      const defaults = AeCaptureFrameParamsSchema.parse({});
      expect(defaults.scale).toBe(0.5);
      expect(defaults.format).toBe("png");
      expect(defaults.quality).toBe(80);

      expect(AeCaptureFrameParamsSchema.parse({ scale: 1, format: "jpeg", quality: 100 })).toEqual({
        scale: 1,
        format: "jpeg",
        quality: 100,
      });

      expect(() => AeCaptureFrameParamsSchema.parse({ scale: 0 })).toThrow();
      expect(() => AeCaptureFrameParamsSchema.parse({ scale: -0.25 })).toThrow();
      expect(() => AeCaptureFrameParamsSchema.parse({ scale: 1.01 })).toThrow();
      expect(() => AeCaptureFrameParamsSchema.parse({ quality: 0 })).toThrow();
      expect(() => AeCaptureFrameParamsSchema.parse({ quality: 101 })).toThrow();

      const frameResult = AeCaptureFrameResultSchema.parse({
        mimeType: "image/png",
        base64: "iVBORw0KGgo=",
        width: 960,
        height: 540,
        time: 1.5,
        compName: "Main",
        byteLength: 8,
      });
      expect(frameResult.mimeType).toBe("image/png");
    });

    it("rejects AeApplyEffectParamsSchema when neither matchName nor displayName is provided", () => {
      expect(() => AeApplyEffectParamsSchema.parse({ layerIndex: 1 })).toThrow();
      expect(AeApplyEffectParamsSchema.parse({ matchName: "ADBE Glow2" }).matchName).toBe(
        "ADBE Glow2",
      );
      expect(AeApplyEffectParamsSchema.parse({ displayName: "Glow" }).displayName).toBe("Glow");

      const result = AeApplyEffectResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        effectName: "Glow",
        effectMatchName: "ADBE Glow2",
        effectIndex: 1,
      });
      expect(result.effectIndex).toBe(1);
    });

    it("validates AeSetPropertyParamsSchema, keyframes, and result schema", () => {
      const kf = AeKeyframeInputSchema.parse({
        time: 0,
        value: 0,
        easeIn: { speed: 0, influence: 33.3 },
        easeOut: { speed: 1, influence: 66.6 },
      });
      expect(kf.time).toBe(0);

      const params = AeSetPropertyParamsSchema.parse({
        compName: "Main",
        layerIndex: 1,
        propertyPath: ["Transform", "Opacity"],
        value: 75,
        keyframes: [kf],
        expression: null,
      });
      expect(params.propertyPath).toEqual(["Transform", "Opacity"]);
      expect(params.expression).toBeNull();

      expect(() =>
        AeSetPropertyParamsSchema.parse({
          propertyPath: [],
          value: 10,
        }),
      ).toThrow();

      const result = AeSetPropertyResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        propertyPath: ["Transform", "Opacity"],
        applied: {
          valueSet: true,
          keyframesSet: 1,
          expressionSet: true,
        },
      });
      expect(result.applied.keyframesSet).toBe(1);

      // Keyframe input must explicitly include 'value'
      expect(() => AeKeyframeInputSchema.parse({ time: 0 })).toThrow();
      expect(AeKeyframeInputSchema.parse({ time: 0, value: null }).value).toBeNull();

      // KeyframeEase influence must be in [0.1, 100]
      expect(
        AeKeyframeInputSchema.parse({
          time: 0,
          value: 10,
          easeIn: { speed: 0, influence: 0.1 },
          easeOut: { speed: 0, influence: 100 },
        }).easeIn?.influence,
      ).toBe(0.1);
      expect(() =>
        AeKeyframeInputSchema.parse({
          time: 0,
          value: 10,
          easeIn: { speed: 0, influence: 0 },
        }),
      ).toThrow();
      expect(() =>
        AeKeyframeInputSchema.parse({
          time: 0,
          value: 10,
          easeOut: { speed: 0, influence: 100.1 },
        }),
      ).toThrow();

      // AeSetPropertyParamsSchema must include at least one of value, keyframes, or expression
      expect(() =>
        AeSetPropertyParamsSchema.parse({
          propertyPath: ["Transform", "Opacity"],
        }),
      ).toThrow();
      expect(
        AeSetPropertyParamsSchema.parse({
          propertyPath: ["Transform", "Opacity"],
          expression: null,
        }).expression,
      ).toBeNull();
    });

    it("validates remaining AE param and result schemas with defaults", () => {
      expect(
        AeHealthCheckResultSchema.parse({
          ok: true,
          appVersion: "25.0.0",
          scriptingWriteFilesEnabled: true,
          hasActiveProject: true,
          activeCompName: "Main",
        }).ok,
      ).toBe(true);

      expect(AeListEffectsParamsSchema.parse({ includeBuiltIn: true, search: "blur" }).search).toBe(
        "blur",
      );
      expect(AeListEffectsResultSchema.parse({ effects: [], totalCount: 0 }).totalCount).toBe(0);

      expect(AeGetCompDetailParamsSchema.parse({})).toEqual({ offset: 0, limit: 50 });
      expect(() => AeGetCompDetailParamsSchema.parse({ limit: 201 })).toThrow();
      expect(
        AeCompDetailResultSchema.parse({
          comp: {
            id: 1,
            name: "Main",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 0,
          },
          layers: [],
          totalLayers: 0,
          nextOffset: null,
        }).nextOffset,
      ).toBeNull();

      expect(AeGetLayerPropertiesParamsSchema.parse({})).toEqual({
        maxDepth: 4,
        includeVectorMaterials: false,
        includeKeyframes: false,
        includeShapePaths: false,
        nonDefaultOnly: false,
        maxKeyframesPerProperty: 50,
      });
      expect(AeGetLayerPropertiesParamsSchema.parse({ maxDepth: 12 }).maxDepth).toBe(12);
      expect(() => AeGetLayerPropertiesParamsSchema.parse({ maxDepth: 13 })).toThrow();
      expect(
        AeLayerPropertiesResultSchema.parse({
          compName: "Main",
          layerIndex: 1,
          layerName: "BG",
          properties: [],
        }).layerName,
      ).toBe("BG");

      expect(AeCreateCompParamsSchema.parse({ name: "Intro" })).toEqual({
        name: "Intro",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 10,
        pixelAspect: 1,
        openInViewer: true,
      });
      expect(
        AeCreateCompResultSchema.parse({
          comp: {
            id: 2,
            name: "Intro",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 0,
          },
        }).comp.id,
      ).toBe(2);

      const addLayer = AeAddLayerParamsSchema.parse({
        kind: "solid",
        name: "BG",
        color: [0, 0.5, 1],
      });
      expect(addLayer.color).toEqual([0, 0.5, 1]);
      expect(() =>
        AeAddLayerParamsSchema.parse({
          kind: "solid",
          name: "BG",
          color: [0, 1.2, 0],
        }),
      ).toThrow();
      expect(
        AeAddLayerResultSchema.parse({
          compName: "Intro",
          layer: {
            index: 1,
            name: "BG",
            layerType: "AVLayer",
            enabled: true,
            inPoint: 0,
            outPoint: 10,
            startTime: 0,
            effectMatchNames: [],
          },
        }).compName,
      ).toBe("Intro");

      expect(AeUndoLastResultSchema.parse({ undone: true, message: "Undone" }).undone).toBe(true);
    });
  });

  describe("Approval schemas", () => {
    it("validates ApprovalDecisionSchema and ApprovalRequestSchema", () => {
      expect(ApprovalDecisionSchema.parse("approve")).toBe("approve");
      expect(ApprovalDecisionSchema.parse("approve_5m")).toBe("approve_5m");
      expect(ApprovalDecisionSchema.parse("reject")).toBe("reject");
      expect(() => ApprovalDecisionSchema.parse("allow_forever")).toThrow();

      const req = ApprovalRequestSchema.parse({
        requestId: "req-42",
        clientId: "claude-code",
        method: "ae.apply_effect",
        tier: "mutate",
        summary: "Apply Glow to layer 1",
        paramsPreview: '{"layerIndex":1}',
        requestedAt: 1700000000000,
      });
      expect(req.tier).toBe("mutate");

      expect(() =>
        ApprovalRequestSchema.parse({
          requestId: "req-43",
          clientId: "../evil",
          method: "ae.apply_effect",
          tier: "mutate",
          summary: "Bad client",
          paramsPreview: "{}",
          requestedAt: 1700000000000,
        }),
      ).toThrow();
    });
  });

  describe("v1.3 AE contract extensions (EGP, MOGRT overlay, audioEnabled, vector materials, text units)", () => {
    it("exposes ESSENTIAL_GRAPHICS in AE_METHODS", () => {
      expect(AE_METHODS.ESSENTIAL_GRAPHICS).toBe("ae.essential_graphics");
      expect(AE_METHODS.LAYOUT).toBe("ae.layout");
      expect(AE_METHODS.SHAPE_OPS).toBe("ae.shape_ops");
      expect(AE_METHODS.SCENE_3D).toBe("ae.scene_3d");
      expect(AE_METHODS.LIST_FONTS).toBe("ae.list_fonts");
      expect(AE_METHODS.SAMPLE_COMP).toBe("ae.sample_comp");
      expect(Object.keys(AE_METHODS)).toHaveLength(27);
    });

    it("validates AeEssentialGraphicsPropertyInputSchema rules, defaults, NUL rejection, and .strict()", () => {
      const propInput: AeEssentialGraphicsPropertyInput =
        AeEssentialGraphicsPropertyInputSchema.parse({
          layerIndex: 1,
          propertyPath: ["Text", "Source Text"],
          controllerName: "  Main Title  ",
        });
      expect(propInput.mediaReplacement).toBe(false);
      expect(propInput.controllerName).toBe("Main Title");

      const byName = AeEssentialGraphicsPropertyInputSchema.parse({
        layerName: "  Hero Photo  ",
        mediaReplacement: true,
      });
      expect(byName.layerName).toBe("Hero Photo");
      expect(byName.mediaReplacement).toBe(true);
      expect(byName.propertyPath).toBeUndefined();

      // Missing both layerIndex and layerName -> rejected
      expect(
        AeEssentialGraphicsPropertyInputSchema.safeParse({
          propertyPath: ["Transform", "Opacity"],
        }).success,
      ).toBe(false);

      // Missing propertyPath when mediaReplacement !== true -> rejected on propertyPath
      const missingPath = AeEssentialGraphicsPropertyInputSchema.safeParse({
        layerIndex: 1,
      });
      expect(missingPath.success).toBe(false);
      if (!missingPath.success) {
        expect(missingPath.error.issues[0]?.path).toEqual(["propertyPath"]);
      }

      // Empty propertyPath -> rejected
      expect(() =>
        AeEssentialGraphicsPropertyInputSchema.parse({
          layerIndex: 1,
          propertyPath: [],
        }),
      ).toThrow();

      // NUL byte rejection on layerName, controllerName, and propertyPath string segments
      const nulLayer = AeEssentialGraphicsPropertyInputSchema.safeParse({
        layerName: "Hero\0Layer",
        mediaReplacement: true,
      });
      expect(nulLayer.success).toBe(false);
      if (!nulLayer.success) {
        expect(nulLayer.error.issues[0]?.path).toEqual(["layerName"]);
      }

      const nulCtrl = AeEssentialGraphicsPropertyInputSchema.safeParse({
        layerIndex: 1,
        propertyPath: ["Transform", "Opacity"],
        controllerName: "Bad\0Ctrl",
      });
      expect(nulCtrl.success).toBe(false);
      if (!nulCtrl.success) {
        expect(nulCtrl.error.issues[0]?.path).toEqual(["controllerName"]);
      }

      const nulPathSeg = AeEssentialGraphicsPropertyInputSchema.safeParse({
        layerIndex: 1,
        propertyPath: ["Transform", "Opac\0ity"],
      });
      expect(nulPathSeg.success).toBe(false);
      if (!nulPathSeg.success) {
        expect(nulPathSeg.error.issues[0]?.path).toEqual(["propertyPath", 1]);
      }

      // Extra keys rejected (.strict())
      expect(() =>
        AeEssentialGraphicsPropertyInputSchema.parse({
          layerIndex: 1,
          mediaReplacement: true,
          extra: true,
        }),
      ).toThrow();
    });

    it("validates AeEssentialGraphicsParamsSchema actions, required fields, templateName traversal/NUL, and .strict()", () => {
      const defaults: AeEssentialGraphicsParams = AeEssentialGraphicsParamsSchema.parse({});
      expect(defaults).toEqual({ action: "list" });

      const addProps = AeEssentialGraphicsParamsSchema.parse({
        compName: "Lower Third",
        action: "add_properties",
        properties: [{ layerIndex: 1, propertyPath: ["Text", "Source Text"] }],
      });
      expect(addProps.action).toBe("add_properties");
      expect(addProps.properties).toHaveLength(1);

      const rename = AeEssentialGraphicsParamsSchema.parse({
        compId: 2,
        action: "rename_controller",
        controllerIndex: 1,
        newName: "  Subtitle  ",
      });
      expect(rename.newName).toBe("Subtitle");

      const setName = AeEssentialGraphicsParamsSchema.parse({
        action: "set_template_name",
        templateName: "  Pulse Lower Third  ",
      });
      expect(setName.templateName).toBe("Pulse Lower Third");

      // Action-specific required fields
      const missingProps = AeEssentialGraphicsParamsSchema.safeParse({
        action: "add_properties",
      });
      expect(missingProps.success).toBe(false);
      if (!missingProps.success) {
        expect(missingProps.error.issues[0]?.path).toEqual(["properties"]);
      }

      const missingRenameIndex = AeEssentialGraphicsParamsSchema.safeParse({
        action: "rename_controller",
        newName: "Title",
      });
      expect(missingRenameIndex.success).toBe(false);
      if (!missingRenameIndex.success) {
        expect(missingRenameIndex.error.issues[0]?.path).toEqual(["controllerIndex"]);
      }

      const missingRenameName = AeEssentialGraphicsParamsSchema.safeParse({
        action: "rename_controller",
        controllerIndex: 1,
      });
      expect(missingRenameName.success).toBe(false);
      if (!missingRenameName.success) {
        expect(missingRenameName.error.issues[0]?.path).toEqual(["newName"]);
      }

      const missingTemplate = AeEssentialGraphicsParamsSchema.safeParse({
        action: "set_template_name",
      });
      expect(missingTemplate.success).toBe(false);
      if (!missingTemplate.success) {
        expect(missingTemplate.error.issues[0]?.path).toEqual(["templateName"]);
      }

      // Reject NUL bytes and path traversal / separators in templateName
      for (const badTemplate of ["bad\0name", "dir/name", "dir\\name", "..", "../escape", "a..b"]) {
        const res = AeEssentialGraphicsParamsSchema.safeParse({
          action: "set_template_name",
          templateName: badTemplate,
        });
        expect(res.success).toBe(false);
        if (!res.success) {
          expect(res.error.issues[0]?.path).toEqual(["templateName"]);
        }
      }

      // Reject NUL in compName and newName
      const nulComp = AeEssentialGraphicsParamsSchema.safeParse({
        compName: "Comp\0A",
      });
      expect(nulComp.success).toBe(false);
      if (!nulComp.success) {
        expect(nulComp.error.issues[0]?.path).toEqual(["compName"]);
      }

      const nulNewName = AeEssentialGraphicsParamsSchema.safeParse({
        action: "rename_controller",
        controllerIndex: 1,
        newName: "Name\0B",
      });
      expect(nulNewName.success).toBe(false);
      if (!nulNewName.success) {
        expect(nulNewName.error.issues[0]?.path).toEqual(["newName"]);
      }

      // Extra keys rejected (.strict())
      expect(() => AeEssentialGraphicsParamsSchema.parse({ action: "list", extra: 1 })).toThrow();
    });

    it("validates AeEssentialGraphicsControllerSchema and AeEssentialGraphicsResultSchema", () => {
      const controller: AeEssentialGraphicsController = AeEssentialGraphicsControllerSchema.parse({
        index: 1,
        name: "Headline Text",
      });
      expect(controller.index).toBe(1);
      expect(() => AeEssentialGraphicsControllerSchema.parse({ index: 0, name: "Bad" })).toThrow();
      expect(() =>
        AeEssentialGraphicsControllerSchema.parse({ index: 1, name: "Ok", extra: true }),
      ).toThrow();

      const result: AeEssentialGraphicsResult = AeEssentialGraphicsResultSchema.parse({
        compName: "Lower Third",
        templateName: "Pulse Lower Third",
        controllerCount: 1,
        controllers: [controller],
      });
      expect(result.added).toEqual([]);
      expect(result.warnings).toEqual([]);

      expect(() =>
        AeEssentialGraphicsResultSchema.parse({
          ...result,
          extra: "nope",
        }),
      ).toThrow();
    });

    it("validates AeRenderOverlayParamsSchema & ResultSchema MOGRT extensions and non-MOGRT rejections", () => {
      const validMogrt = AeRenderOverlayParamsSchema.parse({
        format: "mogrt",
        templateName: "  Lower Third Pro  ",
        essentialProperties: [
          { layerIndex: 1, propertyPath: ["Text", "Source Text"], controllerName: "Title" },
        ],
        posterTimeSec: 1.25,
      });
      expect(validMogrt.templateName).toBe("Lower Third Pro");
      expect(validMogrt.essentialProperties).toHaveLength(1);
      expect(validMogrt.posterTimeSec).toBe(1.25);

      // Reject MOGRT-only fields when format !== "mogrt" (explicit issue on offending field)
      for (const fmt of [undefined, "prores4444_alpha", "png_alpha"] as const) {
        const badTemplate = AeRenderOverlayParamsSchema.safeParse({
          ...(fmt ? { format: fmt } : {}),
          templateName: "My Template",
        });
        expect(badTemplate.success).toBe(false);
        if (!badTemplate.success) {
          expect(badTemplate.error.issues[0]?.path).toEqual(["templateName"]);
        }

        const badProps = AeRenderOverlayParamsSchema.safeParse({
          ...(fmt ? { format: fmt } : {}),
          essentialProperties: [{ layerIndex: 1, mediaReplacement: true }],
        });
        expect(badProps.success).toBe(false);
        if (!badProps.success) {
          expect(badProps.error.issues[0]?.path).toEqual(["essentialProperties"]);
        }

        const badPoster = AeRenderOverlayParamsSchema.safeParse({
          ...(fmt ? { format: fmt } : {}),
          posterTimeSec: 0,
        });
        expect(badPoster.success).toBe(false);
        if (!badPoster.success) {
          expect(badPoster.error.issues[0]?.path).toEqual(["posterTimeSec"]);
        }
      }

      // Reject negative/non-finite posterTimeSec and bad templateName (NUL, /, \, ..)
      expect(() =>
        AeRenderOverlayParamsSchema.parse({ format: "mogrt", posterTimeSec: -0.1 }),
      ).toThrow();
      expect(() =>
        AeRenderOverlayParamsSchema.parse({ format: "mogrt", posterTimeSec: Number.NaN }),
      ).toThrow();
      for (const badTemplate of ["bad\0tpl", "a/b", "a\\b", "../x"]) {
        const res = AeRenderOverlayParamsSchema.safeParse({
          format: "mogrt",
          templateName: badTemplate,
        });
        expect(res.success).toBe(false);
        if (!res.success) {
          expect(res.error.issues[0]?.path).toEqual(["templateName"]);
        }
      }

      // AeRenderOverlayResultSchema accepts optional templateName and posterPatched while staying strict
      const mogrtResult = AeRenderOverlayResultSchema.parse({
        compName: "Lower Third",
        format: "mogrt",
        outputPath: "D:/Exports/lower-third.mogrt",
        mimeType: "application/octet-stream",
        byteLength: 262_144,
        width: 1920,
        height: 1080,
        fps: 30,
        startSec: 0,
        endSec: 5,
        durationSec: 5,
        outputModuleTemplate: null,
        alphaVerified: null,
        templateName: "Lower Third Pro",
        posterPatched: true,
      });
      expect(mogrtResult.templateName).toBe("Lower Third Pro");
      expect(mogrtResult.posterPatched).toBe(true);
      expect(() => AeRenderOverlayResultSchema.parse({ ...mogrtResult, extra: true })).toThrow();
    });

    it("validates audioEnabled on AeModifyLayerParamsSchema and audio/video flags on AeLayerSummarySchema", () => {
      const mod = AeModifyLayerParamsSchema.parse({
        layerIndex: 2,
        audioEnabled: false,
      });
      expect(mod.action).toBe("update");
      expect(mod.audioEnabled).toBe(false);

      const layer = AeLayerSummarySchema.parse({
        index: 2,
        name: "Voiceover.wav",
        layerType: "AVLayer",
        enabled: true,
        inPoint: 0,
        outPoint: 12,
        startTime: 0,
        effectMatchNames: [],
        audioEnabled: true,
        hasAudio: true,
        hasVideo: false,
      });
      expect(layer.audioEnabled).toBe(true);
      expect(layer.hasAudio).toBe(true);
      expect(layer.hasVideo).toBe(false);
    });

    it("validates includeVectorMaterials on AeGetLayerPropertiesParamsSchema and units on AeTextAnimateParamsSchema", () => {
      expect(AeGetLayerPropertiesParamsSchema.parse({}).includeVectorMaterials).toBe(false);
      expect(
        AeGetLayerPropertiesParamsSchema.parse({ includeVectorMaterials: true })
          .includeVectorMaterials,
      ).toBe(true);

      const defaultTextAnim = AeTextAnimateParamsSchema.parse({});
      expect(defaultTextAnim.units).toBe("percentage");

      const indexTextAnim = AeTextAnimateParamsSchema.parse({ units: "index" });
      expect(indexTextAnim.units).toBe("index");

      expect(() => AeTextAnimateParamsSchema.parse({ units: "pixels" })).toThrow();
    });
  });

  describe("v1.4 AE deep introspection schemas", () => {
    it("validates AeKeyframeInterpNameSchema and AePropertyKeyframeSchema", () => {
      const interps: AeKeyframeInterpName[] = ["linear", "bezier", "hold", "unknown"];
      for (const interp of interps) {
        expect(AeKeyframeInterpNameSchema.parse(interp)).toBe(interp);
      }
      expect(() => AeKeyframeInterpNameSchema.parse("spring")).toThrow();

      const kf: AePropertyKeyframe = AePropertyKeyframeSchema.parse({
        index: 1,
        time: 0.5,
        value: [960, 540, 0],
        inInterpolation: "bezier",
        outInterpolation: "bezier",
        inEase: [{ speed: 0, influence: 75 }],
        outEase: [{ speed: 120, influence: 33.33 }],
        inSpatialTangent: [0, -100, 0],
        outSpatialTangent: [0, 100, 0],
      });
      expect(kf.index).toBe(1);
      expect(kf.inSpatialTangent).toEqual([0, -100, 0]);

      expect(AePropertyKeyframeSchema.parse({ index: 2, time: 1.0 }).value).toBeUndefined();
      expect(() => AePropertyKeyframeSchema.parse({ index: 0, time: 0 })).toThrow();
      expect(() => AePropertyKeyframeSchema.parse({ index: 1, time: Number.NaN })).toThrow();
      expect(() =>
        AePropertyKeyframeSchema.parse({
          index: 1,
          time: 0,
          inEase: [{ speed: 0, influence: 0 }],
        }),
      ).toThrow();
      expect(() =>
        AePropertyKeyframeSchema.parse({
          index: 1,
          time: 0,
          inSpatialTangent: [10],
        }),
      ).toThrow();
      expect(() =>
        AePropertyKeyframeSchema.parse({
          index: 1,
          time: 0,
          outSpatialTangent: [1, 2, 3, 4],
        }),
      ).toThrow();
    });

    it("validates AeShapeValueSchema and rejects invalid 2D points", () => {
      const shape: AeShapeValue = AeShapeValueSchema.parse({
        vertices: [
          [0, 0],
          [100, 0],
          [100, 100],
        ],
        inTangents: [
          [0, 0],
          [-20, 0],
          [0, -20],
        ],
        outTangents: [
          [20, 0],
          [0, 20],
          [-20, 0],
        ],
        closed: true,
      });
      expect(shape.vertices).toHaveLength(3);
      expect(shape.closed).toBe(true);

      expect(() =>
        AeShapeValueSchema.parse({
          vertices: [[0, 0, 0]],
          inTangents: [],
          outTangents: [],
          closed: false,
        }),
      ).toThrow();
    });

    it("validates AeTextDocumentSummarySchema with minimal and full typography fields", () => {
      const minimal: AeTextDocumentSummary = AeTextDocumentSummarySchema.parse({ text: "" });
      expect(minimal.text).toBe("");

      const full: AeTextDocumentSummary = AeTextDocumentSummarySchema.parse({
        text: "PULSE STUDIO",
        font: "Inter-Bold",
        fontSize: 72,
        fillColor: [1, 1, 1],
        applyFill: true,
        strokeColor: [0, 0.5, 1],
        strokeWidth: 2,
        applyStroke: true,
        strokeOverFill: false,
        tracking: 40,
        leading: 84,
        autoLeading: false,
        justification: "center",
        horizontalScale: 1,
        verticalScale: 1.05,
        baselineShift: -4,
        allCaps: true,
        smallCaps: false,
        fauxBold: false,
        fauxItalic: false,
      });
      expect(full.font).toBe("Inter-Bold");
      expect(full.justification).toBe("center");

      expect(() => AeTextDocumentSummarySchema.parse({ text: "Hi", fontSize: 0 })).toThrow();
      expect(() => AeTextDocumentSummarySchema.parse({ text: "Hi", strokeWidth: -1 })).toThrow();
      expect(() =>
        AeTextDocumentSummarySchema.parse({ text: "Hi", fillColor: [1.5, 0, 0] }),
      ).toThrow();
    });

    it("extends AePropertyNodeSchema with keyframes, keyframesTruncated, textDocument, and isModified", () => {
      const node: AePropertyNode = AePropertyNodeSchema.parse({
        name: "Source Text",
        matchName: "ADBE Text Document",
        propertyValueType: "TEXT_DOCUMENT",
        value: "Hello",
        numKeys: 60,
        expressionEnabled: false,
        isModified: true,
        keyframesTruncated: true,
        keyframes: [
          {
            index: 1,
            time: 0,
            value: "Hello",
            inInterpolation: "hold",
            outInterpolation: "hold",
          },
        ],
        textDocument: {
          text: "Hello",
          font: "Inter-Bold",
          fontSize: 64,
        },
      });
      expect(node.isModified).toBe(true);
      expect(node.keyframesTruncated).toBe(true);
      expect(node.keyframes).toHaveLength(1);
      expect(node.textDocument?.fontSize).toBe(64);
    });

    it("extends AeLayerSummarySchema with blendMode, trackMatte, flags, and precomp/source metadata", () => {
      const layer = AeLayerSummarySchema.parse({
        index: 2,
        name: "Card Precomp",
        layerType: "av",
        enabled: true,
        inPoint: 0,
        outPoint: 6,
        startTime: 0,
        parentIndex: 1,
        effectMatchNames: ["ADBE Glow2"],
        blendMode: "screen",
        trackMatteType: "alpha_inverted",
        matteLayerIndex: 1,
        motionBlur: true,
        threeD: true,
        collapseTransformation: true,
        solo: false,
        shy: true,
        locked: false,
        sourceCompId: 42,
        sourceName: "Card Inner Comp",
      });
      expect(layer.blendMode).toBe("screen");
      expect(layer.trackMatteType).toBe("alpha_inverted");
      expect(layer.matteLayerIndex).toBe(1);
      expect(layer.sourceCompId).toBe(42);
      expect(layer.sourceName).toBe("Card Inner Comp");

      const noneMatte = AeLayerSummarySchema.parse({
        index: 1,
        name: "BG",
        layerType: "solid",
        enabled: true,
        inPoint: 0,
        outPoint: 6,
        startTime: 0,
        effectMatchNames: [],
        trackMatteType: "none",
        matteLayerIndex: null,
      });
      expect(noneMatte.matteLayerIndex).toBeNull();

      expect(() =>
        AeLayerSummarySchema.parse({
          index: 1,
          name: "Bad",
          layerType: "av",
          enabled: true,
          inPoint: 0,
          outPoint: 5,
          startTime: 0,
          effectMatchNames: [],
          blendMode: "invalid_mode",
        }),
      ).toThrow();
    });

    it("validates AeGetLayerPropertiesParamsSchema deep introspection options and bounds", () => {
      const parsed = AeGetLayerPropertiesParamsSchema.parse({
        layerIndex: 1,
        maxDepth: 12,
        includeKeyframes: true,
        includeShapePaths: true,
        nonDefaultOnly: true,
        maxKeyframesPerProperty: 200,
      });
      expect(parsed).toEqual({
        layerIndex: 1,
        maxDepth: 12,
        includeVectorMaterials: false,
        includeKeyframes: true,
        includeShapePaths: true,
        nonDefaultOnly: true,
        maxKeyframesPerProperty: 200,
      });

      expect(
        AeGetLayerPropertiesParamsSchema.parse({ maxKeyframesPerProperty: 1 })
          .maxKeyframesPerProperty,
      ).toBe(1);
      expect(() =>
        AeGetLayerPropertiesParamsSchema.parse({ maxKeyframesPerProperty: 0 }),
      ).toThrow();
      expect(() =>
        AeGetLayerPropertiesParamsSchema.parse({ maxKeyframesPerProperty: 201 }),
      ).toThrow();
      expect(() => AeGetLayerPropertiesParamsSchema.parse({ maxDepth: 13 })).toThrow();
    });
  });

  describe("v1.4 AE auto-layout schemas (ae.layout)", () => {
    it("validates enum schemas for ae.layout", () => {
      const actions: AeLayoutAction[] = [
        "get_bounds",
        "set_anchor",
        "align_layers",
        "distribute_layers",
        "resize_comp",
      ];
      for (const action of actions) {
        expect(AeLayoutActionSchema.parse(action)).toBe(action);
      }
      expect(() => AeLayoutActionSchema.parse("crop")).toThrow();

      expect(AeLayoutAnchorPresetSchema.parse("top_left")).toBe("top_left");
      expect(AeLayoutAnchorPresetSchema.parse("middle_right")).toBe("middle_right");
      expect(AeLayoutAnchorPresetSchema.parse("bottom_center")).toBe("bottom_center");
      expect(() => AeLayoutAnchorPresetSchema.parse("center_left")).toThrow();

      expect(AeLayoutAlignTargetSchema.parse("center_x")).toBe("center_x");
      expect(AeLayoutAlignTargetSchema.parse("center")).toBe("center");
      expect(() => AeLayoutAlignTargetSchema.parse("middle")).toThrow();

      expect(AeLayoutReferenceSchema.parse("safe_title")).toBe("safe_title");
      expect(AeLayoutReferenceSchema.parse("safe_action")).toBe("safe_action");
      expect(() => AeLayoutReferenceSchema.parse("parent")).toThrow();

      expect(AeLayoutDistributeAxisSchema.parse("horizontal")).toBe("horizontal");
      expect(AeLayoutDistributeAxisSchema.parse("vertical")).toBe("vertical");
      expect(AeLayoutDistributeModeSchema.parse("gaps")).toBe("gaps");
      expect(AeLayoutDistributeModeSchema.parse("centers")).toBe("centers");
      expect(AeLayoutScaleLayersModeSchema.parse("none")).toBe("none");
      expect(AeLayoutScaleLayersModeSchema.parse("fit")).toBe("fit");
      expect(AeLayoutScaleLayersModeSchema.parse("fill")).toBe("fill");
    });

    it("validates AeLayoutParamsSchema defaults, strictness, NUL guards, and action-specific rules", () => {
      const getBounds: AeLayoutParams = AeLayoutParamsSchema.parse({
        action: "get_bounds",
        layerIndex: 1,
      });
      expect(getBounds).toEqual({
        action: "get_bounds",
        layerIndex: 1,
        includeExtents: true,
        preserveVisualPosition: true,
        reference: "comp",
        marginPx: 0,
        mode: "gaps",
        anchorPin: "center",
        scaleLayers: "none",
      });

      const setAnchor = AeLayoutParamsSchema.parse({
        action: "set_anchor",
        layerName: "Headline",
        anchorPreset: "center",
        anchorPoint: [100, 50],
        preserveVisualPosition: false,
      });
      expect(setAnchor.anchorPoint).toEqual([100, 50]);
      expect(setAnchor.preserveVisualPosition).toBe(false);

      const alignOk = AeLayoutParamsSchema.parse({
        action: "align_layers",
        layerIndices: [1, 2],
        align: "left",
        reference: "safe_title",
        marginPx: 24,
      });
      expect(alignOk.marginPx).toBe(24);

      const missingAlign = AeLayoutParamsSchema.safeParse({
        action: "align_layers",
        layerIndex: 1,
      });
      expect(missingAlign.success).toBe(false);
      if (!missingAlign.success) {
        expect(missingAlign.error.issues[0]?.path).toEqual(["align"]);
      }

      const distOk = AeLayoutParamsSchema.parse({
        action: "distribute_layers",
        layerIndices: [1, 2, 3],
        axis: "horizontal",
        mode: "centers",
        spacingPx: 40,
      });
      expect(distOk.spacingPx).toBe(40);

      const missingAxis = AeLayoutParamsSchema.safeParse({
        action: "distribute_layers",
        layerIndices: [1, 2],
      });
      expect(missingAxis.success).toBe(false);
      if (!missingAxis.success) {
        expect(missingAxis.error.issues[0]?.path).toEqual(["axis"]);
      }

      const singleLayerDist = AeLayoutParamsSchema.safeParse({
        action: "distribute_layers",
        layerIndices: [1],
        axis: "vertical",
      });
      expect(singleLayerDist.success).toBe(false);
      if (!singleLayerDist.success) {
        expect(singleLayerDist.error.issues[0]?.path).toEqual(["layerIndices"]);
        expect(singleLayerDist.error.issues[0]?.message).toContain("at least 2 layers");
      }

      const resizeOk = AeLayoutParamsSchema.parse({
        action: "resize_comp",
        width: 1080,
        height: 1920,
        anchorPin: "top_center",
        scaleLayers: "fit",
      });
      expect(resizeOk.width).toBe(1080);
      expect(resizeOk.height).toBe(1920);

      const missingResizeDims = AeLayoutParamsSchema.safeParse({
        action: "resize_comp",
      });
      expect(missingResizeDims.success).toBe(false);
      if (!missingResizeDims.success) {
        expect(missingResizeDims.error.issues.map((i) => i.path)).toEqual([["width"], ["height"]]);
      }

      // NUL byte rejection on compName and layerName
      const nulComp = AeLayoutParamsSchema.safeParse({
        action: "get_bounds",
        compName: "Main\0Comp",
      });
      expect(nulComp.success).toBe(false);
      if (!nulComp.success) {
        expect(nulComp.error.issues[0]?.path).toEqual(["compName"]);
      }

      const nulLayer = AeLayoutParamsSchema.safeParse({
        action: "get_bounds",
        layerName: "Bad\0Layer",
      });
      expect(nulLayer.success).toBe(false);
      if (!nulLayer.success) {
        expect(nulLayer.error.issues[0]?.path).toEqual(["layerName"]);
      }

      // Reject non-2D anchorPoint, negative marginPx, and extra keys (.strict())
      expect(() =>
        AeLayoutParamsSchema.parse({ action: "set_anchor", anchorPoint: [10, 20, 30] }),
      ).toThrow();
      expect(() =>
        AeLayoutParamsSchema.parse({ action: "align_layers", align: "left", marginPx: -1 }),
      ).toThrow();
      expect(() =>
        AeLayoutParamsSchema.parse({ action: "get_bounds", extraUnknown: true }),
      ).toThrow();
    });

    it("validates AeLayoutRectSchema, LayerBounds, UpdatedLayer, and AeLayoutResultSchema", () => {
      const rect = AeLayoutRectSchema.parse({
        left: 100,
        top: 50,
        width: 400,
        height: 200,
        right: 500,
        bottom: 250,
        centerX: 300,
        centerY: 150,
      });
      expect(rect.centerX).toBe(300);
      expect(() => AeLayoutRectSchema.parse({ ...rect, width: -5 })).toThrow();
      expect(() => AeLayoutRectSchema.parse({ ...rect, extra: 1 })).toThrow();

      const layerBounds = AeLayoutLayerBoundsSchema.parse({
        layerIndex: 1,
        layerName: "Title",
        time: 1.5,
        localRect: rect,
        compBounds: rect,
      });
      expect(layerBounds.layerName).toBe("Title");

      const updated = AeLayoutUpdatedLayerSchema.parse({
        layerIndex: 1,
        layerName: "Title",
        anchorPoint: [200, 100],
        deltaPosition: [50, -25],
        keyframesUpdated: 3,
      });
      expect(updated.keyframesUpdated).toBe(3);

      const res: AeLayoutResult = AeLayoutResultSchema.parse({
        action: "get_bounds",
        compName: "Main",
        compWidth: 1920,
        compHeight: 1080,
        time: 0,
        bounds: [layerBounds],
      });
      expect(res.updatedLayers).toEqual([]);
      expect(res.warnings).toEqual([]);
      expect(() => AeLayoutResultSchema.parse({ ...res, extra: "nope" })).toThrow();
    });
  });

  describe("v1.4 AE vector shape operators schemas (ae.shape_ops)", () => {
    it("exposes AE_METHODS.SHAPE_OPS and validates enum schemas", () => {
      expect(AE_METHODS.SHAPE_OPS).toBe("ae.shape_ops");

      const actions: AeShapeOpsAction[] = [
        "add_group",
        "add_operator",
        "set_stroke_style",
        "create_from_text",
        "create_from_vector",
        "apply_layer_style",
      ];
      for (const action of actions) {
        expect(AeShapeOpsActionSchema.parse(action)).toBe(action);
      }
      expect(() => AeShapeOpsActionSchema.parse("unknown_action")).toThrow();

      expect(AeStrokeLineCapSchema.parse("butt")).toBe("butt");
      expect(AeStrokeLineCapSchema.parse("round")).toBe("round");
      expect(AeStrokeLineCapSchema.parse("projecting")).toBe("projecting");
      expect(() => AeStrokeLineCapSchema.parse("square")).toThrow();

      expect(AeStrokeLineJoinSchema.parse("miter")).toBe("miter");
      expect(AeStrokeLineJoinSchema.parse("round")).toBe("round");
      expect(AeStrokeLineJoinSchema.parse("bevel")).toBe("bevel");
      expect(() => AeStrokeLineJoinSchema.parse("sharp")).toThrow();

      const operatorTypes: AeShapeOperatorType[] = [
        "trim_paths",
        "repeater",
        "round_corners",
        "merge_paths",
        "offset_paths",
        "wiggle_paths",
        "wiggle_transform",
        "pucker_bloat",
        "twist",
        "zig_zag",
      ];
      for (const opType of operatorTypes) {
        expect(AeShapeOperatorTypeSchema.parse(opType)).toBe(opType);
      }
      expect(() => AeShapeOperatorTypeSchema.parse("gradient_fill")).toThrow();

      const styles: AeLayerStyleName[] = [
        "drop_shadow",
        "inner_shadow",
        "outer_glow",
        "inner_glow",
        "bevel_emboss",
        "satin",
        "color_overlay",
        "gradient_overlay",
        "stroke",
      ];
      for (const style of styles) {
        expect(AeLayerStyleNameSchema.parse(style)).toBe(style);
      }
      expect(() => AeLayerStyleNameSchema.parse("glow")).toThrow();
    });

    it("validates stroke, fill, transform, path primitive, operator, and group schemas strictly", () => {
      const stroke = AeShapeStrokeStyleSchema.parse({
        color: [1, 0.5, 0],
        width: 4,
        opacity: 90,
        lineCap: "round",
        lineJoin: "bevel",
        miterLimit: 4,
        dashes: [12, 6, 4, 6],
        dashOffset: 2,
        strokeType: "solid",
      });
      expect(stroke.dashes).toEqual([12, 6, 4, 6]);
      expect(() => AeShapeStrokeStyleSchema.parse({ dashes: [1, 2, 3, 4, 5, 6, 7] })).toThrow();
      expect(() => AeShapeStrokeStyleSchema.parse({ extra: 1 })).toThrow();

      const fill = AeShapeFillStyleSchema.parse({
        color: [0.1, 0.2, 0.3],
        opacity: 85,
        fillType: "solid",
      });
      expect(fill.opacity).toBe(85);
      expect(() => AeShapeFillStyleSchema.parse({ opacity: 101 })).toThrow();

      const transform = AeShapeGroupTransformSchema.parse({
        anchorPoint: [0, 0],
        position: [100, 200],
        scale: [120, 120],
        rotation: 45,
        opacity: 75,
        skew: 10,
        skewAxis: 30,
      });
      expect(transform.rotation).toBe(45);
      expect(() => AeShapeGroupTransformSchema.parse({ position: [1, 2, 3] })).toThrow();

      const pathPrim = AeShapePathPrimitiveSchema.parse({
        type: "path",
        name: "Arc",
        vertices: [
          [0, 0],
          [100, 0],
        ],
        inTangents: [
          [0, 0],
          [-25, 0],
        ],
        outTangents: [
          [25, 0],
          [0, 0],
        ],
        closed: false,
      });
      expect(pathPrim.closed).toBe(false);

      const opSpec = AeShapeOperatorSpecSchema.parse({
        type: "repeater",
        name: "Ring Repeater",
        copies: 8,
        offset: 0,
        composite: "above",
        startOpacity: 100,
        endOpacity: 20,
        transform: { position: [0, 0], rotation: 45 },
      });
      expect(opSpec.copies).toBe(8);

      const group = AeShapeGroupInputSchema.parse({
        name: "Badge",
        shapes: [{ type: "rect", size: [200, 80], roundness: 16 }],
        fill: { color: [0.2, 0.4, 1], opacity: 100 },
        stroke: { color: [1, 1, 1], width: 3, lineCap: "round" },
        operators: [{ type: "trim_paths", start: 0, end: 50, trimMultipleShapes: "individually" }],
        transform: { position: [960, 540] },
      });
      expect(group.name).toBe("Badge");
      expect(() => AeShapeGroupInputSchema.parse({ shapes: [] })).toThrow();
    });

    it("validates AeShapeOpsParamsSchema action rules, defaults, NUL guards, and Review Focus #1 unscriptable gradient refusal", () => {
      const addGroup: AeShapeOpsParams = AeShapeOpsParamsSchema.parse({
        action: "add_group",
        createLayer: true,
        newLayerName: "Vector Badge",
        originCompTopLeft: true,
        groups: [
          {
            name: "Front",
            shapes: [{ type: "ellipse", size: [120, 120] }],
            fill: { color: [1, 0, 0] },
          },
        ],
      });
      expect(addGroup.createLayer).toBe(true);
      expect(addGroup.originCompTopLeft).toBe(true);

      const createFromText = AeShapeOpsParamsSchema.parse({
        action: "create_from_text",
        layerIndex: 1,
      });
      expect(createFromText.createLayer).toBe(false);
      expect(createFromText.originCompTopLeft).toBe(false);

      // Action-specific required fields
      expect(AeShapeOpsParamsSchema.safeParse({ action: "add_group" }).success).toBe(false);
      expect(AeShapeOpsParamsSchema.safeParse({ action: "add_operator" }).success).toBe(false);
      expect(AeShapeOpsParamsSchema.safeParse({ action: "set_stroke_style" }).success).toBe(false);
      expect(AeShapeOpsParamsSchema.safeParse({ action: "apply_layer_style" }).success).toBe(false);

      // Review Focus #1: reject unscriptable gradient vector fills/strokes and matchNames
      const gradFill = AeShapeOpsParamsSchema.safeParse({
        action: "add_group",
        groups: [
          {
            shapes: [{ type: "rect", size: [100, 100] }],
            fill: { fillType: "gradient" },
          },
        ],
      });
      expect(gradFill.success).toBe(false);
      if (!gradFill.success) {
        const msg = gradFill.error.issues.map((i) => i.message).join(" ");
        expect(msg).toContain("ADBE Vector Grad Colors");
        expect(msg).toContain("ADBE Ramp");
      }

      const gradStrokeOnGroup = AeShapeOpsParamsSchema.safeParse({
        action: "add_group",
        groups: [
          {
            shapes: [{ type: "rect", size: [100, 100] }],
            stroke: { strokeType: "gradient", width: 4 },
          },
        ],
      });
      expect(gradStrokeOnGroup.success).toBe(false);
      if (!gradStrokeOnGroup.success) {
        expect(gradStrokeOnGroup.error.issues.map((i) => i.message).join(" ")).toContain(
          "ADBE Vector Grad Colors",
        );
      }

      const gradStrokeAction = AeShapeOpsParamsSchema.safeParse({
        action: "set_stroke_style",
        layerIndex: 1,
        stroke: { strokeType: "gradient", width: 2 },
      });
      expect(gradStrokeAction.success).toBe(false);
      if (!gradStrokeAction.success) {
        expect(gradStrokeAction.error.issues.map((i) => i.message).join(" ")).toContain(
          "ae_apply_effect",
        );
      }

      for (const badMatchName of [
        "ADBE Vector Grad Colors",
        "ADBE Vector Graphic - G-Fill",
        "ADBE Vector Graphic - G-Stroke",
      ]) {
        const rawGrad = AeShapeOpsParamsSchema.safeParse({
          action: "add_operator",
          layerIndex: 1,
          operators: [{ type: "trim_paths" }],
          rawMatchName: badMatchName,
        });
        expect(rawGrad.success).toBe(false);
        if (!rawGrad.success) {
          expect(rawGrad.error.issues.map((i) => i.message).join(" ")).toContain(
            "ADBE Vector Grad Colors",
          );
        }
      }

      // NUL byte rejection
      for (const field of [
        "compName",
        "layerName",
        "newLayerName",
        "groupName",
        "rawMatchName",
      ] as const) {
        const nulCheck = AeShapeOpsParamsSchema.safeParse({
          action: "create_from_text",
          [field]: "Bad\0Name",
        });
        expect(nulCheck.success).toBe(false);
        if (!nulCheck.success) {
          expect(nulCheck.error.issues[0]?.path).toEqual([field]);
        }
      }

      // Strictness check
      expect(() =>
        AeShapeOpsParamsSchema.parse({
          action: "create_from_text",
          extraField: true,
        }),
      ).toThrow();
    });

    it("validates AeShapeOpsResultSchema defaults and strictness", () => {
      const res: AeShapeOpsResult = AeShapeOpsResultSchema.parse({
        action: "add_group",
        compName: "Main",
        layer: {
          index: 1,
          name: "Badge",
          layerType: "shape",
          enabled: true,
          inPoint: 0,
          outPoint: 10,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: [],
        },
        groupsAdded: ["Front", "Back"],
        operatorsAdded: ["trim_paths"],
      });
      expect(res.appliedStyleParams).toEqual([]);
      expect(res.warnings).toEqual([]);

      const styleRes = AeShapeOpsResultSchema.parse({
        action: "apply_layer_style",
        compName: "Main",
        layer: res.layer,
        appliedLayerStyle: "drop_shadow",
        appliedStyleParams: ["Opacity", "Distance"],
        warnings: [
          "Layer Styles on a 3D layer break 3D intersections and render order in After Effects.",
        ],
      });
      expect(styleRes.appliedLayerStyle).toBe("drop_shadow");
      expect(() => AeShapeOpsResultSchema.parse({ ...styleRes, extra: 1 })).toThrow();
    });
  });

  describe("v1.4 AE 3D scene, camera rig & lights schemas (ae.scene_3d)", () => {
    it("exposes AE_METHODS.SCENE_3D and validates enum and vector schemas", () => {
      expect(AE_METHODS.SCENE_3D).toBe("ae.scene_3d");

      expect(AeVec3Schema.parse([960, 540, -1500])).toEqual([960, 540, -1500]);
      expect(() => AeVec3Schema.parse([960, 540])).toThrow();
      expect(() => AeVec3Schema.parse([960, 540, 0, 1])).toThrow();
      expect(() => AeVec3Schema.parse([960, Number.NaN, 0])).toThrow();
      expect(() => AeVec3Schema.parse([960, Number.POSITIVE_INFINITY, 0])).toThrow();

      const actions: AeScene3dAction[] = [
        "inspect_scene",
        "set_comp_renderer",
        "setup_camera",
        "camera_move",
        "setup_light",
      ];
      for (const action of actions) {
        expect(AeScene3dActionSchema.parse(action)).toBe(action);
      }
      expect(() => AeScene3dActionSchema.parse("orbit")).toThrow();

      const renderers: AeComp3dRenderer[] = ["classic_3d", "cinema_4d", "advanced_3d"];
      for (const renderer of renderers) {
        expect(AeComp3dRendererSchema.parse(renderer)).toBe(renderer);
      }
      expect(() => AeComp3dRendererSchema.parse("ray_traced")).toThrow();

      const camTypes: AeCameraType[] = ["one_node", "two_node"];
      for (const t of camTypes) {
        expect(AeCameraTypeSchema.parse(t)).toBe(t);
      }
      expect(() => AeCameraTypeSchema.parse("three_node")).toThrow();

      const moveTypes: AeCameraMoveType[] = [
        "dolly",
        "truck",
        "pedestal",
        "orbit",
        "rack_focus",
        "waypoints",
      ];
      for (const m of moveTypes) {
        expect(AeCameraMoveTypeSchema.parse(m)).toBe(m);
      }
      expect(() => AeCameraMoveTypeSchema.parse("pan")).toThrow();

      const eases: AeCameraEase[] = ["linear", "ease_in_out", "ease_out", "ease_in"];
      for (const e of eases) {
        expect(AeCameraEaseSchema.parse(e)).toBe(e);
      }
      expect(() => AeCameraEaseSchema.parse("spring")).toThrow();

      const falloffs: AeLightFalloff[] = ["none", "smooth", "inverse_square_clamped"];
      for (const f of falloffs) {
        expect(AeLightFalloffSchema.parse(f)).toBe(f);
      }
      expect(() => AeLightFalloffSchema.parse("quadratic")).toThrow();
    });

    it("validates AeCameraWaypointSchema and AeCameraHandheldSchema strictly", () => {
      const wp = AeCameraWaypointSchema.parse({
        time: 1.5,
        position: [960, 540, -1200],
        pointOfInterest: [960, 540, 0],
        zoom: 1866,
        focusDistance: 1200,
      });
      expect(wp.zoom).toBe(1866);
      expect(() => AeCameraWaypointSchema.parse({ time: 0, position: [0, 0] })).toThrow();
      expect(() =>
        AeCameraWaypointSchema.parse({ time: 0, position: [0, 0, 0], zoom: 0 }),
      ).toThrow();
      expect(() =>
        AeCameraWaypointSchema.parse({ time: 0, position: [0, 0, 0], extra: 1 }),
      ).toThrow();

      const handheldDefaults = AeCameraHandheldSchema.parse({});
      expect(handheldDefaults).toEqual({
        frequency: 1.2,
        amplitude: 8,
        rotationAmplitude: 0.4,
      });
      expect(() => AeCameraHandheldSchema.parse({ frequency: 0 })).toThrow();
      expect(() => AeCameraHandheldSchema.parse({ amplitude: -1 })).toThrow();
      expect(() => AeCameraHandheldSchema.parse({ extra: true })).toThrow();
    });

    it("validates AeScene3dParamsSchema defaults, strictness, NUL guards, and action-specific rules", () => {
      const inspect: AeScene3dParams = AeScene3dParamsSchema.parse({
        action: "inspect_scene",
      });
      expect(inspect).toEqual({
        action: "inspect_scene",
        createLayer: false,
        filmSizeMm: 36,
        duration: 2,
        ease: "ease_in_out",
        lockPointOfInterest: false,
      });

      // set_comp_renderer requires renderer
      expect(
        AeScene3dParamsSchema.parse({
          action: "set_comp_renderer",
          renderer: "cinema_4d",
        }).renderer,
      ).toBe("cinema_4d");
      const missingRenderer = AeScene3dParamsSchema.safeParse({
        action: "set_comp_renderer",
      });
      expect(missingRenderer.success).toBe(false);
      if (!missingRenderer.success) {
        expect(missingRenderer.error.issues[0]?.path).toEqual(["renderer"]);
      }

      // setup_camera rejects >1 of zoom, focalLength, fovDegrees
      expect(
        AeScene3dParamsSchema.parse({
          action: "setup_camera",
          createLayer: true,
          focalLength: 50,
          depthOfField: true,
          aperture: 35,
          blurLevel: 120,
          focusOnLayerName: 'Hero "Title" \\ 1',
          lookAtLayerIndex: 2,
        }).focalLength,
      ).toBe(50);

      expect(
        AeScene3dParamsSchema.safeParse({
          action: "setup_camera",
          zoom: 1500,
          focalLength: 50,
        }).success,
      ).toBe(false);
      expect(
        AeScene3dParamsSchema.safeParse({
          action: "setup_camera",
          focalLength: 50,
          fovDegrees: 45,
        }).success,
      ).toBe(false);
      expect(
        AeScene3dParamsSchema.safeParse({
          action: "setup_camera",
          zoom: 1500,
          fovDegrees: 45,
        }).success,
      ).toBe(false);
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "setup_camera", fovDegrees: 1 }),
      ).toThrow();
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "setup_camera", fovDegrees: 179 }),
      ).toThrow();
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "setup_camera", blurLevel: 1001 }),
      ).toThrow();

      // camera_move requires moveType
      expect(AeScene3dParamsSchema.safeParse({ action: "camera_move" }).success).toBe(false);

      // waypoints requires >= 2 waypoints
      expect(
        AeScene3dParamsSchema.safeParse({
          action: "camera_move",
          moveType: "waypoints",
        }).success,
      ).toBe(false);
      expect(
        AeScene3dParamsSchema.safeParse({
          action: "camera_move",
          moveType: "waypoints",
          waypoints: [{ time: 0, position: [0, 0, -1000] }],
        }).success,
      ).toBe(false);
      expect(
        AeScene3dParamsSchema.parse({
          action: "camera_move",
          moveType: "waypoints",
          waypoints: [
            { time: 0, position: [0, 0, -1000] },
            { time: 2, position: [100, 0, -800] },
          ],
          handheld: {},
        }).handheld,
      ).toEqual({ frequency: 1.2, amplitude: 8, rotationAmplitude: 0.4 });

      // rack_focus requires both from* and to*
      expect(
        AeScene3dParamsSchema.safeParse({
          action: "camera_move",
          moveType: "rack_focus",
          fromFocusDistance: 500,
        }).success,
      ).toBe(false);
      expect(
        AeScene3dParamsSchema.safeParse({
          action: "camera_move",
          moveType: "rack_focus",
          toLayerName: "BG",
        }).success,
      ).toBe(false);
      expect(
        AeScene3dParamsSchema.parse({
          action: "camera_move",
          moveType: "rack_focus",
          fromLayerIndex: 2,
          toFocusDistance: 2400,
        }).toFocusDistance,
      ).toBe(2400);

      // setup_light ranges
      const light = AeScene3dParamsSchema.parse({
        action: "setup_light",
        createLayer: true,
        newLayerName: "Key Spot",
        lightType: "spot",
        color: [1, 0.95, 0.9],
        intensity: 120,
        castsShadows: true,
        shadowDarkness: 85,
        shadowDiffusion: 15,
        coneAngle: 60,
        coneFeather: 40,
        falloff: "inverse_square_clamped",
        radius: 500,
        falloffDistance: 1200,
      });
      expect(light.falloff).toBe("inverse_square_clamped");
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "setup_light", shadowDarkness: 101 }),
      ).toThrow();
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "setup_light", coneAngle: 181 }),
      ).toThrow();
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "setup_light", coneFeather: -1 }),
      ).toThrow();

      // NUL byte guards on all 7 string fields
      for (const field of [
        "compName",
        "layerName",
        "newLayerName",
        "focusOnLayerName",
        "lookAtLayerName",
        "fromLayerName",
        "toLayerName",
      ] as const) {
        const nulCheck = AeScene3dParamsSchema.safeParse({
          action: "inspect_scene",
          [field]: "Bad\0Name",
        });
        expect(nulCheck.success).toBe(false);
        if (!nulCheck.success) {
          expect(nulCheck.error.issues[0]?.path).toEqual([field]);
        }
      }

      // Strictness check
      expect(() =>
        AeScene3dParamsSchema.parse({ action: "inspect_scene", unknownProp: 1 }),
      ).toThrow();
    });

    it("validates AeScene3dResultSchema defaults and strictness", () => {
      const sampleLayer = {
        index: 1,
        name: "Main Cam",
        layerType: "camera",
        enabled: true,
        inPoint: 0,
        outPoint: 10,
        startTime: 0,
        parentIndex: null,
        effectMatchNames: [],
      };
      const res: AeScene3dResult = AeScene3dResultSchema.parse({
        action: "inspect_scene",
        compName: "Scene 3D",
        renderer: "ADBE Advanced 3d",
        availableRenderers: ["ADBE Advanced 3d", "ADBE Ernst", "ADBE Picasso"],
        cameras: [sampleLayer],
        lights: [],
        threeDLayers: [],
      });
      expect(res.rigLayers).toEqual([]);
      expect(res.appliedFields).toEqual([]);
      expect(res.warnings).toEqual([]);

      const moveRes = AeScene3dResultSchema.parse({
        action: "camera_move",
        compName: "Scene 3D",
        layer: sampleLayer,
        rigLayers: [{ ...sampleLayer, index: 2, name: "Main Cam_Orbit_Yaw", layerType: "null" }],
        keyframesSet: 4,
        appliedFields: ["orbit", "yawDegrees"],
        warnings: [],
      });
      expect(moveRes.keyframesSet).toBe(4);
      expect(() => AeScene3dResultSchema.parse({ ...moveRes, extra: true })).toThrow();
    });
  });

  describe("v1.4 AE rich text characterRanges, font listing, and multi-time sampler schemas (Task 2.4)", () => {
    it("exposes AE_METHODS.LIST_FONTS and AE_METHODS.SAMPLE_COMP", () => {
      expect(AE_METHODS.LIST_FONTS).toBe("ae.list_fonts");
      expect(AE_METHODS.SAMPLE_COMP).toBe("ae.sample_comp");
    });

    it("validates AeTextCharacterRangeStyleSchema targeting rules, style presence, and strictness", () => {
      const byIndex: AeTextCharacterRangeStyle = AeTextCharacterRangeStyleSchema.parse({
        startIndex: 0,
        endIndex: 5,
        font: "Inter-Bold",
        fontSize: 72,
        fillColor: [1, 0.2, 0.1],
        applyFill: true,
        strokeColor: [0, 0, 0],
        strokeWidth: 3,
        applyStroke: true,
        strokeOverFill: false,
        tracking: 40,
        baselineShift: -4,
        allCaps: true,
        smallCaps: false,
        fauxBold: false,
        fauxItalic: true,
        horizontalScale: 105,
        verticalScale: 100,
      });
      expect(byIndex.occurrence).toBe(1);
      expect(byIndex.font).toBe("Inter-Bold");

      const bySubstring = AeTextCharacterRangeStyleSchema.parse({
        substring: "Studio",
        occurrence: 2,
        fillColor: [0.1, 0.9, 0.5],
      });
      expect(bySubstring.substring).toBe("Studio");
      expect(bySubstring.occurrence).toBe(2);

      // Cannot provide both substring and startIndex/endIndex
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          startIndex: 0,
          endIndex: 4,
          substring: "Test",
          fontSize: 48,
        }).success,
      ).toBe(false);

      // Cannot provide only startIndex or only endIndex
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          startIndex: 0,
          fontSize: 48,
        }).success,
      ).toBe(false);
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          endIndex: 5,
          fontSize: 48,
        }).success,
      ).toBe(false);

      // endIndex must be > startIndex
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          startIndex: 5,
          endIndex: 5,
          fontSize: 48,
        }).success,
      ).toBe(false);
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          startIndex: 6,
          endIndex: 3,
          fontSize: 48,
        }).success,
      ).toBe(false);

      // Must provide either range or substring
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          fontSize: 48,
        }).success,
      ).toBe(false);

      // Must provide at least one character style property
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          startIndex: 0,
          endIndex: 4,
        }).success,
      ).toBe(false);
      expect(
        AeTextCharacterRangeStyleSchema.safeParse({
          substring: "Hero",
        }).success,
      ).toBe(false);

      // Strictness check
      expect(() =>
        AeTextCharacterRangeStyleSchema.parse({
          substring: "Hero",
          fontSize: 64,
          unknownField: true,
        }),
      ).toThrow();
    });

    it("extends AeStyleTextParamsSchema and AeStyleTextResultSchema for characterRanges and NUL guards", () => {
      // characterRanges alone is valid without top-level text/style props
      const rangesOnly = AeStyleTextParamsSchema.parse({
        layerIndex: 1,
        characterRanges: [
          {
            substring: "Pulse",
            fillColor: [0.2, 0.8, 1],
          },
        ],
      });
      expect(rangesOnly.characterRanges).toHaveLength(1);

      // Empty characterRanges array is rejected
      expect(
        AeStyleTextParamsSchema.safeParse({
          layerIndex: 1,
          characterRanges: [],
        }).success,
      ).toBe(false);

      // Exceeding 50 characterRanges is rejected
      expect(
        AeStyleTextParamsSchema.safeParse({
          layerIndex: 1,
          characterRanges: Array.from({ length: 51 }, (_, i) => ({
            startIndex: i,
            endIndex: i + 1,
            fauxBold: true,
          })),
        }).success,
      ).toBe(false);

      // NUL byte rejection on compName and layerName
      expect(
        AeStyleTextParamsSchema.safeParse({
          compName: "Bad\0Comp",
          fontSize: 48,
        }).success,
      ).toBe(false);
      expect(
        AeStyleTextParamsSchema.safeParse({
          layerName: "Bad\0Layer",
          fontSize: 48,
        }).success,
      ).toBe(false);

      // Result schema accepts characterRangesApplied
      const res = AeStyleTextResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        layerName: "Title",
        appliedProperties: ["fontSize", "characterRanges"],
        font: "Inter-Bold",
        fontSize: 64,
        characterRangesApplied: 2,
      });
      expect(res.characterRangesApplied).toBe(2);
    });

    it("validates AeFontInfoSchema, AeListFontsParamsSchema, and AeListFontsResultSchema", () => {
      const defaults: AeListFontsParams = AeListFontsParamsSchema.parse({});
      expect(defaults).toEqual({
        includeSubstitutes: false,
        offset: 0,
        limit: 100,
      });

      const filtered = AeListFontsParamsSchema.parse({
        search: "inter",
        family: "Inter",
        includeSubstitutes: true,
        offset: 10,
        limit: 500,
      });
      expect(filtered.limit).toBe(500);

      // Out-of-range pagination
      expect(() => AeListFontsParamsSchema.parse({ limit: 0 })).toThrow();
      expect(() => AeListFontsParamsSchema.parse({ limit: 501 })).toThrow();
      expect(() => AeListFontsParamsSchema.parse({ offset: -1 })).toThrow();

      // NUL byte guards on search and family
      const nulSearch = AeListFontsParamsSchema.safeParse({ search: "Inter\0Bold" });
      expect(nulSearch.success).toBe(false);
      if (!nulSearch.success) {
        expect(nulSearch.error.issues[0]?.path).toEqual(["search"]);
      }

      const nulFamily = AeListFontsParamsSchema.safeParse({ family: "Roboto\0" });
      expect(nulFamily.success).toBe(false);
      if (!nulFamily.success) {
        expect(nulFamily.error.issues[0]?.path).toEqual(["family"]);
      }

      // Strictness check
      expect(() => AeListFontsParamsSchema.parse({ extra: true })).toThrow();

      const fontInfo: AeFontInfo = AeFontInfoSchema.parse({
        postScriptName: "Inter-Bold",
        familyName: "Inter",
        styleName: "Bold",
        location: "C:/Windows/Fonts/Inter-Bold.ttf",
        technology: "TRUETYPE",
        isSubstitute: false,
      });
      expect(fontInfo.postScriptName).toBe("Inter-Bold");
      expect(() => AeFontInfoSchema.parse({ ...fontInfo, extra: 1 })).toThrow();

      const listResult: AeListFontsResult = AeListFontsResultSchema.parse({
        available: true,
        fonts: [fontInfo],
        totalCount: 1,
        nextOffset: null,
      });
      expect(listResult.warnings).toEqual([]);
      expect(() => AeListFontsResultSchema.parse({ ...listResult, extra: true })).toThrow();
    });

    it("validates AeSampleCompParamsSchema and AeSampleCompResultSchema", () => {
      const defaults: AeSampleCompParams = AeSampleCompParamsSchema.parse({
        times: [0, 0.5, 1.0],
      });
      expect(defaults.preExpression).toBe(false);
      expect(defaults.includeBounds).toBe(false);
      expect(defaults.propertyPaths).toEqual([
        ["ADBE Transform Group", "ADBE Position"],
        ["ADBE Transform Group", "ADBE Scale"],
        ["ADBE Transform Group", "ADBE Opacity"],
      ]);

      // Bounds validation
      expect(() => AeSampleCompParamsSchema.parse({ times: [] })).toThrow();
      expect(() =>
        AeSampleCompParamsSchema.parse({ times: Array.from({ length: 31 }, (_, i) => i * 0.1) }),
      ).toThrow();
      expect(() => AeSampleCompParamsSchema.parse({ times: [0], layerIndices: [] })).toThrow();
      expect(() =>
        AeSampleCompParamsSchema.parse({
          times: [0],
          layerIndices: Array.from({ length: 51 }, (_, i) => i + 1),
        }),
      ).toThrow();
      expect(() =>
        AeSampleCompParamsSchema.parse({
          times: [0],
          propertyPaths: Array.from({ length: 21 }, () => ["ADBE Transform Group", "ADBE Opacity"]),
        }),
      ).toThrow();

      // NUL byte guards on compName and propertyPaths string segments
      const nulComp = AeSampleCompParamsSchema.safeParse({
        compName: "Main\0Comp",
        times: [0],
      });
      expect(nulComp.success).toBe(false);
      if (!nulComp.success) {
        expect(nulComp.error.issues[0]?.path).toEqual(["compName"]);
      }

      const nulPath = AeSampleCompParamsSchema.safeParse({
        times: [0],
        propertyPaths: [["ADBE Transform Group", "ADBE\0Position"]],
      });
      expect(nulPath.success).toBe(false);
      if (!nulPath.success) {
        expect(nulPath.error.issues[0]?.path).toEqual(["propertyPaths", 0, 1]);
      }

      // Strictness check
      expect(() => AeSampleCompParamsSchema.parse({ times: [0], extra: 1 })).toThrow();

      const propSample: AeSampledProperty = AeSampledPropertySchema.parse({
        path: ["ADBE Transform Group", "ADBE Position"],
        value: [960, 540],
      });
      const missingProp: AeSampledProperty = AeSampledPropertySchema.parse({
        path: ["ADBE Effect Parade", "Missing"],
        missing: true,
      });
      expect(missingProp.missing).toBe(true);

      const layerSample: AeSampledLayer = AeSampledLayerSchema.parse({
        layerIndex: 1,
        layerName: "Headline",
        layerType: "text",
        active: true,
        properties: [propSample, missingProp],
        compBounds: {
          left: 100,
          top: 200,
          width: 400,
          height: 80,
          right: 500,
          bottom: 280,
          centerX: 300,
          centerY: 240,
        },
      });

      const timeSample: AeCompTimeSample = AeCompTimeSampleSchema.parse({
        time: 0.5,
        layers: [layerSample],
      });

      const result: AeSampleCompResult = AeSampleCompResultSchema.parse({
        compName: "Main",
        compWidth: 1920,
        compHeight: 1080,
        duration: 10,
        frameRate: 30,
        times: [0.5],
        samples: [timeSample],
      });
      expect(result.warnings).toEqual([]);
      expect(() => AeSampleCompResultSchema.parse({ ...result, extra: true })).toThrow();
    });
  });

  describe("v1.4 AE expanded deterministic motion proofing schema (Task 2.5)", () => {
    it("accepts all 15 AeMotionReviewFindingSchema codes (6 legacy + 9 expanded proofing codes) and rejects unknown codes", () => {
      const legacyCodes = [
        "off_screen_bounds",
        "linear_only_keyframes",
        "unison_start_times",
        "expression_error",
        "zero_duration_layer",
        "other",
      ] as const;

      const expandedCodes = [
        "bbox_clipping",
        "bbox_overlap",
        "small_text",
        "insufficient_read_time",
        "motion_blur_mismatch",
        "layer_flag_left_on",
        "upscaled_vector_no_collapse",
        "dead_air_hold",
        "empty_boundary_frame",
      ] as const;

      for (const code of [...legacyCodes, ...expandedCodes]) {
        const finding: AeMotionReviewFinding = AeMotionReviewFindingSchema.parse({
          code,
          severity:
            code === "expression_error" ? "error" : code === "dead_air_hold" ? "info" : "warning",
          layerIndex: 1,
          layerName: "Hero",
          message: `Finding for ${code}`,
        });
        expect(finding.code).toBe(code);
      }

      expect(AeMotionReviewFindingSchema.shape.code.options).toHaveLength(15);
      expect(() =>
        AeMotionReviewFindingSchema.parse({
          code: "nonexistent_proofing_code",
          severity: "warning",
          message: "Should fail",
        }),
      ).toThrow();
    });
  });

  describe("v1.5 AE 25.6 reliability contract extensions (Task 3.0)", () => {
    it("adds replaceKeyframes (default false) to AeSetPropertyParamsSchema and optional keyframesRemoved to AeSetPropertyResultSchema", () => {
      const defaultParsed = AeSetPropertyParamsSchema.parse({
        propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
        keyframes: [{ time: 0, value: 0 }],
      });
      expect(defaultParsed.replaceKeyframes).toBe(false);

      const replaceParsed = AeSetPropertyParamsSchema.parse({
        propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
        keyframes: [{ time: 0, value: 100 }],
        replaceKeyframes: true,
      });
      expect(replaceParsed.replaceKeyframes).toBe(true);

      const resultWithRemoved = AeSetPropertyResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
        applied: {
          valueSet: false,
          keyframesSet: 1,
          keyframesRemoved: 3,
          expressionSet: false,
        },
      });
      expect(resultWithRemoved.applied.keyframesRemoved).toBe(3);

      const resultWithoutRemoved = AeSetPropertyResultSchema.parse({
        compName: "Main",
        layerIndex: 1,
        propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
        applied: {
          valueSet: true,
          keyframesSet: 0,
          expressionSet: false,
        },
      });
      expect(resultWithoutRemoved.applied.keyframesRemoved).toBeUndefined();
    });

    it("supports optional warnings on AeModifyLayerResultSchema", () => {
      const withWarnings = AeModifyLayerResultSchema.parse({
        compName: "Main",
        action: "update",
        updatedFields: [],
        warnings: ["Skipped collapseTransformation on shape layer"],
      });
      expect(withWarnings.warnings).toEqual(["Skipped collapseTransformation on shape layer"]);
    });

    it("supports optional projectDirty boolean on AeGetLiveContextResultSchema while keeping .strict()", () => {
      const parsedDirty = AeGetLiveContextResultSchema.parse({
        hasActiveComp: true,
        comp: {
          id: 1,
          name: "Hero",
          width: 1920,
          height: 1080,
          frameRate: 30,
          duration: 5,
          numLayers: 2,
        },
        projectPath: "D:\\Projects\\Hero.aep",
        projectDirty: true,
        playheadSec: 0,
        timecode: "00:00:00:00",
        workAreaStartSec: 0,
        workAreaDurationSec: 5,
        selectedLayers: [],
      });
      expect(parsedDirty.projectDirty).toBe(true);

      expect(() =>
        AeGetLiveContextResultSchema.parse({
          hasActiveComp: false,
          comp: null,
          projectPath: null,
          projectDirty: "yes",
          playheadSec: null,
          timecode: null,
          workAreaStartSec: null,
          workAreaDurationSec: null,
          selectedLayers: [],
        }),
      ).toThrow();
    });
  });
});
