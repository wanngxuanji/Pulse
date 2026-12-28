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
  AeGetCompDetailParamsSchema,
  AeGetLayerPropertiesParamsSchema,
  AeHealthCheckResultSchema,
  AeKeyframeInputSchema,
  AeLayerPropertiesResultSchema,
  AeLayerSummarySchema,
  AeListEffectsParamsSchema,
  AeListEffectsResultSchema,
  AeProjectStateSchema,
  AePropertyNodeSchema,
  AeSetPropertyParamsSchema,
  AeSetPropertyResultSchema,
  AeUndoLastResultSchema,
  ApprovalDecisionSchema,
  ApprovalRequestSchema,
  type AePropertyNode,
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

      expect(AeGetLayerPropertiesParamsSchema.parse({})).toEqual({ maxDepth: 4 });
      expect(() => AeGetLayerPropertiesParamsSchema.parse({ maxDepth: 9 })).toThrow();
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
});
