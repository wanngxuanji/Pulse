import { z } from "zod";
import {
  CaptureClipFilmstripSchema,
  CaptureClipModeSchema,
  CaptureClipQaSummarySchema,
  Sha256HexSchema,
  VisionTransferModeSchema,
} from "./live-context.js";

const FFX_EXT_RE = /\.ffx$/i;
const PATH_SEPARATOR_RE = /[\\/]/;

function validateSafeTemplateName(value: string, ctx: z.RefinementCtx): void {
  if (value.includes("\0")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["templateName"],
      message: "templateName must not contain NUL bytes",
    });
  }
  if (PATH_SEPARATOR_RE.test(value) || value.includes("..")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["templateName"],
      message: "templateName must not contain path separators or '..'",
    });
  }
}

export const AE_METHODS = {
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
  MODIFY_LAYER: "ae.modify_layer",
  PRECOMPOSE: "ae.precompose",
  STYLE_TEXT: "ae.style_text",
  TEXT_ANIMATE: "ae.text_animate",
  MASK_AND_MATTE: "ae.mask_and_matte",
  BATCH_EXECUTE: "ae.batch_execute",
  GET_LIVE_CONTEXT: "ae.get_live_context",
  CAPTURE_CLIP: "ae.capture_clip",
  GET_EDIT_CONTEXT: "ae.get_edit_context",
  RENDER_OVERLAY: "ae.render_overlay",
  ESSENTIAL_GRAPHICS: "ae.essential_graphics",
  LAYOUT: "ae.layout",
  SHAPE_OPS: "ae.shape_ops",
  SCENE_3D: "ae.scene_3d",
  LIST_FONTS: "ae.list_fonts",
  SAMPLE_COMP: "ae.sample_comp",
} as const;

export type AeMethod = (typeof AE_METHODS)[keyof typeof AE_METHODS];

export const AeColorRgbSchema = z.array(z.number().finite().min(0).max(1)).length(3);
export type AeColorRgb = z.infer<typeof AeColorRgbSchema>;

export const AeVec2Schema = z.array(z.number().finite()).length(2);
export const AeVec2PositiveSchema = z.array(z.number().finite().positive()).length(2);
export const AeVec2NonNegativeSchema = z.array(z.number().finite().nonnegative()).length(2);

export const AeVec3Schema = z.array(z.number().finite()).length(3);
export type AeVec3 = z.infer<typeof AeVec3Schema>;

export const AeVec2Or3Schema = z.array(z.number().finite()).min(2).max(3);
export type AeVec2Or3 = z.infer<typeof AeVec2Or3Schema>;

export const AePropertyPathSegmentSchema = z.union([
  z.string().min(1),
  z.number().int().positive(),
]);
export type AePropertyPathSegment = z.infer<typeof AePropertyPathSegmentSchema>;

export const AeTextJustificationSchema = z.enum([
  "left",
  "center",
  "right",
  "full_left",
  "full_center",
  "full_right",
  "full_all",
]);
export type AeTextJustification = z.infer<typeof AeTextJustificationSchema>;

export const AeTextStyleInputSchema = z.object({
  text: z.string().optional(),
  font: z.string().min(1).optional(),
  fontSize: z.number().finite().positive().optional(),
  fillColor: AeColorRgbSchema.optional(),
  applyFill: z.boolean().optional(),
  strokeColor: AeColorRgbSchema.optional(),
  strokeWidth: z.number().finite().nonnegative().optional(),
  applyStroke: z.boolean().optional(),
  strokeOverFill: z.boolean().optional(),
  tracking: z.number().finite().optional(),
  leading: z.number().finite().positive().optional(),
  autoLeading: z.boolean().optional(),
  justification: AeTextJustificationSchema.optional(),
  allCaps: z.boolean().optional(),
  smallCaps: z.boolean().optional(),
  fauxBold: z.boolean().optional(),
  fauxItalic: z.boolean().optional(),
  baselineShift: z.number().finite().optional(),
});
export type AeTextStyleInput = z.infer<typeof AeTextStyleInputSchema>;

export const AeShapeSpecSchema = z.object({
  type: z.enum(["rect", "ellipse", "star", "polygon", "path"]),
  size: AeVec2PositiveSchema.optional(),
  position: AeVec2Schema.optional(),
  roundness: z.number().finite().nonnegative().optional(),
  points: z.number().int().min(3).max(100).optional(),
  outerRadius: z.number().finite().positive().optional(),
  innerRadius: z.number().finite().positive().optional(),
  vertices: z.array(AeVec2Schema).min(2).optional(),
  inTangents: z.array(AeVec2Schema).optional(),
  outTangents: z.array(AeVec2Schema).optional(),
  closed: z.boolean().optional(),
  fillColor: AeColorRgbSchema.optional(),
  fillOpacity: z.number().finite().min(0).max(100).optional(),
  strokeColor: AeColorRgbSchema.optional(),
  strokeWidth: z.number().finite().nonnegative().optional(),
  strokeOpacity: z.number().finite().min(0).max(100).optional(),
});
export type AeShapeSpec = z.infer<typeof AeShapeSpecSchema>;

export const AeEffectInfoSchema = z.object({
  displayName: z.string().min(1),
  matchName: z.string().min(1),
  category: z.string(),
  version: z.string(),
  isThirdParty: z.boolean(),
});
export type AeEffectInfo = z.infer<typeof AeEffectInfoSchema>;

export const AeKeyframeEaseSchema = z.object({
  speed: z.number().finite(),
  influence: z.number().finite().min(0.1).max(100),
});
export type AeKeyframeEase = z.infer<typeof AeKeyframeEaseSchema>;

export const AeKeyframeInterpNameSchema = z.enum(["linear", "bezier", "hold", "unknown"]);
export type AeKeyframeInterpName = z.infer<typeof AeKeyframeInterpNameSchema>;

export const AePropertyKeyframeSchema = z.object({
  index: z.number().int().positive(),
  time: z.number().finite(),
  value: z.unknown().optional(),
  inInterpolation: AeKeyframeInterpNameSchema.optional(),
  outInterpolation: AeKeyframeInterpNameSchema.optional(),
  inEase: z.array(AeKeyframeEaseSchema).optional(),
  outEase: z.array(AeKeyframeEaseSchema).optional(),
  inSpatialTangent: AeVec2Or3Schema.optional(),
  outSpatialTangent: AeVec2Or3Schema.optional(),
});
export type AePropertyKeyframe = z.infer<typeof AePropertyKeyframeSchema>;

export const AeShapeValueSchema = z.object({
  vertices: z.array(AeVec2Schema),
  inTangents: z.array(AeVec2Schema),
  outTangents: z.array(AeVec2Schema),
  closed: z.boolean(),
});
export type AeShapeValue = z.infer<typeof AeShapeValueSchema>;

export const AeTextDocumentSummarySchema = z.object({
  text: z.string(),
  font: z.string().optional(),
  fontSize: z.number().finite().positive().optional(),
  fillColor: AeColorRgbSchema.optional(),
  applyFill: z.boolean().optional(),
  strokeColor: AeColorRgbSchema.optional(),
  strokeWidth: z.number().finite().nonnegative().optional(),
  applyStroke: z.boolean().optional(),
  strokeOverFill: z.boolean().optional(),
  tracking: z.number().finite().optional(),
  leading: z.number().finite().positive().optional(),
  autoLeading: z.boolean().optional(),
  justification: AeTextJustificationSchema.optional(),
  horizontalScale: z.number().finite().positive().optional(),
  verticalScale: z.number().finite().positive().optional(),
  baselineShift: z.number().finite().optional(),
  allCaps: z.boolean().optional(),
  smallCaps: z.boolean().optional(),
  fauxBold: z.boolean().optional(),
  fauxItalic: z.boolean().optional(),
});
export type AeTextDocumentSummary = z.infer<typeof AeTextDocumentSummarySchema>;

export const AeBlendModeSchema = z.enum([
  "normal",
  "dissolve",
  "darken",
  "multiply",
  "color_burn",
  "linear_burn",
  "lighten",
  "screen",
  "color_dodge",
  "linear_dodge",
  "add",
  "overlay",
  "soft_light",
  "hard_light",
  "vivid_light",
  "linear_light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);
export type AeBlendMode = z.infer<typeof AeBlendModeSchema>;

export const AeTrackMatteTypeSchema = z.enum([
  "none",
  "alpha",
  "alpha_inverted",
  "luma",
  "luma_inverted",
]);
export type AeTrackMatteType = z.infer<typeof AeTrackMatteTypeSchema>;

export interface AePropertyNode {
  name: string;
  matchName: string;
  propertyValueType: string;
  value?: unknown;
  numKeys: number;
  expressionEnabled: boolean;
  expression?: string;
  minValue?: number;
  maxValue?: number;
  keyframes?: AePropertyKeyframe[];
  keyframesTruncated?: boolean;
  textDocument?: AeTextDocumentSummary;
  isModified?: boolean;
  children?: AePropertyNode[];
}

export const AePropertyNodeSchema: z.ZodType<AePropertyNode> = z.lazy(() =>
  z.object({
    name: z.string().min(1),
    matchName: z.string().min(1),
    propertyValueType: z.string().min(1),
    value: z.unknown(),
    numKeys: z.number().int().nonnegative(),
    expressionEnabled: z.boolean(),
    expression: z.string().optional(),
    minValue: z.number().finite().optional(),
    maxValue: z.number().finite().optional(),
    keyframes: z.array(AePropertyKeyframeSchema).optional(),
    keyframesTruncated: z.boolean().optional(),
    textDocument: AeTextDocumentSummarySchema.optional(),
    isModified: z.boolean().optional(),
    children: z.array(AePropertyNodeSchema).optional(),
  }),
);

export const AeCompSummarySchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  frameRate: z.number().finite().positive(),
  duration: z.number().finite().nonnegative(),
  numLayers: z.number().int().nonnegative(),
});
export type AeCompSummary = z.infer<typeof AeCompSummarySchema>;

export const AeLayerSummarySchema = z.object({
  index: z.number().int().positive(),
  name: z.string(),
  layerType: z.string().min(1),
  enabled: z.boolean(),
  inPoint: z.number().finite(),
  outPoint: z.number().finite(),
  startTime: z.number().finite(),
  parentIndex: z.number().int().positive().nullable().optional(),
  effectMatchNames: z.array(z.string()),
  audioEnabled: z.boolean().optional(),
  hasAudio: z.boolean().optional(),
  hasVideo: z.boolean().optional(),
  blendMode: AeBlendModeSchema.optional(),
  trackMatteType: AeTrackMatteTypeSchema.optional(),
  matteLayerIndex: z.number().int().positive().nullable().optional(),
  motionBlur: z.boolean().optional(),
  threeD: z.boolean().optional(),
  collapseTransformation: z.boolean().optional(),
  solo: z.boolean().optional(),
  shy: z.boolean().optional(),
  locked: z.boolean().optional(),
  sourceCompId: z.number().int().positive().optional(),
  sourceName: z.string().optional(),
});
export type AeLayerSummary = z.infer<typeof AeLayerSummarySchema>;

export const AeProjectStateSchema = z.object({
  projectName: z.string().nullable(),
  projectPath: z.string().nullable(),
  numItems: z.number().int().nonnegative(),
  activeComp: AeCompSummarySchema.nullable(),
  comps: z.array(AeCompSummarySchema),
});
export type AeProjectState = z.infer<typeof AeProjectStateSchema>;

export const AeHealthCheckResultSchema = z.object({
  ok: z.boolean(),
  appVersion: z.string(),
  scriptingWriteFilesEnabled: z.boolean(),
  hasActiveProject: z.boolean(),
  activeCompName: z.string().nullable(),
});
export type AeHealthCheckResult = z.infer<typeof AeHealthCheckResultSchema>;

export const AeListEffectsParamsSchema = z.object({
  includeBuiltIn: z.boolean().optional(),
  search: z.string().optional(),
});
export type AeListEffectsParams = z.infer<typeof AeListEffectsParamsSchema>;

export const AeListEffectsResultSchema = z.object({
  effects: z.array(AeEffectInfoSchema),
  totalCount: z.number().int().nonnegative(),
});
export type AeListEffectsResult = z.infer<typeof AeListEffectsResultSchema>;

export const AeGetCompDetailParamsSchema = z.object({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(200).default(50),
});
export type AeGetCompDetailParams = z.infer<typeof AeGetCompDetailParamsSchema>;

export const AeCompDetailResultSchema = z.object({
  comp: AeCompSummarySchema,
  layers: z.array(AeLayerSummarySchema),
  totalLayers: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type AeCompDetailResult = z.infer<typeof AeCompDetailResultSchema>;

export const AeGetLayerPropertiesParamsSchema = z.object({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  layerIndex: z.number().int().positive().optional(),
  layerName: z.string().min(1).optional(),
  maxDepth: z.number().int().min(1).max(12).default(4),
  includeTransform: z.boolean().optional(),
  includeEffects: z.boolean().optional(),
  includeVectorMaterials: z.boolean().default(false),
  includeKeyframes: z.boolean().default(false),
  includeShapePaths: z.boolean().default(false),
  nonDefaultOnly: z.boolean().default(false),
  maxKeyframesPerProperty: z.number().int().min(1).max(200).default(50),
});
export type AeGetLayerPropertiesParams = z.infer<typeof AeGetLayerPropertiesParamsSchema>;

export const AeLayerPropertiesResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  layerName: z.string(),
  properties: z.array(AePropertyNodeSchema),
});
export type AeLayerPropertiesResult = z.infer<typeof AeLayerPropertiesResultSchema>;

export const AeCreateCompParamsSchema = z.object({
  name: z.string().min(1),
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  frameRate: z.number().finite().positive().default(30),
  duration: z.number().finite().positive().default(10),
  pixelAspect: z.number().finite().positive().default(1),
  openInViewer: z.boolean().default(true),
});
export type AeCreateCompParams = z.infer<typeof AeCreateCompParamsSchema>;

export const AeCreateCompResultSchema = z.object({
  comp: AeCompSummarySchema,
});
export type AeCreateCompResult = z.infer<typeof AeCreateCompResultSchema>;

export const AeAddLayerParamsSchema = z.object({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  kind: z.enum([
    "solid",
    "text",
    "shape",
    "null",
    "adjustment",
    "camera",
    "light",
    "precomp",
    "footage",
  ]),
  name: z.string().min(1),
  color: AeColorRgbSchema.optional(),
  text: z.string().optional(),
  duration: z.number().finite().positive().optional(),
  boxSize: AeVec2PositiveSchema.optional(),
  textStyle: AeTextStyleInputSchema.optional(),
  shapeSpec: AeShapeSpecSchema.optional(),
  position: AeVec2Or3Schema.optional(),
  anchorPoint: AeVec2Or3Schema.optional(),
  inPoint: z.number().finite().optional(),
  outPoint: z.number().finite().optional(),
  threeD: z.boolean().optional(),
  sourceCompId: z.number().int().positive().optional(),
  footagePath: z.string().trim().min(1).optional(),
  lightType: z.enum(["parallel", "spot", "point", "ambient"]).optional(),
  focalLength: z.number().finite().positive().optional(),
});
export type AeAddLayerParams = z.infer<typeof AeAddLayerParamsSchema>;

export const AeAddLayerResultSchema = z.object({
  compName: z.string(),
  layer: AeLayerSummarySchema,
});
export type AeAddLayerResult = z.infer<typeof AeAddLayerResultSchema>;

export const AeApplyEffectParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    action: z.enum(["add", "set", "enable", "disable", "remove"]).default("add"),
    matchName: z.string().min(1).optional(),
    displayName: z.string().min(1).optional(),
    presetPath: z
      .string()
      .trim()
      .min(1)
      .refine((filePath) => FFX_EXT_RE.test(filePath), {
        message: "presetPath must end with .ffx (case-insensitive)",
      })
      .optional(),
    effectIndex: z.number().int().positive().optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.action === "add") {
      if (
        val.matchName === undefined &&
        val.displayName === undefined &&
        val.presetPath === undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Either matchName, displayName, or presetPath must be provided when adding an effect",
        });
      }
      return;
    }

    if (
      val.effectIndex === undefined &&
      val.matchName === undefined &&
      val.displayName === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Either effectIndex, matchName, or displayName must be provided when action is '${val.action}'`,
      });
    }

    if (
      val.action === "set" &&
      (val.params === undefined || Object.keys(val.params).length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["params"],
        message: "params must be a non-empty object when action is 'set'",
      });
    }
  });
export type AeApplyEffectParams = z.infer<typeof AeApplyEffectParamsSchema>;

export const AeApplyEffectResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  effectName: z.string(),
  effectMatchName: z.string().min(1),
  effectIndex: z.number().int().positive(),
  action: z.enum(["add", "set", "enable", "disable", "remove"]).optional(),
  paramsApplied: z.array(z.string()).optional(),
  removed: z.boolean().optional(),
});
export type AeApplyEffectResult = z.infer<typeof AeApplyEffectResultSchema>;

export const AePropertyInterpSchema = z.enum(["linear", "bezier", "hold", "spring", "bounce"]);
export type AePropertyInterp = z.infer<typeof AePropertyInterpSchema>;

export const AeSpringConfigSchema = z.object({
  stiffness: z.number().finite().positive().default(180),
  damping: z.number().finite().positive().default(14),
  mass: z.number().finite().positive().default(1),
});
export type AeSpringConfig = z.infer<typeof AeSpringConfigSchema>;

export const AeKeyframeInputSchema = z
  .object({
    time: z.number().finite(),
    value: z.unknown(),
    easeIn: AeKeyframeEaseSchema.optional(),
    easeOut: AeKeyframeEaseSchema.optional(),
  })
  .refine((val) => Object.prototype.hasOwnProperty.call(val, "value"), {
    message: "Keyframe input must include 'value'",
  });
export type AeKeyframeInput = z.infer<typeof AeKeyframeInputSchema>;

export const AeSetPropertyParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    propertyPath: z.array(AePropertyPathSegmentSchema).min(1),
    value: z.unknown().optional(),
    keyframes: z.array(AeKeyframeInputSchema).optional(),
    replaceKeyframes: z.boolean().default(false),
    expression: z.string().nullable().optional(),
    interp: AePropertyInterpSchema.optional(),
    springConfig: AeSpringConfigSchema.optional(),
  })
  .refine(
    (val) => val.value !== undefined || val.keyframes !== undefined || val.expression !== undefined,
    {
      message: "At least one of value, keyframes, or expression must be provided",
    },
  );
export type AeSetPropertyParams = z.infer<typeof AeSetPropertyParamsSchema>;

export const AeSetPropertyResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  propertyPath: z.array(AePropertyPathSegmentSchema).min(1),
  applied: z.object({
    valueSet: z.boolean(),
    keyframesSet: z.number().int().nonnegative(),
    keyframesRemoved: z.number().int().nonnegative().optional(),
    expressionSet: z.boolean(),
  }),
  expressionError: z.string().nullable().optional(),
});
export type AeSetPropertyResult = z.infer<typeof AeSetPropertyResultSchema>;

export const AeUndoLastResultSchema = z.object({
  undone: z.boolean(),
  message: z.string(),
});
export type AeUndoLastResult = z.infer<typeof AeUndoLastResultSchema>;

export const AeCaptureFrameParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    time: z.number().finite().optional(),
    times: z.array(z.number().finite()).min(1).max(9).optional(),
    columns: z.number().int().min(1).max(4).optional(),
    scale: z.number().finite().gt(0).lte(1).default(0.5),
    format: z.enum(["png", "jpeg"]).default("png"),
    quality: z.number().int().min(1).max(100).default(80),
    transferMode: VisionTransferModeSchema.optional(),
  })
  .strict();
export type AeCaptureFrameParams = z.infer<typeof AeCaptureFrameParamsSchema>;

export const AeCaptureFrameResultSchema = z
  .object({
    mimeType: z.enum(["image/png", "image/jpeg"]),
    base64: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    sha256: Sha256HexSchema.optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    time: z.number().finite(),
    times: z.array(z.number().finite()).optional(),
    isContactSheet: z.boolean().optional(),
    compName: z.string(),
    byteLength: z.number().int().positive(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasInline = val.base64 !== undefined;
    const hasFramePath = val.framePath !== undefined;
    const hasSha256 = val.sha256 !== undefined;

    if (hasInline && (hasFramePath || hasSha256)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either base64 or framePath with sha256, not both",
      });
      return;
    }
    if (hasFramePath && !hasSha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sha256"],
        message: "sha256 is required when framePath is provided",
      });
    }
    if (hasSha256 && !hasFramePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["framePath"],
        message: "framePath is required when sha256 is provided",
      });
    }
    if (!hasInline && !hasFramePath && !hasSha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Either base64 or both framePath and sha256 must be provided",
      });
    }
  });
export type AeCaptureFrameResult = z.infer<typeof AeCaptureFrameResultSchema>;

export const AeModifyLayerParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    action: z.enum(["update", "reorder", "duplicate", "delete"]).default("update"),
    name: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    audioEnabled: z.boolean().optional(),
    solo: z.boolean().optional(),
    shy: z.boolean().optional(),
    locked: z.boolean().optional(),
    blendMode: AeBlendModeSchema.optional(),
    motionBlur: z.boolean().optional(),
    threeD: z.boolean().optional(),
    collapseTransformation: z.boolean().optional(),
    parentIndex: z.number().int().positive().nullable().optional(),
    separateDimensions: z.boolean().optional(),
    inPoint: z.number().finite().optional(),
    outPoint: z.number().finite().optional(),
    startTime: z.number().finite().optional(),
    moveBeforeIndex: z.number().int().positive().optional(),
    moveAfterIndex: z.number().int().positive().optional(),
    moveToBeginning: z.boolean().optional(),
    moveToEnd: z.boolean().optional(),
    compMotionBlur: z.boolean().optional(),
    compShutterAngle: z.number().finite().min(0).max(720).optional(),
    compBgColor: AeColorRgbSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.inPoint !== undefined && val.outPoint !== undefined && val.outPoint <= val.inPoint) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outPoint"],
        message: "outPoint must be greater than inPoint",
      });
    }
    if (
      val.action === "reorder" &&
      val.moveBeforeIndex === undefined &&
      val.moveAfterIndex === undefined &&
      val.moveToBeginning !== true &&
      val.moveToEnd !== true
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Reorder action requires moveBeforeIndex, moveAfterIndex, moveToBeginning, or moveToEnd",
      });
    }
  });
export type AeModifyLayerParams = z.infer<typeof AeModifyLayerParamsSchema>;

export const AeModifyLayerResultSchema = z.object({
  compName: z.string(),
  action: z.enum(["update", "reorder", "duplicate", "delete"]),
  layer: AeLayerSummarySchema.nullable().optional(),
  deletedLayerIndex: z.number().int().positive().optional(),
  updatedFields: z.array(z.string()).default([]),
  warnings: z.array(z.string()).optional(),
});
export type AeModifyLayerResult = z.infer<typeof AeModifyLayerResultSchema>;

export const AePrecomposeParamsSchema = z.object({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  layerIndices: z.array(z.number().int().positive()).min(1),
  name: z.string().trim().min(1),
  moveAllAttributes: z.boolean().default(true),
});
export type AePrecomposeParams = z.infer<typeof AePrecomposeParamsSchema>;

export const AePrecomposeResultSchema = z.object({
  parentCompName: z.string(),
  precomp: AeCompSummarySchema,
  precompLayer: AeLayerSummarySchema,
  movedLayerCount: z.number().int().positive(),
});
export type AePrecomposeResult = z.infer<typeof AePrecomposeResultSchema>;

export const AeTextCharacterRangeStyleSchema = z
  .object({
    startIndex: z.number().int().nonnegative().optional(),
    endIndex: z.number().int().positive().optional(),
    substring: z.string().min(1).optional(),
    occurrence: z.number().int().positive().default(1),
    font: z.string().min(1).optional(),
    fontSize: z.number().finite().positive().optional(),
    fillColor: AeColorRgbSchema.optional(),
    applyFill: z.boolean().optional(),
    strokeColor: AeColorRgbSchema.optional(),
    strokeWidth: z.number().finite().nonnegative().optional(),
    applyStroke: z.boolean().optional(),
    strokeOverFill: z.boolean().optional(),
    tracking: z.number().finite().optional(),
    baselineShift: z.number().finite().optional(),
    allCaps: z.boolean().optional(),
    smallCaps: z.boolean().optional(),
    fauxBold: z.boolean().optional(),
    fauxItalic: z.boolean().optional(),
    horizontalScale: z.number().finite().positive().optional(),
    verticalScale: z.number().finite().positive().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasStart = val.startIndex !== undefined;
    const hasEnd = val.endIndex !== undefined;
    const hasAnyIndex = hasStart || hasEnd;
    const hasSubstring = val.substring !== undefined;

    if (hasSubstring && hasAnyIndex) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide either startIndex/endIndex or substring, not both",
      });
    } else if (!hasSubstring) {
      if (!hasStart && !hasEnd) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Either startIndex/endIndex or substring must be provided",
        });
      } else if (!hasStart) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["startIndex"],
          message: "startIndex is required when endIndex is provided",
        });
      } else if (!hasEnd) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endIndex"],
          message: "endIndex is required when startIndex is provided",
        });
      } else if (val.endIndex! <= val.startIndex!) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endIndex"],
          message: "endIndex must be greater than startIndex",
        });
      }
    }

    const hasStyleProp =
      val.font !== undefined ||
      val.fontSize !== undefined ||
      val.fillColor !== undefined ||
      val.applyFill !== undefined ||
      val.strokeColor !== undefined ||
      val.strokeWidth !== undefined ||
      val.applyStroke !== undefined ||
      val.strokeOverFill !== undefined ||
      val.tracking !== undefined ||
      val.baselineShift !== undefined ||
      val.allCaps !== undefined ||
      val.smallCaps !== undefined ||
      val.fauxBold !== undefined ||
      val.fauxItalic !== undefined ||
      val.horizontalScale !== undefined ||
      val.verticalScale !== undefined;

    if (!hasStyleProp) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "At least one character range style property must be provided",
      });
    }
  });
export type AeTextCharacterRangeStyle = z.infer<typeof AeTextCharacterRangeStyleSchema>;

export const AeStyleTextParamsSchema = AeTextStyleInputSchema.extend({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  layerIndex: z.number().int().positive().optional(),
  layerName: z.string().min(1).optional(),
  characterRanges: z.array(AeTextCharacterRangeStyleSchema).min(1).max(50).optional(),
}).superRefine((val, ctx) => {
  if (val.compName !== undefined && val.compName.includes("\0")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["compName"],
      message: "compName must not contain NUL bytes",
    });
  }
  if (val.layerName !== undefined && val.layerName.includes("\0")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["layerName"],
      message: "layerName must not contain NUL bytes",
    });
  }

  const hasAnyStyleOrRange =
    val.text !== undefined ||
    val.font !== undefined ||
    val.fontSize !== undefined ||
    val.fillColor !== undefined ||
    val.applyFill !== undefined ||
    val.strokeColor !== undefined ||
    val.strokeWidth !== undefined ||
    val.applyStroke !== undefined ||
    val.strokeOverFill !== undefined ||
    val.tracking !== undefined ||
    val.leading !== undefined ||
    val.autoLeading !== undefined ||
    val.justification !== undefined ||
    val.allCaps !== undefined ||
    val.smallCaps !== undefined ||
    val.fauxBold !== undefined ||
    val.fauxItalic !== undefined ||
    val.baselineShift !== undefined ||
    (val.characterRanges !== undefined && val.characterRanges.length > 0);

  if (!hasAnyStyleOrRange) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        "At least one text content, style property, or characterRanges entry must be provided",
    });
  }
});
export type AeStyleTextParams = z.infer<typeof AeStyleTextParamsSchema>;

export const AeStyleTextResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  layerName: z.string(),
  appliedProperties: z.array(z.string()),
  font: z.string().optional(),
  fontSize: z.number().finite().positive().optional(),
  characterRangesApplied: z.number().int().nonnegative().optional(),
});
export type AeStyleTextResult = z.infer<typeof AeStyleTextResultSchema>;

export const AeTextAnimateParamsSchema = z.object({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  layerIndex: z.number().int().positive().optional(),
  layerName: z.string().min(1).optional(),
  animatorName: z.string().min(1).optional(),
  preset: z
    .enum([
      "fade_up",
      "slide_in",
      "scale_pop",
      "tracking_reveal",
      "character_offset",
      "blur_in",
      "custom",
    ])
    .default("fade_up"),
  basedOn: z.enum(["characters", "characters_excluding_spaces", "words", "lines"]).default("words"),
  selectorMode: z.enum(["range", "wiggly", "expression"]).default("range"),
  startTime: z.number().finite().nonnegative().default(0),
  duration: z.number().finite().positive().default(0.6),
  staggerOverlap: z.number().finite().min(0).max(100).optional(),
  positionOffset: AeVec2Or3Schema.optional(),
  scale: AeVec2Or3Schema.optional(),
  rotation: z.number().finite().optional(),
  opacity: z.number().finite().min(0).max(100).optional(),
  trackingAmount: z.number().finite().optional(),
  characterOffset: z.number().int().optional(),
  blur: AeVec2NonNegativeSchema.optional(),
  expressionSelector: z.string().min(1).optional(),
  clipToBoundsMask: z.boolean().default(false),
  units: z.enum(["percentage", "index"]).default("percentage"),
});
export type AeTextAnimateParams = z.infer<typeof AeTextAnimateParamsSchema>;

export const AeTextAnimateResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  layerName: z.string(),
  animatorName: z.string().min(1),
  preset: z.string().min(1),
  basedOn: z.string().min(1),
  clipMaskAdded: z.boolean().default(false),
});
export type AeTextAnimateResult = z.infer<typeof AeTextAnimateResultSchema>;

export const AeMaskShapeSchema = z.object({
  type: z.enum(["rect", "ellipse", "polygon", "bezier"]),
  left: z.number().finite().optional(),
  top: z.number().finite().optional(),
  width: z.number().finite().positive().optional(),
  height: z.number().finite().positive().optional(),
  vertices: z.array(AeVec2Schema).min(3).optional(),
  inTangents: z.array(AeVec2Schema).optional(),
  outTangents: z.array(AeVec2Schema).optional(),
  closed: z.boolean().default(true),
});
export type AeMaskShape = z.infer<typeof AeMaskShapeSchema>;

export const AeMaskAndMatteParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    mask: z
      .object({
        name: z.string().min(1).optional(),
        shape: AeMaskShapeSchema,
        mode: z
          .enum(["add", "subtract", "intersect", "lighten", "darken", "difference", "none"])
          .default("add"),
        inverted: z.boolean().default(false),
        feather: AeVec2NonNegativeSchema.optional(),
        opacity: z.number().finite().min(0).max(100).optional(),
        expansion: z.number().finite().optional(),
      })
      .optional(),
    trackMatte: z
      .object({
        type: AeTrackMatteTypeSchema,
        matteLayerIndex: z.number().int().positive().optional(),
        matteLayerName: z.string().min(1).optional(),
      })
      .optional(),
  })
  .refine((val) => val.mask !== undefined || val.trackMatte !== undefined, {
    message: "At least one of mask or trackMatte must be provided",
  });
export type AeMaskAndMatteParams = z.infer<typeof AeMaskAndMatteParamsSchema>;

export const AeMaskAndMatteResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  layerName: z.string(),
  maskIndex: z.number().int().positive().optional(),
  maskName: z.string().optional(),
  trackMatteType: AeTrackMatteTypeSchema.optional(),
  matteLayerIndex: z.number().int().positive().nullable().optional(),
});
export type AeMaskAndMatteResult = z.infer<typeof AeMaskAndMatteResultSchema>;

export const AeMotionReviewFindingSchema = z.object({
  code: z.enum([
    "off_screen_bounds",
    "linear_only_keyframes",
    "unison_start_times",
    "expression_error",
    "zero_duration_layer",
    "bbox_clipping",
    "bbox_overlap",
    "small_text",
    "insufficient_read_time",
    "motion_blur_mismatch",
    "layer_flag_left_on",
    "upscaled_vector_no_collapse",
    "dead_air_hold",
    "empty_boundary_frame",
    "other",
  ]),
  severity: z.enum(["info", "warning", "error"]),
  layerIndex: z.number().int().positive().optional(),
  layerName: z.string().optional(),
  message: z.string().min(1),
});
export type AeMotionReviewFinding = z.infer<typeof AeMotionReviewFindingSchema>;

export const AeBatchStepSchema = z.object({
  id: z.string().min(1).optional(),
  method: z
    .string()
    .min(1)
    .refine((m) => m.startsWith("ae.") && m !== AE_METHODS.BATCH_EXECUTE, {
      message: "Batch step method must be an 'ae.*' method and cannot nest 'ae.batch_execute'",
    }),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type AeBatchStep = z.infer<typeof AeBatchStepSchema>;

export const AeBatchExecuteParamsSchema = z.object({
  undoGroupName: z.string().min(1).max(120).default("Pulse: batch"),
  steps: z.array(AeBatchStepSchema).min(1).max(50),
  stopOnError: z.boolean().default(true),
  reviewMotion: z.boolean().default(false),
  reviewCompId: z.number().int().positive().optional(),
  reviewCompName: z.string().min(1).optional(),
});
export type AeBatchExecuteParams = z.infer<typeof AeBatchExecuteParamsSchema>;

export const AeBatchStepReceiptSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().min(1).optional(),
  method: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown().optional(),
  errorCode: z.string().min(1).optional(),
  errorMessage: z.string().optional(),
});
export type AeBatchStepReceipt = z.infer<typeof AeBatchStepReceiptSchema>;

export const AeBatchExecuteResultSchema = z.object({
  ok: z.boolean(),
  undoGroupName: z.string().min(1),
  totalSteps: z.number().int().positive(),
  completedSteps: z.number().int().nonnegative(),
  failedStepIndex: z.number().int().nonnegative().nullable().optional(),
  receipts: z.array(AeBatchStepReceiptSchema),
  reviewFindings: z.array(AeMotionReviewFindingSchema).default([]),
});
export type AeBatchExecuteResult = z.infer<typeof AeBatchExecuteResultSchema>;

export const AeSelectedLayerRefSchema = z
  .object({
    index: z.number().int().positive(),
    name: z.string(),
    layerType: z.string().min(1),
  })
  .strict();
export type AeSelectedLayerRef = z.infer<typeof AeSelectedLayerRefSchema>;

export const AeGetLiveContextParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
  })
  .strict();
export type AeGetLiveContextParams = z.infer<typeof AeGetLiveContextParamsSchema>;

export const AeGetLiveContextResultSchema = z
  .object({
    hasActiveComp: z.boolean(),
    comp: AeCompSummarySchema.nullable(),
    projectPath: z.string().nullable().optional(),
    projectDirty: z.boolean().optional(),
    playheadSec: z.number().finite().nonnegative().nullable(),
    timecode: z.string().nullable(),
    workAreaStartSec: z.number().finite().nonnegative().nullable(),
    workAreaDurationSec: z.number().finite().nonnegative().nullable(),
    selectedLayers: z.array(AeSelectedLayerRefSchema).default([]),
  })
  .strict();
export type AeGetLiveContextResult = z.infer<typeof AeGetLiveContextResultSchema>;

export const AeCaptureClipParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    startSec: z.number().finite().nonnegative().optional(),
    endSec: z.number().finite().positive().optional(),
    durationSec: z.number().finite().positive().max(30).default(5),
    includeFilmstrip: z.boolean().default(true),
    filmstripCount: z.number().int().min(2).max(9).default(6),
    allowFilmstripFallback: z.boolean().default(true),
    preferSoftwareFallback: z.boolean().default(true),
    outputPath: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.startSec !== undefined && val.endSec !== undefined) {
      if (val.endSec <= val.startSec) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endSec"],
          message: "endSec must be greater than startSec",
        });
      } else if (val.endSec - val.startSec > 30) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["endSec"],
          message: "Captured clip duration (endSec - startSec) cannot exceed 30 seconds",
        });
      }
    }
  });
export type AeCaptureClipParams = z.infer<typeof AeCaptureClipParamsSchema>;

export const AeCaptureClipResultSchema = z
  .object({
    compName: z.string().min(1),
    mode: CaptureClipModeSchema,
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    durationSec: z.number().finite().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    clipPath: z.string().min(1).nullable(),
    mimeType: z.enum(["video/mp4", "image/png"]),
    byteLength: z.number().int().positive(),
    usedSoftwareFallback: z.boolean().default(false),
    filmstrip: CaptureClipFilmstripSchema.optional(),
    qa: CaptureClipQaSummarySchema.optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeCaptureClipResult = z.infer<typeof AeCaptureClipResultSchema>;

export const AeGetEditContextParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    maxLayers: z.number().int().min(1).max(200).default(50),
    maxSelectedInspect: z.number().int().min(0).max(20).default(5),
    includeLayerProperties: z.boolean().default(true),
  })
  .strict();
export type AeGetEditContextParams = z.infer<typeof AeGetEditContextParamsSchema>;

export const AeGetEditContextResultSchema = z
  .object({
    liveContext: AeGetLiveContextResultSchema,
    layers: z.array(AeLayerSummarySchema).default([]),
    selectedLayerDetails: z.array(AeLayerPropertiesResultSchema).default([]),
    truncatedLayers: z.boolean().default(false),
    truncatedSelectedDetails: z.boolean().default(false),
  })
  .strict();
export type AeGetEditContextResult = z.infer<typeof AeGetEditContextResultSchema>;

export const AeEssentialGraphicsPropertyInputSchema = z
  .object({
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().trim().min(1).optional(),
    propertyPath: z.array(AePropertyPathSegmentSchema).min(1).optional(),
    controllerName: z.string().trim().min(1).optional(),
    mediaReplacement: z.boolean().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.layerIndex === undefined && val.layerName === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Either layerIndex or layerName must be provided",
      });
    }
    if (val.mediaReplacement !== true && val.propertyPath === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["propertyPath"],
        message: "propertyPath is required unless mediaReplacement is true",
      });
    }
    if (val.layerName !== undefined && val.layerName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["layerName"],
        message: "layerName must not contain NUL bytes",
      });
    }
    if (val.controllerName !== undefined && val.controllerName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["controllerName"],
        message: "controllerName must not contain NUL bytes",
      });
    }
    if (val.propertyPath !== undefined) {
      for (let i = 0; i < val.propertyPath.length; i += 1) {
        const segment = val.propertyPath[i];
        if (typeof segment === "string" && segment.includes("\0")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["propertyPath", i],
            message: "propertyPath segment must not contain NUL bytes",
          });
        }
      }
    }
  });
export type AeEssentialGraphicsPropertyInput = z.infer<
  typeof AeEssentialGraphicsPropertyInputSchema
>;

export const AeEssentialGraphicsParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    action: z
      .enum(["list", "add_properties", "rename_controller", "set_template_name"])
      .default("list"),
    templateName: z.string().trim().min(1).optional(),
    properties: z.array(AeEssentialGraphicsPropertyInputSchema).min(1).optional(),
    controllerIndex: z.number().int().positive().optional(),
    newName: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.action === "add_properties" && val.properties === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["properties"],
        message: "properties is required when action is 'add_properties'",
      });
    }
    if (val.action === "rename_controller") {
      if (val.controllerIndex === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["controllerIndex"],
          message: "controllerIndex is required when action is 'rename_controller'",
        });
      }
      if (val.newName === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["newName"],
          message: "newName is required when action is 'rename_controller'",
        });
      }
    }
    if (val.action === "set_template_name" && val.templateName === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["templateName"],
        message: "templateName is required when action is 'set_template_name'",
      });
    }
    if (val.compName !== undefined && val.compName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["compName"],
        message: "compName must not contain NUL bytes",
      });
    }
    if (val.newName !== undefined && val.newName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["newName"],
        message: "newName must not contain NUL bytes",
      });
    }
    if (val.templateName !== undefined) {
      validateSafeTemplateName(val.templateName, ctx);
    }
  });
export type AeEssentialGraphicsParams = z.infer<typeof AeEssentialGraphicsParamsSchema>;

export const AeEssentialGraphicsControllerSchema = z
  .object({
    index: z.number().int().positive(),
    name: z.string(),
  })
  .strict();
export type AeEssentialGraphicsController = z.infer<typeof AeEssentialGraphicsControllerSchema>;

export const AeEssentialGraphicsResultSchema = z
  .object({
    compName: z.string().min(1),
    templateName: z.string(),
    controllerCount: z.number().int().nonnegative(),
    controllers: z.array(AeEssentialGraphicsControllerSchema),
    added: z.array(z.string()).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeEssentialGraphicsResult = z.infer<typeof AeEssentialGraphicsResultSchema>;

export const AeOverlayFormatSchema = z.enum(["prores4444_alpha", "png_alpha", "mogrt"]);
export type AeOverlayFormat = z.infer<typeof AeOverlayFormatSchema>;

export const AeOverlayProbeResultSchema = z
  .object({
    verifiedAlpha: z.boolean(),
    pixFmt: z.string().min(1).nullable(),
    codecName: z.string().min(1).nullable(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    fps: z.number().finite().positive().nullable(),
    durationSec: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export type AeOverlayProbeResult = z.infer<typeof AeOverlayProbeResultSchema>;

export const AeRenderOverlayParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    format: AeOverlayFormatSchema.default("prores4444_alpha"),
    startSec: z.number().finite().nonnegative().optional(),
    endSec: z.number().finite().positive().optional(),
    outputPath: z.string().trim().min(1).optional(),
    outputDir: z.string().trim().min(1).optional(),
    overwrite: z.boolean().default(true),
    outputModuleTemplate: z.string().trim().min(1).optional(),
    preferSoftwareFallback: z.boolean().default(true),
    verifyAlpha: z.boolean().default(true),
    templateName: z.string().trim().min(1).optional(),
    essentialProperties: z.array(AeEssentialGraphicsPropertyInputSchema).min(1).optional(),
    posterTimeSec: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.startSec !== undefined && val.endSec !== undefined && val.endSec <= val.startSec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endSec"],
        message: "endSec must be greater than startSec",
      });
    }

    const nulCheckedFields = [
      ["compName", val.compName],
      ["outputPath", val.outputPath],
      ["outputDir", val.outputDir],
      ["outputModuleTemplate", val.outputModuleTemplate],
    ] as const;

    for (const [field, value] of nulCheckedFields) {
      if (value !== undefined && value.includes("\0")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} must not contain NUL bytes`,
        });
      }
    }

    if (val.templateName !== undefined) {
      validateSafeTemplateName(val.templateName, ctx);
    }

    if (val.format !== "mogrt") {
      if (val.templateName !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["templateName"],
          message: "templateName is only supported when format is 'mogrt'",
        });
      }
      if (val.essentialProperties !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["essentialProperties"],
          message: "essentialProperties is only supported when format is 'mogrt'",
        });
      }
      if (val.posterTimeSec !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["posterTimeSec"],
          message: "posterTimeSec is only supported when format is 'mogrt'",
        });
      }
    }
  });
export type AeRenderOverlayParams = z.infer<typeof AeRenderOverlayParamsSchema>;

export const AeRenderOverlayResultSchema = z
  .object({
    compName: z.string().min(1),
    format: AeOverlayFormatSchema,
    outputPath: z.string().min(1),
    mimeType: z.enum(["video/quicktime", "application/octet-stream"]),
    byteLength: z.number().int().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().finite().positive(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    durationSec: z.number().finite().nonnegative(),
    outputModuleTemplate: z.string().min(1).nullable(),
    usedFallbackFormat: z.boolean().default(false),
    usedSoftwareFallback: z.boolean().default(false),
    alphaVerified: z.boolean().nullable(),
    probe: AeOverlayProbeResultSchema.optional(),
    templateName: z.string().optional(),
    posterPatched: z.boolean().optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeRenderOverlayResult = z.infer<typeof AeRenderOverlayResultSchema>;

export const AeLayoutActionSchema = z.enum([
  "get_bounds",
  "set_anchor",
  "align_layers",
  "distribute_layers",
  "resize_comp",
]);
export type AeLayoutAction = z.infer<typeof AeLayoutActionSchema>;

export const AeLayoutAnchorPresetSchema = z.enum([
  "top_left",
  "top_center",
  "top_right",
  "middle_left",
  "center",
  "middle_right",
  "bottom_left",
  "bottom_center",
  "bottom_right",
]);
export type AeLayoutAnchorPreset = z.infer<typeof AeLayoutAnchorPresetSchema>;

export const AeLayoutAlignTargetSchema = z.enum([
  "left",
  "center_x",
  "right",
  "top",
  "center_y",
  "bottom",
  "center",
]);
export type AeLayoutAlignTarget = z.infer<typeof AeLayoutAlignTargetSchema>;

export const AeLayoutReferenceSchema = z.enum(["comp", "selection", "safe_title", "safe_action"]);
export type AeLayoutReference = z.infer<typeof AeLayoutReferenceSchema>;

export const AeLayoutDistributeAxisSchema = z.enum(["horizontal", "vertical"]);
export type AeLayoutDistributeAxis = z.infer<typeof AeLayoutDistributeAxisSchema>;

export const AeLayoutDistributeModeSchema = z.enum(["gaps", "centers"]);
export type AeLayoutDistributeMode = z.infer<typeof AeLayoutDistributeModeSchema>;

export const AeLayoutScaleLayersModeSchema = z.enum(["none", "fit", "fill"]);
export type AeLayoutScaleLayersMode = z.infer<typeof AeLayoutScaleLayersModeSchema>;

export const AeLayoutRectSchema = z
  .object({
    left: z.number().finite(),
    top: z.number().finite(),
    width: z.number().finite().nonnegative(),
    height: z.number().finite().nonnegative(),
    right: z.number().finite(),
    bottom: z.number().finite(),
    centerX: z.number().finite(),
    centerY: z.number().finite(),
  })
  .strict();
export type AeLayoutRect = z.infer<typeof AeLayoutRectSchema>;

export const AeLayoutLayerBoundsSchema = z
  .object({
    layerIndex: z.number().int().positive(),
    layerName: z.string(),
    time: z.number().finite(),
    localRect: AeLayoutRectSchema,
    compBounds: AeLayoutRectSchema,
  })
  .strict();
export type AeLayoutLayerBounds = z.infer<typeof AeLayoutLayerBoundsSchema>;

export const AeLayoutUpdatedLayerSchema = z
  .object({
    layerIndex: z.number().int().positive(),
    layerName: z.string(),
    anchorPoint: AeVec2Schema.optional(),
    deltaPosition: AeVec2Schema.optional(),
    keyframesUpdated: z.number().int().nonnegative().optional(),
  })
  .strict();
export type AeLayoutUpdatedLayer = z.infer<typeof AeLayoutUpdatedLayerSchema>;

export const AeLayoutParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    action: AeLayoutActionSchema,
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    layerIndices: z.array(z.number().int().positive()).min(1).optional(),
    time: z.number().finite().optional(),
    includeExtents: z.boolean().default(true),
    anchorPreset: AeLayoutAnchorPresetSchema.optional(),
    anchorPoint: AeVec2Schema.optional(),
    preserveVisualPosition: z.boolean().default(true),
    align: AeLayoutAlignTargetSchema.optional(),
    reference: AeLayoutReferenceSchema.default("comp"),
    marginPx: z.number().finite().nonnegative().default(0),
    axis: AeLayoutDistributeAxisSchema.optional(),
    mode: AeLayoutDistributeModeSchema.default("gaps"),
    spacingPx: z.number().finite().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    anchorPin: AeLayoutAnchorPresetSchema.default("center"),
    scaleLayers: AeLayoutScaleLayersModeSchema.default("none"),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.compName !== undefined && val.compName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["compName"],
        message: "compName must not contain NUL bytes",
      });
    }
    if (val.layerName !== undefined && val.layerName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["layerName"],
        message: "layerName must not contain NUL bytes",
      });
    }
    if (val.action === "align_layers" && val.align === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["align"],
        message: "align is required when action is 'align_layers'",
      });
    }
    if (val.action === "distribute_layers") {
      if (val.axis === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["axis"],
          message: "axis is required when action is 'distribute_layers'",
        });
      }
      if (val.layerIndices !== undefined && val.layerIndices.length < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["layerIndices"],
          message: "distribute_layers requires at least 2 layers",
        });
      }
    }
    if (val.action === "resize_comp") {
      if (val.width === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["width"],
          message: "width is required when action is 'resize_comp'",
        });
      }
      if (val.height === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["height"],
          message: "height is required when action is 'resize_comp'",
        });
      }
    }
  });
export type AeLayoutParams = z.infer<typeof AeLayoutParamsSchema>;

export const AeLayoutResultSchema = z
  .object({
    action: AeLayoutActionSchema,
    compName: z.string().min(1),
    compWidth: z.number().int().positive(),
    compHeight: z.number().int().positive(),
    time: z.number().finite(),
    bounds: z.array(AeLayoutLayerBoundsSchema).optional(),
    updatedLayers: z.array(AeLayoutUpdatedLayerSchema).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeLayoutResult = z.infer<typeof AeLayoutResultSchema>;

const UNSCRIPTED_VECTOR_GRADIENT_MSG =
  "ADBE Vector Grad Colors is unscriptable in After Effects ExtendScript; use ae_apply_effect with 'ADBE Ramp' or 'ADBE 4ColorGradient' instead.";

function isForbiddenGradientMatchName(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.includes("adbe vector grad colors") ||
    lower.includes("adbe vector graphic - g-fill") ||
    lower.includes("adbe vector graphic - g-stroke")
  );
}

export const AeShapeOpsActionSchema = z.enum([
  "add_group",
  "add_operator",
  "set_stroke_style",
  "create_from_text",
  "create_from_vector",
  "apply_layer_style",
]);
export type AeShapeOpsAction = z.infer<typeof AeShapeOpsActionSchema>;

export const AeStrokeLineCapSchema = z.enum(["butt", "round", "projecting"]);
export type AeStrokeLineCap = z.infer<typeof AeStrokeLineCapSchema>;

export const AeStrokeLineJoinSchema = z.enum(["miter", "round", "bevel"]);
export type AeStrokeLineJoin = z.infer<typeof AeStrokeLineJoinSchema>;

export const AeShapeStrokeStyleSchema = z
  .object({
    color: AeColorRgbSchema.optional(),
    width: z.number().finite().nonnegative().optional(),
    opacity: z.number().finite().min(0).max(100).optional(),
    lineCap: AeStrokeLineCapSchema.optional(),
    lineJoin: AeStrokeLineJoinSchema.optional(),
    miterLimit: z.number().finite().positive().optional(),
    dashes: z.array(z.number().finite().nonnegative()).max(6).optional(),
    dashOffset: z.number().finite().optional(),
    strokeType: z.enum(["solid", "gradient"]).optional(),
  })
  .strict();
export type AeShapeStrokeStyle = z.infer<typeof AeShapeStrokeStyleSchema>;

export const AeShapeFillStyleSchema = z
  .object({
    color: AeColorRgbSchema.optional(),
    opacity: z.number().finite().min(0).max(100).optional(),
    fillType: z.enum(["solid", "gradient"]).optional(),
  })
  .strict();
export type AeShapeFillStyle = z.infer<typeof AeShapeFillStyleSchema>;

export const AeShapeGroupTransformSchema = z
  .object({
    anchorPoint: AeVec2Schema.optional(),
    position: AeVec2Schema.optional(),
    scale: AeVec2Schema.optional(),
    rotation: z.number().finite().optional(),
    opacity: z.number().finite().min(0).max(100).optional(),
    skew: z.number().finite().optional(),
    skewAxis: z.number().finite().optional(),
  })
  .strict();
export type AeShapeGroupTransform = z.infer<typeof AeShapeGroupTransformSchema>;

export const AeShapeOperatorTypeSchema = z.enum([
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
]);
export type AeShapeOperatorType = z.infer<typeof AeShapeOperatorTypeSchema>;

export const AeShapeOperatorSpecSchema = z
  .object({
    type: AeShapeOperatorTypeSchema,
    name: z.string().min(1).optional(),
    start: z.number().finite().min(0).max(100).optional(),
    end: z.number().finite().min(0).max(100).optional(),
    offset: z.number().finite().optional(),
    trimMultipleShapes: z.enum(["simultaneously", "individually"]).optional(),
    copies: z.number().finite().min(0).optional(),
    composite: z.enum(["below", "above"]).optional(),
    startOpacity: z.number().finite().min(0).max(100).optional(),
    endOpacity: z.number().finite().min(0).max(100).optional(),
    radius: z.number().finite().nonnegative().optional(),
    mergeMode: z
      .enum(["merge", "add", "subtract", "intersect", "exclude_intersections"])
      .optional(),
    amount: z.number().finite().optional(),
    lineJoin: AeStrokeLineJoinSchema.optional(),
    miterLimit: z.number().finite().positive().optional(),
    copyOffset: z.number().finite().optional(),
    size: z.number().finite().nonnegative().optional(),
    detail: z.number().finite().nonnegative().optional(),
    points: z.enum(["corner", "smooth"]).optional(),
    wigglesPerSecond: z.number().finite().nonnegative().optional(),
    correlation: z.number().finite().min(0).max(100).optional(),
    temporalPhase: z.number().finite().optional(),
    spatialPhase: z.number().finite().optional(),
    randomSeed: z.number().finite().optional(),
    ridgesPerSegment: z.number().finite().nonnegative().optional(),
    angle: z.number().finite().optional(),
    center: AeVec2Schema.optional(),
    transform: AeShapeGroupTransformSchema.optional(),
  })
  .strict();
export type AeShapeOperatorSpec = z.infer<typeof AeShapeOperatorSpecSchema>;

export const AeShapePathPrimitiveSchema = z
  .object({
    type: z.enum(["rect", "ellipse", "star", "polygon", "path"]),
    name: z.string().min(1).optional(),
    size: AeVec2PositiveSchema.optional(),
    position: AeVec2Schema.optional(),
    roundness: z.number().finite().nonnegative().optional(),
    points: z.number().int().min(3).max(100).optional(),
    outerRadius: z.number().finite().positive().optional(),
    innerRadius: z.number().finite().positive().optional(),
    vertices: z.array(AeVec2Schema).min(2).optional(),
    inTangents: z.array(AeVec2Schema).optional(),
    outTangents: z.array(AeVec2Schema).optional(),
    closed: z.boolean().optional(),
  })
  .strict();
export type AeShapePathPrimitive = z.infer<typeof AeShapePathPrimitiveSchema>;

export const AeShapeGroupInputSchema = z
  .object({
    name: z.string().min(1).optional(),
    shapes: z.array(AeShapePathPrimitiveSchema).min(1),
    fill: AeShapeFillStyleSchema.optional(),
    stroke: AeShapeStrokeStyleSchema.optional(),
    operators: z.array(AeShapeOperatorSpecSchema).optional(),
    transform: AeShapeGroupTransformSchema.optional(),
  })
  .strict();
export type AeShapeGroupInput = z.infer<typeof AeShapeGroupInputSchema>;

export const AeLayerStyleNameSchema = z.enum([
  "drop_shadow",
  "inner_shadow",
  "outer_glow",
  "inner_glow",
  "bevel_emboss",
  "satin",
  "color_overlay",
  "gradient_overlay",
  "stroke",
]);
export type AeLayerStyleName = z.infer<typeof AeLayerStyleNameSchema>;

export const AeShapeOpsParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    action: AeShapeOpsActionSchema,
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    createLayer: z.boolean().default(false),
    newLayerName: z.string().min(1).optional(),
    originCompTopLeft: z.boolean().default(false),
    groups: z.array(AeShapeGroupInputSchema).min(1).optional(),
    groupIndex: z.number().int().positive().optional(),
    groupName: z.string().min(1).optional(),
    operators: z.array(AeShapeOperatorSpecSchema).min(1).optional(),
    stroke: AeShapeStrokeStyleSchema.optional(),
    layerStyle: AeLayerStyleNameSchema.optional(),
    styleParams: z.record(z.string(), z.unknown()).optional(),
    rawMatchName: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const nulFields = [
      ["compName", val.compName],
      ["layerName", val.layerName],
      ["newLayerName", val.newLayerName],
      ["groupName", val.groupName],
      ["rawMatchName", val.rawMatchName],
    ] as const;

    for (const [field, value] of nulFields) {
      if (value !== undefined && value.includes("\0")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} must not contain NUL bytes`,
        });
      }
    }

    if (val.rawMatchName !== undefined && isForbiddenGradientMatchName(val.rawMatchName)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rawMatchName"],
        message: UNSCRIPTED_VECTOR_GRADIENT_MSG,
      });
    }

    if (val.stroke?.strokeType === "gradient") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stroke", "strokeType"],
        message: UNSCRIPTED_VECTOR_GRADIENT_MSG,
      });
    }

    if (val.groups !== undefined) {
      for (let i = 0; i < val.groups.length; i += 1) {
        const group = val.groups[i]!;
        if (group.name !== undefined && group.name.includes("\0")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["groups", i, "name"],
            message: "group name must not contain NUL bytes",
          });
        }
        if (group.fill?.fillType === "gradient") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["groups", i, "fill", "fillType"],
            message: UNSCRIPTED_VECTOR_GRADIENT_MSG,
          });
        }
        if (group.stroke?.strokeType === "gradient") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["groups", i, "stroke", "strokeType"],
            message: UNSCRIPTED_VECTOR_GRADIENT_MSG,
          });
        }
        if (group.operators !== undefined) {
          for (let j = 0; j < group.operators.length; j += 1) {
            const opName = group.operators[j]?.name;
            if (opName !== undefined && isForbiddenGradientMatchName(opName)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["groups", i, "operators", j, "name"],
                message: UNSCRIPTED_VECTOR_GRADIENT_MSG,
              });
            }
          }
        }
      }
    }

    if (val.operators !== undefined) {
      for (let i = 0; i < val.operators.length; i += 1) {
        const opName = val.operators[i]?.name;
        if (opName !== undefined && isForbiddenGradientMatchName(opName)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["operators", i, "name"],
            message: UNSCRIPTED_VECTOR_GRADIENT_MSG,
          });
        }
      }
    }

    if (val.action === "add_group" && val.groups === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["groups"],
        message: "groups is required when action is 'add_group'",
      });
    }
    if (val.action === "add_operator" && val.operators === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["operators"],
        message: "operators is required when action is 'add_operator'",
      });
    }
    if (val.action === "set_stroke_style" && val.stroke === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stroke"],
        message: "stroke is required when action is 'set_stroke_style'",
      });
    }
    if (val.action === "apply_layer_style" && val.layerStyle === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["layerStyle"],
        message: "layerStyle is required when action is 'apply_layer_style'",
      });
    }
  });
export type AeShapeOpsParams = z.infer<typeof AeShapeOpsParamsSchema>;

export const AeShapeOpsResultSchema = z
  .object({
    action: AeShapeOpsActionSchema,
    compName: z.string().min(1),
    layer: AeLayerSummarySchema,
    groupsAdded: z.array(z.string()).default([]),
    operatorsAdded: z.array(z.string()).default([]),
    appliedLayerStyle: AeLayerStyleNameSchema.optional(),
    appliedStyleParams: z.array(z.string()).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeShapeOpsResult = z.infer<typeof AeShapeOpsResultSchema>;

export const AeScene3dActionSchema = z.enum([
  "inspect_scene",
  "set_comp_renderer",
  "setup_camera",
  "camera_move",
  "setup_light",
]);
export type AeScene3dAction = z.infer<typeof AeScene3dActionSchema>;

export const AeComp3dRendererSchema = z.enum(["classic_3d", "cinema_4d", "advanced_3d"]);
export type AeComp3dRenderer = z.infer<typeof AeComp3dRendererSchema>;

export const AeCameraTypeSchema = z.enum(["one_node", "two_node"]);
export type AeCameraType = z.infer<typeof AeCameraTypeSchema>;

export const AeCameraMoveTypeSchema = z.enum([
  "dolly",
  "truck",
  "pedestal",
  "orbit",
  "rack_focus",
  "waypoints",
]);
export type AeCameraMoveType = z.infer<typeof AeCameraMoveTypeSchema>;

export const AeCameraEaseSchema = z.enum(["linear", "ease_in_out", "ease_out", "ease_in"]);
export type AeCameraEase = z.infer<typeof AeCameraEaseSchema>;

export const AeLightFalloffSchema = z.enum(["none", "smooth", "inverse_square_clamped"]);
export type AeLightFalloff = z.infer<typeof AeLightFalloffSchema>;

export const AeCameraWaypointSchema = z
  .object({
    time: z.number().finite(),
    position: AeVec3Schema,
    pointOfInterest: AeVec3Schema.optional(),
    zoom: z.number().finite().positive().optional(),
    focusDistance: z.number().finite().positive().optional(),
  })
  .strict();
export type AeCameraWaypoint = z.infer<typeof AeCameraWaypointSchema>;

export const AeCameraHandheldSchema = z
  .object({
    frequency: z.number().finite().positive().default(1.2),
    amplitude: z.number().finite().nonnegative().default(8),
    rotationAmplitude: z.number().finite().nonnegative().default(0.4),
  })
  .strict();
export type AeCameraHandheld = z.infer<typeof AeCameraHandheldSchema>;

export const AeScene3dParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    action: AeScene3dActionSchema,
    layerIndex: z.number().int().positive().optional(),
    layerName: z.string().min(1).optional(),
    renderer: AeComp3dRendererSchema.optional(),
    createLayer: z.boolean().default(false),
    newLayerName: z.string().min(1).optional(),
    cameraType: AeCameraTypeSchema.optional(),
    zoom: z.number().finite().positive().optional(),
    focalLength: z.number().finite().positive().optional(),
    filmSizeMm: z.number().finite().positive().default(36),
    fovDegrees: z.number().finite().gt(1).lt(179).optional(),
    depthOfField: z.boolean().optional(),
    focusDistance: z.number().finite().positive().optional(),
    aperture: z.number().finite().nonnegative().optional(),
    blurLevel: z.number().finite().min(0).max(1000).optional(),
    focusOnLayerIndex: z.number().int().positive().optional(),
    focusOnLayerName: z.string().min(1).optional(),
    lookAtLayerIndex: z.number().int().positive().optional(),
    lookAtLayerName: z.string().min(1).optional(),
    position: AeVec3Schema.optional(),
    pointOfInterest: AeVec3Schema.optional(),
    moveType: AeCameraMoveTypeSchema.optional(),
    startTime: z.number().finite().optional(),
    duration: z.number().finite().positive().default(2),
    ease: AeCameraEaseSchema.default("ease_in_out"),
    distance: z.number().finite().optional(),
    lockPointOfInterest: z.boolean().default(false),
    orbitCenter: AeVec3Schema.optional(),
    yawDegrees: z.number().finite().optional(),
    pitchDegrees: z.number().finite().optional(),
    fromFocusDistance: z.number().finite().positive().optional(),
    toFocusDistance: z.number().finite().positive().optional(),
    fromLayerIndex: z.number().int().positive().optional(),
    fromLayerName: z.string().min(1).optional(),
    toLayerIndex: z.number().int().positive().optional(),
    toLayerName: z.string().min(1).optional(),
    waypoints: z.array(AeCameraWaypointSchema).min(2).optional(),
    handheld: AeCameraHandheldSchema.optional(),
    lightType: z.enum(["parallel", "spot", "point", "ambient"]).optional(),
    color: AeColorRgbSchema.optional(),
    intensity: z.number().finite().optional(),
    castsShadows: z.boolean().optional(),
    shadowDarkness: z.number().finite().min(0).max(100).optional(),
    shadowDiffusion: z.number().finite().nonnegative().optional(),
    coneAngle: z.number().finite().min(0).max(180).optional(),
    coneFeather: z.number().finite().min(0).max(100).optional(),
    falloff: AeLightFalloffSchema.optional(),
    radius: z.number().finite().nonnegative().optional(),
    falloffDistance: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const nulFields = [
      ["compName", val.compName],
      ["layerName", val.layerName],
      ["newLayerName", val.newLayerName],
      ["focusOnLayerName", val.focusOnLayerName],
      ["lookAtLayerName", val.lookAtLayerName],
      ["fromLayerName", val.fromLayerName],
      ["toLayerName", val.toLayerName],
    ] as const;

    for (const [field, value] of nulFields) {
      if (value !== undefined && value.includes("\0")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} must not contain NUL bytes`,
        });
      }
    }

    if (val.action === "set_comp_renderer" && val.renderer === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["renderer"],
        message: "renderer is required when action is 'set_comp_renderer'",
      });
    }

    if (val.action === "setup_camera") {
      const lensSpecCount =
        (val.zoom !== undefined ? 1 : 0) +
        (val.focalLength !== undefined ? 1 : 0) +
        (val.fovDegrees !== undefined ? 1 : 0);
      if (lensSpecCount > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Provide at most one of zoom, focalLength, or fovDegrees when setting up a camera",
        });
      }
    }

    if (val.action === "camera_move") {
      if (val.moveType === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["moveType"],
          message: "moveType is required when action is 'camera_move'",
        });
      } else if (val.moveType === "waypoints") {
        if (val.waypoints === undefined || val.waypoints.length < 2) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["waypoints"],
            message: "waypoints (at least 2) is required when moveType is 'waypoints'",
          });
        }
      } else if (val.moveType === "rack_focus") {
        const hasFrom =
          val.fromFocusDistance !== undefined ||
          val.fromLayerIndex !== undefined ||
          val.fromLayerName !== undefined;
        const hasTo =
          val.toFocusDistance !== undefined ||
          val.toLayerIndex !== undefined ||
          val.toLayerName !== undefined;
        if (!hasFrom) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["fromFocusDistance"],
            message: "rack_focus requires fromFocusDistance, fromLayerIndex, or fromLayerName",
          });
        }
        if (!hasTo) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["toFocusDistance"],
            message: "rack_focus requires toFocusDistance, toLayerIndex, or toLayerName",
          });
        }
      }
    }
  });
export type AeScene3dParams = z.infer<typeof AeScene3dParamsSchema>;

export const AeScene3dResultSchema = z
  .object({
    action: AeScene3dActionSchema,
    compName: z.string().min(1),
    renderer: z.string().optional(),
    availableRenderers: z.array(z.string()).optional(),
    layer: AeLayerSummarySchema.optional(),
    rigLayers: z.array(AeLayerSummarySchema).default([]),
    cameras: z.array(AeLayerSummarySchema).optional(),
    lights: z.array(AeLayerSummarySchema).optional(),
    threeDLayers: z.array(AeLayerSummarySchema).optional(),
    keyframesSet: z.number().int().nonnegative().optional(),
    appliedFields: z.array(z.string()).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeScene3dResult = z.infer<typeof AeScene3dResultSchema>;

export const AeFontInfoSchema = z
  .object({
    postScriptName: z.string().min(1),
    familyName: z.string(),
    styleName: z.string(),
    location: z.string().optional(),
    technology: z.string().optional(),
    isSubstitute: z.boolean().optional(),
  })
  .strict();
export type AeFontInfo = z.infer<typeof AeFontInfoSchema>;

export const AeListFontsParamsSchema = z
  .object({
    search: z.string().optional(),
    family: z.string().optional(),
    includeSubstitutes: z.boolean().default(false),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(500).default(100),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.search !== undefined && val.search.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["search"],
        message: "search must not contain NUL bytes",
      });
    }
    if (val.family !== undefined && val.family.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["family"],
        message: "family must not contain NUL bytes",
      });
    }
  });
export type AeListFontsParams = z.infer<typeof AeListFontsParamsSchema>;

export const AeListFontsResultSchema = z
  .object({
    available: z.boolean(),
    fonts: z.array(AeFontInfoSchema),
    totalCount: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeListFontsResult = z.infer<typeof AeListFontsResultSchema>;

export const AeSampleCompParamsSchema = z
  .object({
    compId: z.number().int().positive().optional(),
    compName: z.string().min(1).optional(),
    times: z.array(z.number().finite()).min(1).max(30),
    layerIndices: z.array(z.number().int().positive()).min(1).max(50).optional(),
    propertyPaths: z
      .array(z.array(AePropertyPathSegmentSchema).min(1))
      .max(20)
      .default([
        ["ADBE Transform Group", "ADBE Position"],
        ["ADBE Transform Group", "ADBE Scale"],
        ["ADBE Transform Group", "ADBE Opacity"],
      ]),
    preExpression: z.boolean().default(false),
    includeBounds: z.boolean().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.compName !== undefined && val.compName.includes("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["compName"],
        message: "compName must not contain NUL bytes",
      });
    }
    for (let i = 0; i < val.propertyPaths.length; i += 1) {
      const propPath = val.propertyPaths[i]!;
      for (let j = 0; j < propPath.length; j += 1) {
        const segment = propPath[j];
        if (typeof segment === "string" && segment.includes("\0")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["propertyPaths", i, j],
            message: "propertyPaths segment must not contain NUL bytes",
          });
        }
      }
    }
  });
export type AeSampleCompParams = z.infer<typeof AeSampleCompParamsSchema>;

export const AeSampledPropertySchema = z
  .object({
    path: z.array(AePropertyPathSegmentSchema).min(1),
    value: z.unknown().optional(),
    missing: z.boolean().optional(),
  })
  .strict();
export type AeSampledProperty = z.infer<typeof AeSampledPropertySchema>;

export const AeSampledLayerSchema = z
  .object({
    layerIndex: z.number().int().positive(),
    layerName: z.string(),
    layerType: z.string().min(1),
    active: z.boolean(),
    properties: z.array(AeSampledPropertySchema),
    compBounds: AeLayoutRectSchema.optional(),
  })
  .strict();
export type AeSampledLayer = z.infer<typeof AeSampledLayerSchema>;

export const AeCompTimeSampleSchema = z
  .object({
    time: z.number().finite(),
    layers: z.array(AeSampledLayerSchema),
  })
  .strict();
export type AeCompTimeSample = z.infer<typeof AeCompTimeSampleSchema>;

export const AeSampleCompResultSchema = z
  .object({
    compName: z.string().min(1),
    compWidth: z.number().int().positive(),
    compHeight: z.number().int().positive(),
    duration: z.number().finite().nonnegative(),
    frameRate: z.number().finite().positive(),
    times: z.array(z.number().finite()),
    samples: z.array(AeCompTimeSampleSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type AeSampleCompResult = z.infer<typeof AeSampleCompResultSchema>;
