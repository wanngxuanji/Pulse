import { z } from "zod";
import { PulseAppIdSchema } from "./rpc.js";

export const LiveContextSummarySchema = z
  .object({
    app: PulseAppIdSchema,
    hasActiveTarget: z.boolean(),
    targetName: z.string().nullable(),
    timecode: z.string().nullable(),
    playheadSec: z.number().finite().nonnegative().nullable(),
    selectionCount: z.number().int().nonnegative(),
    selectionLabels: z.array(z.string()).max(10),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type LiveContextSummary = z.infer<typeof LiveContextSummarySchema>;

export const CaptureClipQaSummarySchema = z
  .object({
    hasBlackFrames: z.boolean(),
    blackFrameCount: z.number().int().nonnegative(),
    isClipping: z.boolean().nullable(),
    integratedLufs: z.number().finite().nullable(),
    truePeakDbtp: z.number().finite().nullable(),
    isFrozen: z.boolean().optional(),
    frozenFrameRatio: z.number().finite().min(0).max(1).nullable().optional(),
    meanFrameDiff: z.number().finite().nonnegative().nullable().optional(),
    meanLuma: z.number().finite().min(0).max(255).nullable().optional(),
    maxSaturation: z.number().finite().min(0).max(255).nullable().optional(),
    isDarkCompWithChroma: z.boolean().optional(),
    hasColorCast: z.boolean().optional(),
    qaWarnings: z.array(z.string()).optional(),
  })
  .strict();
export type CaptureClipQaSummary = z.infer<typeof CaptureClipQaSummarySchema>;

export const CaptureClipFilmstripSchema = z
  .object({
    mimeType: z.literal("image/png"),
    base64: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    times: z.array(z.number().finite()).min(1).max(9),
    byteLength: z.number().int().positive(),
  })
  .strict();
export type CaptureClipFilmstrip = z.infer<typeof CaptureClipFilmstripSchema>;

export const CaptureClipModeSchema = z.enum(["mp4", "filmstrip_fallback"]);
export type CaptureClipMode = z.infer<typeof CaptureClipModeSchema>;

export const VisionTransferModeSchema = z.enum(["inline", "file"]);
export type VisionTransferMode = z.infer<typeof VisionTransferModeSchema>;

export const VISION_HANDOFF_DIR_NAME = "pulse-vision-handoff" as const;

export const Sha256HexSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Expected 64-char lowercase hex SHA-256");

export const PULSE_EVENTS = {
  LIVE_CONTEXT_UPDATED: "pulse.live_context_updated",
  PROGRESS: "pulse.progress",
} as const;

export type PulseEvent = (typeof PULSE_EVENTS)[keyof typeof PULSE_EVENTS];

export const PulseProgressNotificationParamsSchema = z
  .object({
    operation: z.string().min(1),
    progress: z.number().finite().nonnegative(),
    total: z.number().finite().positive().optional(),
    message: z.string().optional(),
  })
  .strict();
export type PulseProgressNotificationParams = z.infer<typeof PulseProgressNotificationParamsSchema>;
