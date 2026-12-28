import { z } from "zod";
import { MediaProvenanceSchema } from "./media.js";

export const SkillTargetAgentSchema = z.enum(["claude", "antigravity", "codex"]);
export type SkillTargetAgent = z.infer<typeof SkillTargetAgentSchema>;

export const SkillInstallScopeSchema = z.enum(["project", "user"]);
export type SkillInstallScope = z.infer<typeof SkillInstallScopeSchema>;

export const SkillCatalogEntrySchema = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    license: z.string().optional(),
    sourceDir: z.string().min(1),
    skillFilePath: z.string().min(1),
    isPulseNative: z.boolean().default(false),
    tags: z.array(z.string()).default([]),
  })
  .strict();
export type SkillCatalogEntry = z.infer<typeof SkillCatalogEntrySchema>;

export const SkillInstallTargetReceiptSchema = z
  .object({
    target: SkillTargetAgentSchema,
    scope: SkillInstallScopeSchema,
    destinationDir: z.string().min(1),
    installedSkills: z.array(z.string()).default([]),
    skippedSkills: z.array(z.string()).default([]),
  })
  .strict();
export type SkillInstallTargetReceipt = z.infer<typeof SkillInstallTargetReceiptSchema>;

export const SkillInstallResultSchema = z
  .object({
    scope: SkillInstallScopeSchema,
    dryRun: z.boolean().default(false),
    results: z.array(SkillInstallTargetReceiptSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type SkillInstallResult = z.infer<typeof SkillInstallResultSchema>;

export const EffectFrequencyEntrySchema = z
  .object({
    name: z.string().min(1),
    matchName: z.string().min(1).optional(),
    count: z.number().int().positive(),
  })
  .strict();
export type EffectFrequencyEntry = z.infer<typeof EffectFrequencyEntrySchema>;

export const ProjectStyleTelemetrySchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    app: z.enum(["premiere", "ae"]),
    projectName: z.string().nullable(),
    extractedAt: z.string().datetime().optional(),
    resolution: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        frameRate: z.number().finite().positive(),
      })
      .strict()
      .nullable()
      .optional(),
    durationSec: z.number().finite().nonnegative(),
    pacing: z
      .object({
        clipCount: z.number().int().nonnegative(),
        averageShotLengthSec: z.number().finite().nonnegative(),
        medianShotLengthSec: z.number().finite().nonnegative().optional(),
        minShotLengthSec: z.number().finite().nonnegative().optional(),
        maxShotLengthSec: z.number().finite().nonnegative().optional(),
        cutsPerMinute: z.number().finite().nonnegative(),
        markerCount: z.number().int().nonnegative().default(0),
        markersPerMinute: z.number().finite().nonnegative().default(0),
      })
      .strict()
      .optional(),
    tracks: z
      .object({
        videoTrackCount: z.number().int().nonnegative(),
        audioTrackCount: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    composition: z
      .object({
        compCount: z.number().int().nonnegative(),
        layerCount: z.number().int().nonnegative(),
        layerTypes: z.record(z.string(), z.number().int().nonnegative()).default({}),
        expressionCount: z.number().int().nonnegative().default(0),
        keyframedPropertyCount: z.number().int().nonnegative().default(0),
      })
      .strict()
      .optional(),
    effectFrequencies: z.array(EffectFrequencyEntrySchema).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type ProjectStyleTelemetry = z.infer<typeof ProjectStyleTelemetrySchema>;

export const ReferenceBreakdownTelemetrySchema = z
  .object({
    schemaVersion: z.literal(1).default(1),
    provenance: MediaProvenanceSchema,
    formatName: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    hasVideo: z.boolean(),
    hasAudio: z.boolean(),
    scenes: z
      .object({
        cutCount: z.number().int().nonnegative(),
        shotCount: z.number().int().nonnegative(),
        averageShotLengthSec: z.number().finite().nonnegative(),
        cutsPerMinute: z.number().finite().nonnegative(),
        cutTimestampsSec: z.array(z.number().finite().nonnegative()).default([]),
      })
      .strict()
      .optional(),
    rhythm: z
      .object({
        bpm: z.number().finite().positive(),
        beatsPerBar: z.number().int().positive(),
        beatCount: z.number().int().nonnegative(),
        offsetSec: z.number().finite().nonnegative(),
      })
      .strict()
      .optional(),
    loudness: z
      .object({
        integratedLufs: z.number().finite(),
        truePeakDbtp: z.number().finite(),
        loudnessRangeLu: z.number().finite().nonnegative(),
        isClipping: z.boolean(),
        blackLeadSec: z.number().finite().nonnegative(),
      })
      .strict()
      .optional(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type ReferenceBreakdownTelemetry = z.infer<typeof ReferenceBreakdownTelemetrySchema>;
