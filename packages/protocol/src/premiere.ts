import { z } from "zod";
import {
  CaptureClipFilmstripSchema,
  CaptureClipModeSchema,
  CaptureClipQaSummarySchema,
  Sha256HexSchema,
  VisionTransferModeSchema,
} from "./live-context.js";

const TICKS_RE = /^\d+$/;
const UNSUPPORTED_SUBTITLE_EXT_RE = /\.(ass|ssa)$/i;
const SRT_EXT_RE = /\.srt$/i;
const ABSOLUTE_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/]|\/)/;
const EPR_EXT_RE = /\.epr$/i;
const MOGRT_EXT_RE = /\.mogrt$/i;

export const PREMIERE_METHODS = {
  HEALTH_CHECK: "premiere.health_check",
  GET_PROJECT_STATE: "premiere.get_project_state",
  GET_TIMELINE_STATE: "premiere.get_timeline_state",
  CHECKPOINT_SEQUENCE: "premiere.checkpoint_sequence",
  IMPORT_MEDIA: "premiere.import_media",
  CREATE_SEQUENCE: "premiere.create_sequence",
  MANAGE_TRACKS: "premiere.manage_tracks",
  PLACE_CLIPS: "premiere.place_clips",
  EDIT_CLIPS: "premiere.edit_clips",
  RAZOR_TIMELINE: "premiere.razor_timeline",
  SET_CLIP_MOTION: "premiere.set_clip_motion",
  APPLY_EFFECT_OR_TRANSITION: "premiere.apply_effect_or_transition",
  MANAGE_MARKERS: "premiere.manage_markers",
  CREATE_CAPTION_TRACK: "premiere.create_caption_track",
  CAPTURE_FRAME: "premiere.capture_frame",
  EXPORT_SEQUENCE: "premiere.export_sequence",
  LIST_INSTALLED_ASSETS: "premiere.list_installed_assets",
  INSPECT_CLIP_EFFECTS: "premiere.inspect_clip_effects",
  GET_LIVE_CONTEXT: "premiere.get_live_context",
  PLACE_MOGRT: "premiere.place_mogrt",
  BATCH_EXECUTE: "premiere.batch_execute",
  CAPTURE_CLIP: "premiere.capture_clip",
  GET_EDIT_CONTEXT: "premiere.get_edit_context",
} as const;

export type PremiereMethod = (typeof PREMIERE_METHODS)[keyof typeof PREMIERE_METHODS];

export const PremiereMediaTypeSchema = z.enum(["video", "audio"]);
export type PremiereMediaType = z.infer<typeof PremiereMediaTypeSchema>;

export const PremiereCommitStateSchema = z.enum([
  "verified",
  "not_applied",
  "committed_unverified",
]);
export type PremiereCommitState = z.infer<typeof PremiereCommitStateSchema>;

export const PremiereTrackRefSchema = z
  .object({
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
  })
  .strict();
export type PremiereTrackRef = z.infer<typeof PremiereTrackRefSchema>;

export const PremiereClipTargetSchema = z
  .object({
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
    clipIndex: z.number().int().nonnegative().optional(),
    startTicks: z
      .string()
      .regex(TICKS_RE, "startTicks must be a non-negative integer tick string")
      .optional(),
  })
  .strict()
  .refine((val) => val.clipIndex !== undefined || val.startTicks !== undefined, {
    message: "Either clipIndex or startTicks must be provided to identify a clip",
  });
export type PremiereClipTarget = z.infer<typeof PremiereClipTargetSchema>;

export const PremiereSequenceSummarySchema = z
  .object({
    sequenceId: z.string().min(1),
    name: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    frameRate: z.number().finite().positive(),
    timebaseTicks: z.string().regex(TICKS_RE),
    durationSec: z.number().finite().nonnegative(),
    videoTrackCount: z.number().int().nonnegative(),
    audioTrackCount: z.number().int().nonnegative(),
  })
  .strict();
export type PremiereSequenceSummary = z.infer<typeof PremiereSequenceSummarySchema>;

export const PremiereProjectItemSummarySchema = z
  .object({
    nodeId: z.string().min(1),
    name: z.string(),
    type: z.enum(["clip", "bin", "sequence", "root", "file", "unknown"]),
    mediaPath: z.string().nullable().optional(),
    binPath: z.string().optional(),
    childrenCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export type PremiereProjectItemSummary = z.infer<typeof PremiereProjectItemSummarySchema>;

export const PremiereTrackClipSummarySchema = z
  .object({
    clipIndex: z.number().int().nonnegative(),
    name: z.string(),
    nodeId: z.string().nullable().optional(),
    mediaPath: z.string().nullable().optional(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    startTicks: z.string().regex(TICKS_RE),
    endTicks: z.string().regex(TICKS_RE),
    inPointSec: z.number().finite().nonnegative(),
    outPointSec: z.number().finite().nonnegative(),
    disabled: z.boolean(),
    effects: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereTrackClipSummary = z.infer<typeof PremiereTrackClipSummarySchema>;

export const PremiereTrackSummarySchema = z
  .object({
    index: z.number().int().nonnegative(),
    mediaType: PremiereMediaTypeSchema,
    name: z.string(),
    muted: z.boolean(),
    locked: z.boolean(),
    clips: z.array(PremiereTrackClipSummarySchema),
  })
  .strict();
export type PremiereTrackSummary = z.infer<typeof PremiereTrackSummarySchema>;

export const PremiereMarkerSchema = z
  .object({
    guid: z.string().min(1),
    timeSec: z.number().finite().nonnegative(),
    durationSec: z.number().finite().nonnegative(),
    name: z.string(),
    comments: z.string(),
    colorIndex: z.number().int().min(0).max(7).optional(),
  })
  .strict();
export type PremiereMarker = z.infer<typeof PremiereMarkerSchema>;

export const PremiereHealthCheckParamsSchema = z.object({}).strict();
export type PremiereHealthCheckParams = z.infer<typeof PremiereHealthCheckParamsSchema>;

export const PremiereHealthCheckResultSchema = z
  .object({
    ok: z.boolean(),
    appVersion: z.string(),
    qeEnabled: z.boolean(),
    hasActiveProject: z.boolean(),
    activeSequenceName: z.string().nullable(),
    activeSequenceId: z.string().nullable(),
    undoStackIndex: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type PremiereHealthCheckResult = z.infer<typeof PremiereHealthCheckResultSchema>;

export const PremiereGetProjectStateParamsSchema = z
  .object({
    maxItems: z.number().int().min(1).max(1000).default(200),
    includeBins: z.boolean().default(true),
  })
  .strict();
export type PremiereGetProjectStateParams = z.infer<typeof PremiereGetProjectStateParamsSchema>;

export const PremiereGetProjectStateResultSchema = z
  .object({
    projectName: z.string().nullable(),
    projectPath: z.string().nullable(),
    activeSequence: PremiereSequenceSummarySchema.nullable(),
    sequences: z.array(PremiereSequenceSummarySchema),
    items: z.array(PremiereProjectItemSummarySchema),
    totalItems: z.number().int().nonnegative(),
  })
  .strict();
export type PremiereGetProjectStateResult = z.infer<typeof PremiereGetProjectStateResultSchema>;

export const PremiereGetTimelineStateParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    includeMarkers: z.boolean().default(true),
    includeEffects: z.boolean().default(true),
  })
  .strict();
export type PremiereGetTimelineStateParams = z.infer<typeof PremiereGetTimelineStateParamsSchema>;

export const PremiereGetTimelineStateResultSchema = z
  .object({
    sequence: PremiereSequenceSummarySchema,
    playheadSec: z.number().finite().nonnegative(),
    playheadTicks: z.string().regex(TICKS_RE),
    videoTracks: z.array(PremiereTrackSummarySchema),
    audioTracks: z.array(PremiereTrackSummarySchema),
    markers: z.array(PremiereMarkerSchema).default([]),
    undoStackIndex: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type PremiereGetTimelineStateResult = z.infer<typeof PremiereGetTimelineStateResultSchema>;

export const PremiereCheckpointCreateParamsSchema = z
  .object({
    action: z.literal("create"),
    sequenceId: z.string().min(1).optional(),
    label: z.string().min(1).max(120).optional(),
    backupBinName: z.string().trim().min(1).max(64).optional(),
    maxBackups: z.number().int().min(1).max(50).optional(),
  })
  .strict();
export type PremiereCheckpointCreateParams = z.infer<typeof PremiereCheckpointCreateParamsSchema>;

export const PremiereCheckpointUndoParamsSchema = z
  .object({
    action: z.literal("undo"),
    steps: z.number().int().min(1).max(50).default(1),
    expectedUndoStackIndex: z.number().int().nonnegative(),
  })
  .strict();
export type PremiereCheckpointUndoParams = z.infer<typeof PremiereCheckpointUndoParamsSchema>;

export const PremiereCheckpointSequenceParamsSchema = z.discriminatedUnion("action", [
  PremiereCheckpointCreateParamsSchema,
  PremiereCheckpointUndoParamsSchema,
]);
export type PremiereCheckpointSequenceParams = z.infer<
  typeof PremiereCheckpointSequenceParamsSchema
>;

export const PremiereCheckpointSequenceResultSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("create"),
      sourceSequenceId: z.string().min(1),
      checkpointSequenceId: z.string().min(1),
      checkpointName: z.string().min(1),
      videoTrackCount: z.number().int().nonnegative(),
      audioTrackCount: z.number().int().nonnegative(),
      clipCount: z.number().int().nonnegative(),
      undoStackIndex: z.number().int().nonnegative().nullable().optional(),
      backupBinPath: z.string().min(1).optional(),
      prunedCount: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("undo"),
      undoneSteps: z.number().int().nonnegative(),
      previousUndoStackIndex: z.number().int().nonnegative(),
      currentUndoStackIndex: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type PremiereCheckpointSequenceResult = z.infer<
  typeof PremiereCheckpointSequenceResultSchema
>;

export const PremiereImportMediaParamsSchema = z
  .object({
    files: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .refine((filePath) => !UNSUPPORTED_SUBTITLE_EXT_RE.test(filePath), {
            message:
              "Premiere Pro cannot import .ass/.ssa subtitle files without blocking dialogs; convert to .srt and use premiere.create_caption_track instead",
          }),
      )
      .min(1),
    targetBinPath: z.string().min(1).optional(),
  })
  .strict();
export type PremiereImportMediaParams = z.infer<typeof PremiereImportMediaParamsSchema>;

export const PremiereImportMediaResultSchema = z
  .object({
    imported: z.array(PremiereProjectItemSummarySchema),
    targetBinPath: z.string().nullable(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereImportMediaResult = z.infer<typeof PremiereImportMediaResultSchema>;

export const PremiereCreateSequenceParamsSchema = z
  .object({
    name: z.string().trim().min(1),
    mode: z.enum(["preset", "from_clips", "clone"]),
    presetPath: z.string().trim().min(1).optional(),
    clipNodeIds: z.array(z.string().min(1)).min(1).optional(),
    sourceSequenceId: z.string().min(1).optional(),
    clearContents: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === "preset" && !val.presetPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["presetPath"],
        message: "presetPath is required when mode is 'preset'",
      });
    }
    if (val.mode === "from_clips" && (!val.clipNodeIds || val.clipNodeIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["clipNodeIds"],
        message: "clipNodeIds must contain at least one clip nodeId when mode is 'from_clips'",
      });
    }
  });
export type PremiereCreateSequenceParams = z.infer<typeof PremiereCreateSequenceParamsSchema>;

export const PremiereCreateSequenceResultSchema = z
  .object({
    sequence: PremiereSequenceSummarySchema,
    mode: z.enum(["preset", "from_clips", "clone"]),
  })
  .strict();
export type PremiereCreateSequenceResult = z.infer<typeof PremiereCreateSequenceResultSchema>;

export const PremiereManageTracksParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    action: z.enum(["add", "delete", "set_state"]),
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative().optional(),
    count: z.number().int().min(1).max(32).optional(),
    muted: z.boolean().optional(),
    locked: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.action === "delete" || val.action === "set_state") && val.trackIndex === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["trackIndex"],
        message: `trackIndex is required when action is '${val.action}'`,
      });
    }
    if (val.action === "set_state" && val.muted === undefined && val.locked === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "At least one of muted or locked must be provided when action is 'set_state'",
      });
    }
  });
export type PremiereManageTracksParams = z.infer<typeof PremiereManageTracksParamsSchema>;

export const PremiereManageTracksResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    action: z.enum(["add", "delete", "set_state"]),
    mediaType: PremiereMediaTypeSchema,
    previousTrackCount: z.number().int().nonnegative(),
    currentTrackCount: z.number().int().nonnegative(),
    trackIndex: z.number().int().nonnegative().optional(),
    muted: z.boolean().optional(),
    locked: z.boolean().optional(),
    usedQeFallback: z.boolean().optional(),
    undoStackBefore: z.number().int().nonnegative().optional(),
    undoStackAfter: z.number().int().nonnegative().optional(),
    commitState: PremiereCommitStateSchema.optional(),
  })
  .strict();
export type PremiereManageTracksResult = z.infer<typeof PremiereManageTracksResultSchema>;

export const PremierePlaceClipItemSchema = z
  .object({
    projectItemNodeId: z.string().min(1),
    trackIndex: z.number().int().nonnegative(),
    mediaType: PremiereMediaTypeSchema,
    timeSec: z.number().finite().nonnegative(),
    sourceInSec: z.number().finite().nonnegative().optional(),
    sourceOutSec: z.number().finite().nonnegative().optional(),
    linkAudio: z.boolean().default(true),
  })
  .strict()
  .refine(
    (val) =>
      val.sourceInSec === undefined ||
      val.sourceOutSec === undefined ||
      val.sourceOutSec > val.sourceInSec,
    {
      message: "sourceOutSec must be greater than sourceInSec",
      path: ["sourceOutSec"],
    },
  );
export type PremierePlaceClipItem = z.infer<typeof PremierePlaceClipItemSchema>;

export const PremierePlaceClipsParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    mode: z.enum(["overwrite", "insert"]).default("overwrite"),
    items: z.array(PremierePlaceClipItemSchema).min(1).max(100),
  })
  .strict();
export type PremierePlaceClipsParams = z.infer<typeof PremierePlaceClipsParamsSchema>;

export const PremierePlacedClipResultItemSchema = z
  .object({
    index: z.number().int().nonnegative(),
    projectItemNodeId: z.string().min(1),
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    startTicks: z.string().regex(TICKS_RE),
    endTicks: z.string().regex(TICKS_RE),
    linkedAudioRemoved: z.boolean().optional(),
  })
  .strict();
export type PremierePlacedClipResultItem = z.infer<typeof PremierePlacedClipResultItemSchema>;

export const PremierePlaceClipsResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    mode: z.enum(["overwrite", "insert"]),
    placed: z.array(PremierePlacedClipResultItemSchema),
    warnings: z.array(z.string()).default([]),
    undoStackBefore: z.number().int().nonnegative().optional(),
    undoStackAfter: z.number().int().nonnegative().optional(),
    commitState: PremiereCommitStateSchema.optional(),
  })
  .strict();
export type PremierePlaceClipsResult = z.infer<typeof PremierePlaceClipsResultSchema>;

export const PremiereEditClipsParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    action: z.enum(["trim", "move", "set_enabled", "remove"]),
    target: PremiereClipTargetSchema,
    startSec: z.number().finite().nonnegative().optional(),
    endSec: z.number().finite().nonnegative().optional(),
    inPointSec: z.number().finite().nonnegative().optional(),
    outPointSec: z.number().finite().nonnegative().optional(),
    enabled: z.boolean().optional(),
    ripple: z.boolean().optional(),
    alignToVideo: z.boolean().optional(),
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
    if (
      val.inPointSec !== undefined &&
      val.outPointSec !== undefined &&
      val.outPointSec <= val.inPointSec
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["outPointSec"],
        message: "outPointSec must be greater than inPointSec",
      });
    }
    if (val.action === "set_enabled" && val.enabled === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["enabled"],
        message: "enabled is required when action is 'set_enabled'",
      });
    }
    if (val.action === "move" && val.startSec === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["startSec"],
        message: "startSec is required when action is 'move'",
      });
    }
    if (
      val.action === "trim" &&
      val.startSec === undefined &&
      val.endSec === undefined &&
      val.inPointSec === undefined &&
      val.outPointSec === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "At least one of startSec, endSec, inPointSec, or outPointSec is required for 'trim'",
      });
    }
  });
export type PremiereEditClipsParams = z.infer<typeof PremiereEditClipsParamsSchema>;

export const PremiereEditClipsResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    action: z.enum(["trim", "move", "set_enabled", "remove"]),
    verified: z.boolean(),
    clip: PremiereTrackClipSummarySchema.nullable().optional(),
    warnings: z.array(z.string()).default([]),
    undoStackBefore: z.number().int().nonnegative().optional(),
    undoStackAfter: z.number().int().nonnegative().optional(),
    commitState: PremiereCommitStateSchema.optional(),
  })
  .strict();
export type PremiereEditClipsResult = z.infer<typeof PremiereEditClipsResultSchema>;

export const PremiereRazorTimelineParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    timeSec: z.number().finite().nonnegative(),
    tracks: z.array(PremiereTrackRefSchema).min(1).optional(),
  })
  .strict();
export type PremiereRazorTimelineParams = z.infer<typeof PremiereRazorTimelineParamsSchema>;

export const PremiereRazorTimelineResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    timeSec: z.number().finite().nonnegative(),
    timecode: z.string().min(1),
    tracksSplit: z.array(PremiereTrackRefSchema),
    clipsCreated: z.number().int().nonnegative(),
  })
  .strict();
export type PremiereRazorTimelineResult = z.infer<typeof PremiereRazorTimelineResultSchema>;

export const PremiereMotionKeyframeSchema = z
  .object({
    property: z.enum([
      "position",
      "scale",
      "scaleWidth",
      "rotation",
      "anchorPoint",
      "opacity",
      "volumeDb",
    ]),
    timeOffsetSec: z.number().finite().nonnegative(),
    value: z.union([z.number().finite(), z.array(z.number().finite()).length(2)]),
    interpolation: z.enum(["linear", "bezier", "hold"]).default("linear"),
  })
  .strict();
export type PremiereMotionKeyframe = z.infer<typeof PremiereMotionKeyframeSchema>;

export const PremiereClipMotionItemSchema = z
  .object({
    target: PremiereClipTargetSchema,
    position: z.array(z.number().finite()).length(2).optional(),
    anchorPoint: z.array(z.number().finite()).length(2).optional(),
    scale: z.number().finite().positive().optional(),
    scaleWidth: z.number().finite().positive().optional(),
    uniformScale: z.boolean().optional(),
    rotation: z.number().finite().optional(),
    opacity: z.number().finite().min(0).max(100).optional(),
    volumeDb: z.number().finite().optional(),
    keyframes: z.array(PremiereMotionKeyframeSchema).min(1).optional(),
  })
  .strict()
  .refine(
    (val) =>
      val.position !== undefined ||
      val.anchorPoint !== undefined ||
      val.scale !== undefined ||
      val.scaleWidth !== undefined ||
      val.uniformScale !== undefined ||
      val.rotation !== undefined ||
      val.opacity !== undefined ||
      val.volumeDb !== undefined ||
      val.keyframes !== undefined,
    {
      message: "At least one motion, opacity, volume, or keyframe property must be provided",
    },
  );
export type PremiereClipMotionItem = z.infer<typeof PremiereClipMotionItemSchema>;

export const PremiereSetClipMotionParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    items: z.array(PremiereClipMotionItemSchema).min(1).max(100),
  })
  .strict();
export type PremiereSetClipMotionParams = z.infer<typeof PremiereSetClipMotionParamsSchema>;

export const PremiereSetClipMotionResultItemSchema = z
  .object({
    index: z.number().int().nonnegative(),
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
    updatedProperties: z.array(z.string()),
    keyframesSet: z.number().int().nonnegative(),
  })
  .strict();
export type PremiereSetClipMotionResultItem = z.infer<typeof PremiereSetClipMotionResultItemSchema>;

export const PremiereSetClipMotionResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    updated: z.array(PremiereSetClipMotionResultItemSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereSetClipMotionResult = z.infer<typeof PremiereSetClipMotionResultSchema>;

export const PremiereApplyEffectOrTransitionParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    kind: z.enum(["effect", "transition"]),
    action: z.enum(["apply", "set", "remove"]).default("apply"),
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
    clipIndex: z.number().int().nonnegative().optional(),
    startTicks: z
      .string()
      .regex(TICKS_RE, "startTicks must be a non-negative integer tick string")
      .optional(),
    name: z.string().trim().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
    lumetriLutPath: z.string().trim().min(1).optional(),
    edge: z.enum(["start", "end"]).optional(),
    durationSec: z.number().finite().positive().optional(),
    lumetriSection: z
      .enum(["basic", "creative", "curves", "color_wheels", "hsl_secondary", "vignette"])
      .optional(),
    delta: z.boolean().optional(),
  })
  .strict();
export type PremiereApplyEffectOrTransitionParams = z.infer<
  typeof PremiereApplyEffectOrTransitionParamsSchema
>;

export const PremiereApplyEffectOrTransitionResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    kind: z.enum(["effect", "transition"]),
    action: z.enum(["apply", "set", "remove"]),
    name: z.string().min(1),
    verified: z.boolean(),
    componentCountBefore: z.number().int().nonnegative().optional(),
    componentCountAfter: z.number().int().nonnegative().optional(),
    warnings: z.array(z.string()).default([]),
    undoStackBefore: z.number().int().nonnegative().optional(),
    undoStackAfter: z.number().int().nonnegative().optional(),
    commitState: PremiereCommitStateSchema.optional(),
  })
  .strict();
export type PremiereApplyEffectOrTransitionResult = z.infer<
  typeof PremiereApplyEffectOrTransitionResultSchema
>;

export const PremiereManageMarkersParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    action: z.enum(["list", "add", "update", "delete"]),
    guid: z.string().min(1).optional(),
    timeSec: z.number().finite().nonnegative().optional(),
    durationSec: z.number().finite().nonnegative().optional(),
    name: z.string().optional(),
    comments: z.string().optional(),
    colorIndex: z.number().int().min(0).max(7).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.action === "add" && val.timeSec === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["timeSec"],
        message: "timeSec is required when action is 'add'",
      });
    }
    if ((val.action === "update" || val.action === "delete") && !val.guid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["guid"],
        message: `guid is required when action is '${val.action}'`,
      });
    }
  });
export type PremiereManageMarkersParams = z.infer<typeof PremiereManageMarkersParamsSchema>;

export const PremiereManageMarkersResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    action: z.enum(["list", "add", "update", "delete"]),
    markers: z.array(PremiereMarkerSchema),
    marker: PremiereMarkerSchema.nullable().optional(),
  })
  .strict();
export type PremiereManageMarkersResult = z.infer<typeof PremiereManageMarkersResultSchema>;

export const PremiereCreateCaptionTrackParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    srtPath: z
      .string()
      .trim()
      .min(1)
      .refine((filePath) => SRT_EXT_RE.test(filePath), {
        message: "srtPath must end with .srt (case-insensitive)",
      }),
    startSec: z.number().finite().nonnegative().default(0),
    formatCode: z.number().int().nonnegative().optional(),
  })
  .strict();
export type PremiereCreateCaptionTrackParams = z.infer<
  typeof PremiereCreateCaptionTrackParamsSchema
>;

export const PremiereCreateCaptionTrackResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    srtPath: z.string().min(1),
    startSec: z.number().finite().nonnegative(),
    created: z.boolean(),
    projectItemNodeId: z.string().min(1).optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereCreateCaptionTrackResult = z.infer<
  typeof PremiereCreateCaptionTrackResultSchema
>;

export const PremiereCaptureFrameParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    timeSec: z.number().finite().nonnegative().optional(),
    format: z.enum(["png"]).default("png"),
    transferMode: VisionTransferModeSchema.optional(),
  })
  .strict();
export type PremiereCaptureFrameParams = z.infer<typeof PremiereCaptureFrameParamsSchema>;

export const PremiereCaptureFrameResultSchema = z
  .object({
    mimeType: z.literal("image/png"),
    base64: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    sha256: Sha256HexSchema.optional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    timeSec: z.number().finite().nonnegative(),
    timecode: z.string().min(1),
    sequenceName: z.string().min(1),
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
export type PremiereCaptureFrameResult = z.infer<typeof PremiereCaptureFrameResultSchema>;

export const PremiereExportSequenceParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    outputPath: z.string().trim().min(1),
    presetPath: z
      .string()
      .trim()
      .min(1)
      .refine((filePath) => ABSOLUTE_PATH_RE.test(filePath) && EPR_EXT_RE.test(filePath), {
        message: "presetPath must be an absolute path ending with .epr",
      }),
    range: z.enum(["entire", "in_to_out", "work_area"]).default("entire"),
    removeOnCompletion: z.boolean().optional(),
    startBatch: z.boolean().optional(),
  })
  .strict();
export type PremiereExportSequenceParams = z.infer<typeof PremiereExportSequenceParamsSchema>;

export const PremiereExportSequenceResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    outputPath: z.string().min(1),
    presetPath: z.string().min(1),
    jobId: z.string().min(1).optional(),
    queued: z.boolean(),
    batchStarted: z.boolean(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereExportSequenceResult = z.infer<typeof PremiereExportSequenceResultSchema>;

export const PremiereAssetKindSchema = z.enum([
  "video_effect",
  "audio_effect",
  "video_transition",
  "audio_transition",
  "mogrt",
  "lut",
  "preset",
]);
export type PremiereAssetKind = z.infer<typeof PremiereAssetKindSchema>;

export const PremiereMogrtControlSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    controlType: z
      .enum(["text", "slider", "checkbox", "color", "dropdown", "point", "unknown"])
      .default("unknown"),
    defaultValue: z.unknown().optional(),
  })
  .strict();
export type PremiereMogrtControl = z.infer<typeof PremiereMogrtControlSchema>;

export const PremiereInstalledAssetSchema = z
  .object({
    kind: PremiereAssetKindSchema,
    name: z.string().min(1),
    matchName: z.string().min(1).optional(),
    category: z.string().optional(),
    path: z.string().min(1).optional(),
    source: z.enum(["qe", "filesystem"]).optional(),
    readOnly: z.boolean().default(false),
    controls: z.array(PremiereMogrtControlSchema).optional(),
  })
  .strict();
export type PremiereInstalledAsset = z.infer<typeof PremiereInstalledAssetSchema>;

export const PremiereListInstalledAssetsParamsSchema = z
  .object({
    kinds: z.array(PremiereAssetKindSchema).min(1).optional(),
    search: z.string().optional(),
    includeMogrtControls: z.boolean().default(true),
    maxResults: z.number().int().min(1).max(2000).optional(),
  })
  .strict();
export type PremiereListInstalledAssetsParams = z.infer<
  typeof PremiereListInstalledAssetsParamsSchema
>;

export const PremiereListInstalledAssetsResultSchema = z
  .object({
    assets: z.array(PremiereInstalledAssetSchema),
    totalCount: z.number().int().nonnegative(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereListInstalledAssetsResult = z.infer<
  typeof PremiereListInstalledAssetsResultSchema
>;

export const PremiereClipEffectParamSchema = z
  .object({
    displayName: z.string(),
    matchName: z.string().optional(),
    value: z.unknown(),
    isTimeVarying: z.boolean().default(false),
    isColor: z.boolean().optional(),
    valueScale: z.enum(["native", "normalized_0_1", "linear_db_unity_0_1778"]).optional(),
  })
  .strict();
export type PremiereClipEffectParam = z.infer<typeof PremiereClipEffectParamSchema>;

export const PremiereClipComponentSchema = z
  .object({
    index: z.number().int().nonnegative().optional(),
    displayName: z.string(),
    matchName: z.string().optional(),
    properties: z.array(PremiereClipEffectParamSchema).default([]),
  })
  .strict();
export type PremiereClipComponent = z.infer<typeof PremiereClipComponentSchema>;

export const PremiereInspectClipEffectsParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    target: PremiereClipTargetSchema,
    includePropertyValues: z.boolean().default(true),
  })
  .strict();
export type PremiereInspectClipEffectsParams = z.infer<
  typeof PremiereInspectClipEffectsParamsSchema
>;

export const PremiereInspectClipEffectsResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    clipName: z.string(),
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
    clipIndex: z.number().int().nonnegative(),
    components: z.array(PremiereClipComponentSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereInspectClipEffectsResult = z.infer<
  typeof PremiereInspectClipEffectsResultSchema
>;

export const PremiereSelectedClipRefSchema = z
  .object({
    mediaType: PremiereMediaTypeSchema,
    trackIndex: z.number().int().nonnegative(),
    clipIndex: z.number().int().nonnegative(),
    name: z.string(),
    nodeId: z.string().nullable().optional(),
    mediaPath: z.string().nullable().optional(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    startTicks: z.string().regex(TICKS_RE),
    endTicks: z.string().regex(TICKS_RE),
    disabled: z.boolean().default(false),
    effects: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereSelectedClipRef = z.infer<typeof PremiereSelectedClipRefSchema>;

export const PremiereGetLiveContextParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    includeEffects: z.boolean().default(true),
  })
  .strict();
export type PremiereGetLiveContextParams = z.infer<typeof PremiereGetLiveContextParamsSchema>;

export const PremiereGetLiveContextResultSchema = z
  .object({
    hasActiveSequence: z.boolean(),
    sequence: PremiereSequenceSummarySchema.nullable(),
    playheadSec: z.number().finite().nonnegative(),
    playheadTicks: z.string().regex(TICKS_RE),
    timecode: z.string().min(1),
    selectedVideoClips: z.array(PremiereSelectedClipRefSchema).default([]),
    selectedAudioClips: z.array(PremiereSelectedClipRefSchema).default([]),
    undoStackIndex: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type PremiereGetLiveContextResult = z.infer<typeof PremiereGetLiveContextResultSchema>;

export const PremierePlaceMogrtParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    mogrtPath: z
      .string()
      .trim()
      .min(1)
      .refine((filePath) => MOGRT_EXT_RE.test(filePath), {
        message: "mogrtPath must end with .mogrt (case-insensitive)",
      }),
    timeSec: z.number().finite().nonnegative(),
    videoTrackOffset: z.number().int().nonnegative().default(0),
    audioTrackOffset: z.number().int().nonnegative().default(0),
    textParams: z.record(z.string(), z.string()).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type PremierePlaceMogrtParams = z.infer<typeof PremierePlaceMogrtParamsSchema>;

export const PremierePlaceMogrtResultSchema = z
  .object({
    sequenceId: z.string().min(1),
    mogrtPath: z.string().min(1),
    videoTrackIndex: z.number().int().nonnegative(),
    clipIndex: z.number().int().nonnegative().optional(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    startTicks: z.string().regex(TICKS_RE),
    endTicks: z.string().regex(TICKS_RE),
    updatedParams: z.array(z.string()).default([]),
    availableControls: z.array(z.string()).default([]),
    clip: PremiereTrackClipSummarySchema.nullable().optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremierePlaceMogrtResult = z.infer<typeof PremierePlaceMogrtResultSchema>;

export const PremiereBatchStepSchema = z
  .object({
    id: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
    method: z
      .string()
      .min(1)
      .refine((m) => m.startsWith("premiere.") && m !== PREMIERE_METHODS.BATCH_EXECUTE, {
        message:
          "Batch step method must be a 'premiere.*' method and cannot nest 'premiere.batch_execute'",
      }),
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type PremiereBatchStep = z.infer<typeof PremiereBatchStepSchema>;

export const PremiereBatchExecuteParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    steps: z.array(PremiereBatchStepSchema).min(1).max(50),
    autoCheckpoint: z.boolean().default(false),
    checkpointLabel: z.string().min(1).max(120).optional(),
    stopOnError: z.boolean().default(true),
  })
  .strict();
export type PremiereBatchExecuteParams = z.infer<typeof PremiereBatchExecuteParamsSchema>;

export const PremiereBatchStepReceiptSchema = z
  .object({
    index: z.number().int().nonnegative(),
    id: z.string().min(1).optional(),
    method: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    errorCode: z.string().min(1).optional(),
    errorMessage: z.string().optional(),
  })
  .strict();
export type PremiereBatchStepReceipt = z.infer<typeof PremiereBatchStepReceiptSchema>;

export const PremiereBatchExecuteResultSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    ok: z.boolean(),
    checkpointSequenceId: z.string().min(1).nullable().optional(),
    totalSteps: z.number().int().positive(),
    completedSteps: z.number().int().nonnegative(),
    failedStepIndex: z.number().int().nonnegative().nullable().optional(),
    receipts: z.array(PremiereBatchStepReceiptSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereBatchExecuteResult = z.infer<typeof PremiereBatchExecuteResultSchema>;

export const PremiereCaptureClipParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    startSec: z.number().finite().nonnegative().optional(),
    endSec: z.number().finite().positive().optional(),
    durationSec: z.number().finite().positive().max(30).default(5),
    presetPath: z
      .string()
      .trim()
      .min(1)
      .refine((p) => ABSOLUTE_PATH_RE.test(p) && EPR_EXT_RE.test(p), {
        message: "presetPath must be an absolute path ending with .epr",
      })
      .optional(),
    includeFilmstrip: z.boolean().default(true),
    filmstripCount: z.number().int().min(2).max(9).default(6),
    allowFilmstripFallback: z.boolean().default(true),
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
export type PremiereCaptureClipParams = z.infer<typeof PremiereCaptureClipParamsSchema>;

export const PremiereCaptureClipResultSchema = z
  .object({
    sequenceName: z.string().min(1),
    mode: CaptureClipModeSchema,
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    durationSec: z.number().finite().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    clipPath: z.string().min(1).nullable(),
    mimeType: z.enum(["video/mp4", "image/png"]),
    byteLength: z.number().int().positive(),
    filmstrip: CaptureClipFilmstripSchema.optional(),
    qa: CaptureClipQaSummarySchema.optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereCaptureClipResult = z.infer<typeof PremiereCaptureClipResultSchema>;

export const PremiereGetEditContextParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    windowSec: z.number().finite().positive().max(120).default(10),
    maxSelectedInspect: z.number().int().min(0).max(20).default(5),
    includeClipEffects: z.boolean().default(true),
  })
  .strict();
export type PremiereGetEditContextParams = z.infer<typeof PremiereGetEditContextParamsSchema>;

export const PremiereGetEditContextResultSchema = z
  .object({
    liveContext: PremiereGetLiveContextResultSchema,
    windowStartSec: z.number().finite().nonnegative().nullable(),
    windowEndSec: z.number().finite().nonnegative().nullable(),
    nearbyClips: z.array(PremiereSelectedClipRefSchema).default([]),
    selectedClipEffects: z.array(PremiereInspectClipEffectsResultSchema).default([]),
    truncatedClips: z.boolean().default(false),
    truncatedEffects: z.boolean().default(false),
  })
  .strict();
export type PremiereGetEditContextResult = z.infer<typeof PremiereGetEditContextResultSchema>;

export const PremiereDuckSpeechRegionSchema = z
  .object({
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().positive(),
  })
  .strict()
  .refine((val) => val.endSec > val.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type PremiereDuckSpeechRegion = z.infer<typeof PremiereDuckSpeechRegionSchema>;

export const PremiereDuckKeyframeSchema = z
  .object({
    sequenceSec: z.number().finite().nonnegative(),
    sequenceTicks: z.string().regex(TICKS_RE),
    sourceSec: z.number().finite().nonnegative(),
    sourceTicks: z.string().regex(TICKS_RE),
    timeOffsetSec: z.number().finite().nonnegative(),
    volumeDb: z.number().finite(),
    linearLevel: z.number().finite().min(0).max(1),
    interpolation: z.enum(["linear", "bezier", "hold"]),
  })
  .strict();
export type PremiereDuckKeyframe = z.infer<typeof PremiereDuckKeyframeSchema>;

export const PremiereDuckMusicParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    musicTarget: PremiereClipTargetSchema,
    dialogueMediaPath: z.string().trim().min(1).optional(),
    speechRegions: z.array(PremiereDuckSpeechRegionSchema).optional(),
    silenceThresholdDb: z.number().finite().default(-32),
    silenceMinDurationSec: z.number().finite().positive().default(0.35),
    speechOffsetSec: z.number().finite().default(0),
    normalDb: z.number().finite().min(-96).max(15).default(0),
    duckDb: z.number().finite().min(-96).max(15).default(-14),
    attackSec: z.number().finite().nonnegative().default(0.25),
    holdBeforeSec: z.number().finite().nonnegative().default(0.1),
    holdAfterSec: z.number().finite().nonnegative().default(0.25),
    releaseSec: z.number().finite().nonnegative().default(0.4),
    mergeGapSec: z.number().finite().nonnegative().default(0.5),
    minSpeechDurationSec: z.number().finite().nonnegative().default(0.15),
    interpolation: z.enum(["linear", "bezier", "hold"]).default("bezier"),
    dryRun: z.boolean().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.musicTarget.mediaType !== "audio") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["musicTarget", "mediaType"],
        message: "musicTarget.mediaType must be 'audio'",
      });
    }
    if (val.duckDb > val.normalDb) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["duckDb"],
        message: "duckDb must be less than or equal to normalDb",
      });
    }
    if (val.dialogueMediaPath === undefined && val.speechRegions === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dialogueMediaPath"],
        message: "Either dialogueMediaPath or speechRegions must be provided",
      });
    }
    if (val.dialogueMediaPath !== undefined && val.dialogueMediaPath.includes("\u0000")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dialogueMediaPath"],
        message: "dialogueMediaPath must not contain NUL bytes",
      });
    }
    if (val.sequenceId !== undefined && val.sequenceId.includes("\u0000")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sequenceId"],
        message: "sequenceId must not contain NUL bytes",
      });
    }
  });
export type PremiereDuckMusicParams = z.infer<typeof PremiereDuckMusicParamsSchema>;

export const PremiereDuckMusicResultSchema = z
  .object({
    dryRun: z.boolean(),
    sequenceId: z.string().min(1),
    clipName: z.string(),
    trackIndex: z.number().int().nonnegative(),
    clipIndex: z.number().int().nonnegative(),
    mergedSpeechRegionCount: z.number().int().nonnegative(),
    keyframeCount: z.number().int().nonnegative(),
    keyframes: z.array(PremiereDuckKeyframeSchema),
    applied: z.boolean(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PremiereDuckMusicResult = z.infer<typeof PremiereDuckMusicResultSchema>;
