import { z } from "zod";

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
} as const;

export type AeMethod = (typeof AE_METHODS)[keyof typeof AE_METHODS];

export const AeEffectInfoSchema = z.object({
  displayName: z.string().min(1),
  matchName: z.string().min(1),
  category: z.string(),
  version: z.string(),
  isThirdParty: z.boolean(),
});
export type AeEffectInfo = z.infer<typeof AeEffectInfoSchema>;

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
  maxDepth: z.number().int().min(1).max(8).default(4),
  includeTransform: z.boolean().optional(),
  includeEffects: z.boolean().optional(),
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
  kind: z.enum(["solid", "text", "shape", "null", "adjustment"]),
  name: z.string().min(1),
  color: z
    .tuple([
      z.number().finite().min(0).max(1),
      z.number().finite().min(0).max(1),
      z.number().finite().min(0).max(1),
    ])
    .optional(),
  text: z.string().optional(),
  duration: z.number().finite().positive().optional(),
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
    matchName: z.string().min(1).optional(),
    displayName: z.string().min(1).optional(),
  })
  .refine((val) => val.matchName !== undefined || val.displayName !== undefined, {
    message: "Either matchName or displayName must be provided",
  });
export type AeApplyEffectParams = z.infer<typeof AeApplyEffectParamsSchema>;

export const AeApplyEffectResultSchema = z.object({
  compName: z.string(),
  layerIndex: z.number().int().positive(),
  effectName: z.string(),
  effectMatchName: z.string().min(1),
  effectIndex: z.number().int().positive(),
});
export type AeApplyEffectResult = z.infer<typeof AeApplyEffectResultSchema>;

export const AeKeyframeEaseSchema = z.object({
  speed: z.number().finite(),
  influence: z.number().finite().min(0.1).max(100),
});
export type AeKeyframeEase = z.infer<typeof AeKeyframeEaseSchema>;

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
    propertyPath: z.array(z.string().min(1)).min(1),
    value: z.unknown().optional(),
    keyframes: z.array(AeKeyframeInputSchema).optional(),
    expression: z.string().nullable().optional(),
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
  propertyPath: z.array(z.string().min(1)).min(1),
  applied: z.object({
    valueSet: z.boolean(),
    keyframesSet: z.number().int().nonnegative(),
    expressionSet: z.boolean(),
  }),
});
export type AeSetPropertyResult = z.infer<typeof AeSetPropertyResultSchema>;

export const AeUndoLastResultSchema = z.object({
  undone: z.boolean(),
  message: z.string(),
});
export type AeUndoLastResult = z.infer<typeof AeUndoLastResultSchema>;

export const AeCaptureFrameParamsSchema = z.object({
  compId: z.number().int().positive().optional(),
  compName: z.string().min(1).optional(),
  time: z.number().finite().optional(),
  scale: z.number().finite().gt(0).lte(1).default(0.5),
  format: z.enum(["png", "jpeg"]).default("png"),
  quality: z.number().int().min(1).max(100).default(80),
});
export type AeCaptureFrameParams = z.infer<typeof AeCaptureFrameParamsSchema>;

export const AeCaptureFrameResultSchema = z.object({
  mimeType: z.enum(["image/png", "image/jpeg"]),
  base64: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  time: z.number().finite(),
  compName: z.string(),
  byteLength: z.number().int().positive(),
});
export type AeCaptureFrameResult = z.infer<typeof AeCaptureFrameResultSchema>;
