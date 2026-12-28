import { z } from "zod";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const TimebaseSchema = z
  .object({
    numerator: z.number().int().positive(),
    denominator: z.number().int().positive(),
  })
  .strict();
export type Timebase = z.infer<typeof TimebaseSchema>;

export const RationalTimeSchema = z
  .object({
    numerator: z.number().int().nonnegative(),
    denominator: z.number().int().positive(),
    fps: z.number().finite().positive(),
    frame: z.number().int().nonnegative(),
    seconds: z.number().finite().nonnegative(),
  })
  .strict();
export type RationalTime = z.infer<typeof RationalTimeSchema>;

export const MediaProvenanceSchema = z
  .object({
    schemaVersion: z.literal(1),
    path: z.string().min(1),
    fingerprintSha256_64k: z.string().regex(SHA256_HEX_RE, {
      message: "fingerprintSha256_64k must be a 64-character hex SHA-256 digest",
    }),
    sizeBytes: z.number().int().nonnegative(),
    mtimeMs: z.number().finite().nonnegative(),
    durationSec: z.number().finite().nonnegative(),
    fps: z.number().finite().nonnegative(),
    timebase: TimebaseSchema,
  })
  .strict();
export type MediaProvenance = z.infer<typeof MediaProvenanceSchema>;

export const MediaProbeResultSchema = z
  .object({
    provenance: MediaProvenanceSchema,
    formatName: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    videoCodec: z.string().min(1).optional(),
    audioCodec: z.string().min(1).optional(),
    audioSampleRate: z.number().int().positive().optional(),
    audioChannels: z.number().int().positive().optional(),
    hasVideo: z.boolean(),
    hasAudio: z.boolean(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type MediaProbeResult = z.infer<typeof MediaProbeResultSchema>;

export const SilenceRegionSchema = z
  .object({
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    durationSec: z.number().finite().positive(),
    avgDb: z.number().finite(),
  })
  .strict()
  .refine((val) => val.endSec > val.startSec, {
    message: "endSec must be greater than startSec",
    path: ["endSec"],
  });
export type SilenceRegion = z.infer<typeof SilenceRegionSchema>;

export const KeepSegmentSchema = z
  .object({
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().nonnegative(),
  })
  .strict()
  .refine((val) => val.endSec > val.startSec && val.endFrame >= val.startFrame, {
    message: "endSec must be greater than startSec and endFrame must be >= startFrame",
  });
export type KeepSegment = z.infer<typeof KeepSegmentSchema>;

export const SilenceAnalysisSchema = z
  .object({
    provenance: MediaProvenanceSchema,
    thresholdDb: z.number().finite(),
    minDurationSec: z.number().finite().positive(),
    keepMarginSec: z.number().finite().nonnegative(),
    silenceRegions: z.array(SilenceRegionSchema),
    keepSegments: z.array(KeepSegmentSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type SilenceAnalysis = z.infer<typeof SilenceAnalysisSchema>;

export const BeatEventSchema = z
  .object({
    index: z.number().int().nonnegative(),
    bar: z.number().int().nonnegative(),
    beat: z.number().int().nonnegative(),
    nominalSec: z.number().finite().nonnegative(),
    snappedSec: z.number().finite().nonnegative(),
    frame: z.number().int().nonnegative(),
    residualMs: z.number().finite(),
    strength: z.number().finite().min(0).max(1),
    isDownbeat: z.boolean(),
  })
  .strict();
export type BeatEvent = z.infer<typeof BeatEventSchema>;

export const BeatGridAnalysisSchema = z
  .object({
    provenance: MediaProvenanceSchema,
    bpm: z.number().finite().positive(),
    fps: z.number().finite().positive(),
    offsetSec: z.number().finite().nonnegative(),
    beatsPerBar: z.number().int().positive(),
    beats: z.array(BeatEventSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type BeatGridAnalysis = z.infer<typeof BeatGridAnalysisSchema>;

export const SceneCutSchema = z
  .object({
    timestampSec: z.number().finite().nonnegative(),
    frame: z.number().int().nonnegative(),
    confidence: z.number().finite().min(0).max(1),
  })
  .strict();
export type SceneCut = z.infer<typeof SceneCutSchema>;

export const ShotIntervalSchema = z
  .object({
    index: z.number().int().nonnegative(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().nonnegative(),
  })
  .strict()
  .refine((val) => val.endSec > val.startSec && val.endFrame >= val.startFrame, {
    message: "endSec must be greater than startSec and endFrame must be >= startFrame",
  });
export type ShotInterval = z.infer<typeof ShotIntervalSchema>;

export const SceneAnalysisSchema = z
  .object({
    provenance: MediaProvenanceSchema,
    method: z.string().min(1),
    threshold: z.number().finite().nonnegative(),
    cuts: z.array(SceneCutSchema),
    shots: z.array(ShotIntervalSchema),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type SceneAnalysis = z.infer<typeof SceneAnalysisSchema>;

export const LoudnessReportSchema = z
  .object({
    provenance: MediaProvenanceSchema,
    integratedLufs: z.number().finite(),
    truePeakDbtp: z.number().finite(),
    loudnessRangeLu: z.number().finite().nonnegative(),
    isClipping: z.boolean(),
    blackLeadSec: z.number().finite().nonnegative(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type LoudnessReport = z.infer<typeof LoudnessReportSchema>;

export const TranscriptWordSchema = z
  .object({
    word: z.string().min(1),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    probability: z.number().finite().min(0).max(1).optional(),
  })
  .strict()
  .refine((val) => val.endSec >= val.startSec, {
    message: "endSec must be >= startSec",
    path: ["endSec"],
  });
export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSegmentSchema = z
  .object({
    index: z.number().int().nonnegative(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    text: z.string(),
    noSpeechProb: z.number().finite().min(0).max(1).optional(),
    words: z.array(TranscriptWordSchema),
  })
  .strict()
  .refine((val) => val.endSec >= val.startSec, {
    message: "endSec must be >= startSec",
    path: ["endSec"],
  });
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

export const TranscriptResultSchema = z
  .object({
    provenance: MediaProvenanceSchema,
    language: z.string().min(1),
    backend: z.string().min(1),
    segments: z.array(TranscriptSegmentSchema),
    timingAdjustments: z.array(z.string()).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type TranscriptResult = z.infer<typeof TranscriptResultSchema>;

export const SfxLicenseSchema = z.enum(["LOCAL", "CC0", "CC-BY"]);
export type SfxLicense = z.infer<typeof SfxLicenseSchema>;

export const SfxSourceSchema = z.enum(["local", "cc0-manifest", "freesound"]);
export type SfxSource = z.infer<typeof SfxSourceSchema>;

export const SfxItemSchema = z
  .object({
    id: z.string().min(1),
    source: SfxSourceSchema,
    name: z.string().min(1),
    tags: z.array(z.string()),
    durationSec: z.number().finite().nonnegative().optional(),
    license: SfxLicenseSchema,
    attribution: z.string().optional(),
    localPath: z.string().min(1).optional(),
    downloadUrl: z.string().url().optional(),
    sha256: z
      .string()
      .regex(SHA256_HEX_RE, { message: "sha256 must be a 64-character hex digest" })
      .optional(),
  })
  .strict();
export type SfxItem = z.infer<typeof SfxItemSchema>;

export const SfxSearchParamsSchema = z
  .object({
    query: z.string().trim().min(1),
    minDurationSec: z.number().finite().nonnegative().optional(),
    maxDurationSec: z.number().finite().positive().optional(),
    allowedLicenses: z.array(SfxLicenseSchema).min(1).default(["LOCAL", "CC0", "CC-BY"]),
    limit: z.number().int().min(1).max(50).default(10),
  })
  .strict()
  .refine(
    (val) =>
      val.minDurationSec === undefined ||
      val.maxDurationSec === undefined ||
      val.maxDurationSec >= val.minDurationSec,
    {
      message: "maxDurationSec must be >= minDurationSec",
      path: ["maxDurationSec"],
    },
  );
export type SfxSearchParams = z.infer<typeof SfxSearchParamsSchema>;

export const SfxSearchResultSchema = z
  .object({
    items: z.array(SfxItemSchema),
    totalMatches: z.number().int().nonnegative(),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type SfxSearchResult = z.infer<typeof SfxSearchResultSchema>;

export const EditPlanStepKindSchema = z.enum(["trim", "cut", "place", "sfx", "marker"]);
export type EditPlanStepKind = z.infer<typeof EditPlanStepKindSchema>;

export const EditPlanStepSchema = z
  .object({
    id: z.string().min(1),
    kind: EditPlanStepKindSchema,
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative().optional(),
    trackIndex: z.number().int().nonnegative().optional(),
    sourcePath: z.string().min(1).optional(),
  })
  .strict()
  .refine((val) => val.endSec === undefined || val.endSec > val.startSec, {
    message: "endSec must be greater than startSec when provided",
    path: ["endSec"],
  });
export type EditPlanStep = z.infer<typeof EditPlanStepSchema>;

export const PlanValidationReceiptSchema = z
  .object({
    valid: z.boolean(),
    errors: z.array(z.string()).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .strict();
export type PlanValidationReceipt = z.infer<typeof PlanValidationReceiptSchema>;
