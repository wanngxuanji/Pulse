import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { planMusicDucking, secondsToPremiereTicks } from "@pulse/media-engine";
import {
  BeatGridAnalysisSchema,
  LoudnessReportSchema,
  MediaProbeResultSchema,
  PREMIERE_METHODS,
  PremiereApplyEffectOrTransitionParamsSchema,
  PremiereApplyEffectOrTransitionResultSchema,
  PremiereBatchExecuteParamsSchema,
  PremiereBatchExecuteResultSchema,
  PremiereCaptureClipParamsSchema,
  PremiereCaptureClipResultSchema,
  PremiereCaptureFrameParamsSchema,
  PremiereCaptureFrameResultSchema,
  PremiereCheckpointSequenceParamsSchema,
  PremiereCheckpointSequenceResultSchema,
  PremiereCreateCaptionTrackParamsSchema,
  PremiereCreateCaptionTrackResultSchema,
  PremiereCreateSequenceParamsSchema,
  PremiereCreateSequenceResultSchema,
  PremiereDuckMusicParamsSchema,
  PremiereDuckMusicResultSchema,
  PremiereEditClipsParamsSchema,
  PremiereEditClipsResultSchema,
  PremiereExportSequenceParamsSchema,
  PremiereExportSequenceResultSchema,
  PremiereGetEditContextParamsSchema,
  PremiereGetEditContextResultSchema,
  PremiereGetLiveContextParamsSchema,
  PremiereGetLiveContextResultSchema,
  PremiereGetProjectStateParamsSchema,
  PremiereGetProjectStateResultSchema,
  PremiereGetTimelineStateParamsSchema,
  PremiereGetTimelineStateResultSchema,
  PremiereHealthCheckParamsSchema,
  PremiereHealthCheckResultSchema,
  PremiereImportMediaParamsSchema,
  PremiereImportMediaResultSchema,
  PremiereInspectClipEffectsParamsSchema,
  PremiereInspectClipEffectsResultSchema,
  PremiereListInstalledAssetsParamsSchema,
  PremiereListInstalledAssetsResultSchema,
  PremiereManageMarkersParamsSchema,
  PremiereManageMarkersResultSchema,
  PremiereManageTracksParamsSchema,
  PremiereManageTracksResultSchema,
  PremierePlaceClipsParamsSchema,
  PremierePlaceClipsResultSchema,
  PremierePlaceMogrtParamsSchema,
  PremierePlaceMogrtResultSchema,
  PremiereRazorTimelineParamsSchema,
  PremiereRazorTimelineResultSchema,
  PremiereSetClipMotionParamsSchema,
  PremiereSetClipMotionResultSchema,
  PULSE_EVENTS,
  PulseError,
  SceneAnalysisSchema,
  SfxLicenseSchema,
  SfxSearchResultSchema,
  SilenceAnalysisSchema,
  TranscriptResultSchema,
  type BeatGridAnalysis,
  type LoudnessReport,
  type MediaProbeResult,
  type PermissionTier,
  type PremiereInspectClipEffectsResult,
  type PremiereMethod,
  type RpcNotification,
  type SceneAnalysis,
  type SfxItem,
  type SfxLicense,
  type SfxSearchParams,
  type SfxSearchResult,
  type SilenceAnalysis,
  type TranscriptResult,
} from "@pulse/protocol";
import { readAndConsumeVisionHandoffFile } from "@pulse/security";
import { extractPremiereProjectStyle, extractReferenceBreakdown } from "@pulse/skill-manager";
import { z } from "zod";

export const PREMIERE_LIVE_CONTEXT_RESOURCE_URI = "pulse://premiere/live-context";

export interface PremiereRpcInvoker {
  invoke<TParams, TResult>(
    method: string,
    params: TParams,
    opts: { tier: PermissionTier; timeoutMs?: number },
  ): Promise<TResult>;
  onNotification?(listener: (notification: RpcNotification) => void): () => void;
}

export interface PremiereMediaServices {
  probe(filePath: string): Promise<MediaProbeResult>;
  detectSilences(
    filePath: string,
    opts?: { thresholdDb?: number; minDurationSec?: number; keepMarginSec?: number },
  ): Promise<SilenceAnalysis>;
  detectBeats(
    filePath: string,
    opts?: { bpmHint?: number; beatsPerBar?: number },
  ): Promise<BeatGridAnalysis>;
  detectScenes(
    filePath: string,
    opts?: { threshold?: number; minSceneDurationSec?: number },
  ): Promise<SceneAnalysis>;
  analyzeLoudness(
    filePath: string,
    opts?: { blackLeadLookaheadSec?: number },
  ): Promise<LoudnessReport>;
  searchSfx(params: SfxSearchParams): Promise<SfxSearchResult>;
  downloadSfx(
    item: SfxItem,
    targetDir: string,
    opts?: { allowedLicenses?: SfxLicense[]; overwrite?: boolean },
  ): Promise<{ localPath: string; attributionPath?: string }>;
  transcribe(
    filePath: string,
    opts?: { model?: string; language?: string },
  ): Promise<TranscriptResult>;
}

const READ_TIMEOUT_MS = 30_000;
const CAPTURE_FRAME_TIMEOUT_MS = 45_000;
const CAPTURE_CLIP_TIMEOUT_MS = 95_000;
const MUTATION_TIMEOUT_MS = 75_000;

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  idempotentHint: true,
} as const;

const MUTATE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
} as const;

const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
} as const;

const PremiereCaptureFramePublicParamsSchema = PremiereCaptureFrameParamsSchema.omit({
  transferMode: true,
});

const PremiereCheckpointSequenceAdvertisedSchema = z
  .object({
    action: z.enum(["create", "undo"]),
    sequenceId: z.string().min(1).optional(),
    label: z.string().min(1).max(120).optional(),
    backupBinName: z.string().trim().min(1).max(64).optional(),
    maxBackups: z.number().int().min(1).max(50).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    expectedUndoStackIndex: z.number().int().nonnegative().optional(),
  })
  .strict();

const MediaProbeParamsSchema = z
  .object({
    filePath: z.string().trim().min(1),
  })
  .strict();

const MediaDetectSilencesParamsSchema = z
  .object({
    filePath: z.string().trim().min(1),
    thresholdDb: z.number().finite().optional(),
    minDurationSec: z.number().finite().positive().optional(),
    keepMarginSec: z.number().finite().nonnegative().optional(),
  })
  .strict();

const MediaDetectBeatsParamsSchema = z
  .object({
    filePath: z.string().trim().min(1),
    bpmHint: z.number().finite().positive().optional(),
    beatsPerBar: z.number().int().positive().optional(),
  })
  .strict();

const MediaDetectScenesParamsSchema = z
  .object({
    filePath: z.string().trim().min(1),
    threshold: z.number().finite().gt(0).lte(1).optional(),
    minSceneDurationSec: z.number().finite().nonnegative().optional(),
  })
  .strict();

const MediaAnalyzeLoudnessParamsSchema = z
  .object({
    filePath: z.string().trim().min(1),
    blackLeadLookaheadSec: z.number().finite().nonnegative().optional(),
  })
  .strict();

const MediaSearchSfxBaseSchema = z
  .object({
    query: z.string().trim().min(1),
    minDurationSec: z.number().finite().nonnegative().optional(),
    maxDurationSec: z.number().finite().positive().optional(),
    allowedLicenses: z.array(SfxLicenseSchema).min(1).default(["LOCAL", "CC0", "CC-BY"]),
    limit: z.number().int().min(1).max(50).default(10),
    downloadItemId: z.string().trim().min(1).optional(),
    targetDir: z.string().trim().min(1).optional(),
    overwrite: z.boolean().optional(),
  })
  .strict();

const MediaSearchSfxParamsSchema = MediaSearchSfxBaseSchema.superRefine((val, ctx) => {
  if (
    val.minDurationSec !== undefined &&
    val.maxDurationSec !== undefined &&
    val.maxDurationSec < val.minDurationSec
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["maxDurationSec"],
      message: "maxDurationSec must be >= minDurationSec",
    });
  }
  if ((val.downloadItemId !== undefined) !== (val.targetDir !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: val.downloadItemId !== undefined ? ["targetDir"] : ["downloadItemId"],
      message: "Both downloadItemId and targetDir must be provided together to download an SFX",
    });
  }
});

const MediaTranscribeParamsSchema = z
  .object({
    filePath: z.string().trim().min(1),
    model: z.string().trim().min(1).optional(),
    language: z.string().trim().min(1).optional(),
  })
  .strict();

const PremiereExtractProjectStyleParamsSchema = z
  .object({
    sequenceId: z.string().min(1).optional(),
    inspectClipEffects: z.boolean().default(false),
    maxInspectedClips: z.number().int().min(1).max(25).default(10),
  })
  .strict();

const MediaExtractReferenceBreakdownParamsSchema = z
  .object({
    mediaPath: z.string().trim().min(1),
    sceneThreshold: z.number().finite().gt(0).lte(1).optional(),
    minSceneDurationSec: z.number().finite().nonnegative().optional(),
    bpmHint: z.number().finite().positive().optional(),
    beatsPerBar: z.number().int().positive().optional(),
    blackLeadLookaheadSec: z.number().finite().nonnegative().optional(),
  })
  .strict();

function timeoutMsForTier(tier: PermissionTier): number {
  return tier === "read" ? READ_TIMEOUT_MS : MUTATION_TIMEOUT_MS;
}

function readActionField(params: unknown): string | undefined {
  if (typeof params === "object" && params !== null && "action" in params) {
    const action = (params as { action?: unknown }).action;
    return typeof action === "string" ? action : undefined;
  }
  return undefined;
}

/**
 * Resolves the dynamic permission tier for a Premiere Pro method and payload,
 * matching `PremiereCepHostAdapter.resolveMethodTier(method, params)`.
 */
export function resolvePremiereToolTier(method: PremiereMethod, params?: unknown): PermissionTier {
  const action = readActionField(params);

  switch (method) {
    case PREMIERE_METHODS.HEALTH_CHECK:
    case PREMIERE_METHODS.GET_PROJECT_STATE:
    case PREMIERE_METHODS.GET_TIMELINE_STATE:
    case PREMIERE_METHODS.CAPTURE_FRAME:
    case PREMIERE_METHODS.CAPTURE_CLIP:
    case PREMIERE_METHODS.LIST_INSTALLED_ASSETS:
    case PREMIERE_METHODS.INSPECT_CLIP_EFFECTS:
    case PREMIERE_METHODS.GET_LIVE_CONTEXT:
    case PREMIERE_METHODS.GET_EDIT_CONTEXT:
      return "read";
    case PREMIERE_METHODS.MANAGE_MARKERS:
      return action === "list" ? "read" : "mutate";
    case PREMIERE_METHODS.MANAGE_TRACKS:
      return action === undefined || action === "add" || action === "set_state"
        ? "mutate"
        : "destructive";
    case PREMIERE_METHODS.EDIT_CLIPS:
      return action === undefined ||
        action === "trim" ||
        action === "move" ||
        action === "set_enabled"
        ? "mutate"
        : "destructive";
    case PREMIERE_METHODS.CHECKPOINT_SEQUENCE:
      return action === undefined || action === "create" ? "mutate" : "destructive";
    case PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION:
      return action === undefined || action === "apply" || action === "set"
        ? "mutate"
        : "destructive";
    case PREMIERE_METHODS.PLACE_MOGRT:
      return "mutate";
    case PREMIERE_METHODS.BATCH_EXECUTE: {
      if (typeof params === "object" && params !== null && "steps" in params) {
        const steps = (params as { steps?: unknown }).steps;
        if (Array.isArray(steps)) {
          for (const step of steps) {
            if (typeof step !== "object" || step === null) {
              continue;
            }
            const stepMethod = (step as { method?: unknown }).method;
            const stepParams = (step as { params?: unknown }).params;
            if (typeof stepMethod !== "string") {
              continue;
            }
            if (stepMethod === PREMIERE_METHODS.BATCH_EXECUTE) {
              return "destructive";
            }
            if (
              resolvePremiereToolTier(stepMethod as PremiereMethod, stepParams) === "destructive"
            ) {
              return "destructive";
            }
          }
        }
      }
      return "mutate";
    }
    default:
      return "mutate";
  }
}

export function formatToolError(err: unknown): CallToolResult {
  if (err instanceof PulseError) {
    let hint = "";
    switch (err.code) {
      case "ERR_HOST_UNREACHABLE":
        hint =
          " Open Adobe Premiere Pro and launch the Pulse panel via Window > Extensions > Pulse — Premiere Pro, then retry.";
        break;
      case "ERR_AUTH_REVOKED":
        hint =
          " Re-pair this MCP client in the Pulse panel (Window > Extensions > Pulse — Premiere Pro) to issue a new credential.";
        break;
      case "ERR_PERMISSION_DENIED":
        hint =
          " The action was denied in the Pulse panel or blocked by the active security policy.";
        break;
      case "ERR_APPROVAL_TIMEOUT":
        hint = " The approval prompt in the Pulse panel timed out before a decision was made.";
        break;
      case "ERR_DEPENDENCY_MISSING":
        if (/whisper|python/i.test(err.message)) {
          hint = err.message.includes("pip install faster-whisper")
            ? ""
            : " Install Python 3.9+ and run: pip install faster-whisper";
        } else if (/ffmpeg|ffprobe/i.test(err.message)) {
          hint =
            " Install FFmpeg/FFprobe (e.g., winget install Gyan.FFmpeg on Windows or brew install ffmpeg on macOS) and ensure both are on PATH.";
        } else {
          hint =
            " Install the required local dependency (FFmpeg/FFprobe or Python 'pip install faster-whisper') and retry.";
        }
        break;
      default:
        break;
    }

    return {
      isError: true,
      content: [{ type: "text", text: `${err.code}: ${err.message}${hint}` }],
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `ERR_HOST_EXECUTION: ${message}` }],
  };
}

function validateResult<T>(
  label: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  raw: unknown,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new PulseError("ERR_HOST_EXECUTION", `Invalid response payload for '${label}'`);
  }
  return parsed.data;
}

function unwrapEffectsSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current: z.ZodTypeAny = schema;
  while (current instanceof z.ZodEffects) {
    current = current.innerType() as z.ZodTypeAny;
  }
  return current;
}

interface ToolProgressExtra {
  _meta?: {
    progressToken?: string | number;
  };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

async function emitProgressNotification(
  extra: ToolProgressExtra | undefined,
  progress: number,
  total: number,
  message: string,
): Promise<void> {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || typeof extra?.sendNotification !== "function") {
    return;
  }
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress,
        total,
        message,
      },
    });
  } catch {
    // Ignore progress delivery errors so clients that ignore progress never break tool calls.
  }
}

interface PremiereJsonToolSpec<TResult> {
  name: string;
  description: string;
  method: PremiereMethod;
  annotations: typeof READ_ANNOTATIONS | typeof MUTATE_ANNOTATIONS | typeof DESTRUCTIVE_ANNOTATIONS;
  inputSchema: z.ZodTypeAny;
  advertisedSchema?: z.ZodTypeAny | z.ZodRawShape;
  resultSchema: z.ZodType<TResult, z.ZodTypeDef, unknown>;
  progressMessages?: {
    start: string;
    complete: string;
  };
}

function registerPremiereJsonTool<TResult>(
  server: McpServer,
  invoker: PremiereRpcInvoker,
  spec: PremiereJsonToolSpec<TResult>,
): void {
  const advertisedSchema = spec.advertisedSchema ?? unwrapEffectsSchema(spec.inputSchema);
  server.registerTool(
    spec.name,
    {
      description: spec.description,
      inputSchema: advertisedSchema as z.ZodTypeAny,
      annotations: spec.annotations,
    },
    async (args: unknown, extra: unknown) => {
      try {
        const parsedParams = spec.inputSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const progressExtra = extra as ToolProgressExtra | undefined;
        if (spec.progressMessages) {
          await emitProgressNotification(progressExtra, 0, 100, spec.progressMessages.start);
        }
        const tier = resolvePremiereToolTier(spec.method, parsedParams.data);
        const raw = await invoker.invoke<unknown, unknown>(spec.method, parsedParams.data, {
          tier,
          timeoutMs: timeoutMsForTier(tier),
        });
        const validated = validateResult(spec.method, spec.resultSchema, raw);
        if (spec.progressMessages) {
          await emitProgressNotification(progressExtra, 100, 100, spec.progressMessages.complete);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}

/**
 * Registers Premiere Pro MCP resources (live context) and forwards CEP push notifications
 * into MCP `notifications/resources/updated` events.
 */
export function registerPremiereResources(server: McpServer, invoker: PremiereRpcInvoker): void {
  server.registerResource(
    "premiere_live_context",
    PREMIERE_LIVE_CONTEXT_RESOURCE_URI,
    {
      title: "Premiere Pro Live Context",
      description:
        "Live Adobe Premiere Pro active sequence, playhead timecode, and currently selected video/audio clips.",
      mimeType: "application/json",
    },
    async () => {
      const raw = await invoker.invoke(
        PREMIERE_METHODS.GET_LIVE_CONTEXT,
        { includeEffects: true },
        { tier: "read", timeoutMs: READ_TIMEOUT_MS },
      );
      const validated = validateResult(
        PREMIERE_METHODS.GET_LIVE_CONTEXT,
        PremiereGetLiveContextResultSchema,
        raw,
      );
      return {
        contents: [
          {
            uri: PREMIERE_LIVE_CONTEXT_RESOURCE_URI,
            mimeType: "application/json",
            text: JSON.stringify(validated, null, 2),
          },
        ],
      };
    },
  );

  if (typeof invoker.onNotification === "function") {
    const unsubscribe = invoker.onNotification((notification) => {
      if (notification.method === PULSE_EVENTS.LIVE_CONTEXT_UPDATED && server.isConnected()) {
        void server.server
          .sendResourceUpdated({ uri: PREMIERE_LIVE_CONTEXT_RESOURCE_URI })
          .catch(() => undefined);
      }
    });
    const previousOnClose = server.server.onclose;
    server.server.onclose = () => {
      unsubscribe();
      previousOnClose?.();
    };
  }
}

export interface RegisterPremiereToolsOptions {
  visionHandoffDir?: string;
}

/**
 * Registers all 33 Premiere Pro MCP tools (25 Premiere Pro bridge tools + 8 local media/SFX tools).
 */
export function registerPremiereTools(
  server: McpServer,
  invoker: PremiereRpcInvoker,
  mediaServices: PremiereMediaServices,
  options?: RegisterPremiereToolsOptions,
): void {
  // ── 25 Premiere Pro Bridge Tools ────────────────────────────────────────────

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_health_check",
    description:
      "Check connectivity with Adobe Premiere Pro, QE availability, active project/sequence state, and current undoStackIndex.",
    method: PREMIERE_METHODS.HEALTH_CHECK,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereHealthCheckParamsSchema,
    resultSchema: PremiereHealthCheckResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_get_project_state",
    description:
      "Inspect the open Premiere Pro project, including active sequence, sequence list, and project bin/clip items.",
    method: PREMIERE_METHODS.GET_PROJECT_STATE,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereGetProjectStateParamsSchema,
    resultSchema: PremiereGetProjectStateResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_get_timeline_state",
    description:
      "Inspect a Premiere Pro sequence timeline including playhead, video/audio tracks, clips, effects, markers, and undoStackIndex.",
    method: PREMIERE_METHODS.GET_TIMELINE_STATE,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereGetTimelineStateParamsSchema,
    resultSchema: PremiereGetTimelineStateResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_checkpoint_sequence",
    description:
      "Create a silent '[checkpoint]' cloned sequence snapshot filed into '_Pulse_Backups' (auto-pruned to maxBackups, keeping focus on the active sequence) or execute a guarded undo (action='undo', destructive tier).",
    method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: PremiereCheckpointSequenceParamsSchema,
    advertisedSchema: PremiereCheckpointSequenceAdvertisedSchema,
    resultSchema: PremiereCheckpointSequenceResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_import_media",
    description:
      "Import local video, audio, or image files into the Premiere Pro project (optionally inside a target bin). Rejects .ass/.ssa subtitle files.",
    method: PREMIERE_METHODS.IMPORT_MEDIA,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereImportMediaParamsSchema,
    resultSchema: PremiereImportMediaResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_create_sequence",
    description:
      "Create a new Premiere Pro sequence from a .sqpreset file, from project clip nodeIds, or by cloning an existing sequence.",
    method: PREMIERE_METHODS.CREATE_SEQUENCE,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereCreateSequenceParamsSchema,
    resultSchema: PremiereCreateSequenceResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_manage_tracks",
    description:
      "Add, mute/lock ('set_state'), or delete ('delete', destructive tier) video or audio tracks in a Premiere Pro sequence.",
    method: PREMIERE_METHODS.MANAGE_TRACKS,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: PremiereManageTracksParamsSchema,
    resultSchema: PremiereManageTracksResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_place_clips",
    description:
      "Place a batch of up to 100 project items onto Premiere Pro video/audio tracks in overwrite or insert mode with optional source in/out ranges.",
    method: PREMIERE_METHODS.PLACE_CLIPS,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremierePlaceClipsParamsSchema,
    resultSchema: PremierePlaceClipsResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_edit_clips",
    description:
      "Trim, move, enable/disable, or remove ('remove', destructive tier) an existing clip on a Premiere Pro sequence track.",
    method: PREMIERE_METHODS.EDIT_CLIPS,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: PremiereEditClipsParamsSchema,
    resultSchema: PremiereEditClipsResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_razor_timeline",
    description:
      "Split clips across specified or all tracks at a target timeline timestamp in seconds.",
    method: PREMIERE_METHODS.RAZOR_TIMELINE,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereRazorTimelineParamsSchema,
    resultSchema: PremiereRazorTimelineResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_set_clip_motion",
    description:
      "Set static values or keyframes for clip Motion (position, scale, rotation, anchorPoint), Opacity, and Volume dB in batch.",
    method: PREMIERE_METHODS.SET_CLIP_MOTION,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereSetClipMotionParamsSchema,
    resultSchema: PremiereSetClipMotionResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_apply_effect_or_transition",
    description:
      "Apply, update ('set'), or remove ('remove', destructive tier) a Premiere Pro video/audio effect or transition on a target clip, with section-aware Lumetri grading (lumetriSection, delta) or parameter overrides.",
    method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: PremiereApplyEffectOrTransitionParamsSchema,
    resultSchema: PremiereApplyEffectOrTransitionResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_manage_markers",
    description:
      "List (read tier), add, update, or delete (mutate tier) timeline markers on a Premiere Pro sequence.",
    method: PREMIERE_METHODS.MANAGE_MARKERS,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereManageMarkersParamsSchema,
    resultSchema: PremiereManageMarkersResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_create_caption_track",
    description:
      "Import an .srt subtitle file and create a caption track on a Premiere Pro sequence at the given start time.",
    method: PREMIERE_METHODS.CREATE_CAPTION_TRACK,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereCreateCaptionTrackParamsSchema,
    resultSchema: PremiereCreateCaptionTrackResultSchema,
  });

  server.registerTool(
    "premiere_capture_frame",
    {
      description:
        "Capture a Premiere Pro sequence frame as an opaque PNG (alpha composited over black) and return both a native MCP image block and concise metadata JSON.",
      inputSchema: PremiereCaptureFramePublicParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsedParams = PremiereCaptureFramePublicParamsSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const raw = await invoker.invoke(
          PREMIERE_METHODS.CAPTURE_FRAME,
          { ...parsedParams.data, transferMode: "file" },
          {
            tier: "read",
            timeoutMs: CAPTURE_FRAME_TIMEOUT_MS,
          },
        );
        const result = validateResult(
          PREMIERE_METHODS.CAPTURE_FRAME,
          PremiereCaptureFrameResultSchema,
          raw,
        );
        let base64Data: string;
        if (result.framePath && result.sha256) {
          const pngBytes = await readAndConsumeVisionHandoffFile(
            result.framePath,
            result.sha256,
            options?.visionHandoffDir !== undefined
              ? { handoffDir: options.visionHandoffDir }
              : undefined,
          );
          base64Data = pngBytes.toString("base64");
        } else if (result.base64) {
          base64Data = result.base64;
        } else {
          throw new PulseError("ERR_HOST_EXECUTION", "Captured frame response missing image data");
        }
        return {
          content: [
            {
              type: "image",
              mimeType: result.mimeType,
              data: base64Data,
            },
            {
              type: "text",
              text: JSON.stringify(
                {
                  sequenceName: result.sequenceName,
                  timeSec: result.timeSec,
                  timecode: result.timecode,
                  width: result.width,
                  height: result.height,
                  mimeType: result.mimeType,
                  byteLength: result.byteLength,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "premiere_capture_clip",
    {
      description:
        "Capture a short (<=30s) Premiere Pro sequence preview clip as an H.264 MP4 (video + audio at clipPath) with optional automated QA and an opaque PNG filmstrip contact sheet (degrading cleanly to filmstrip_fallback when no export preset is available).",
      inputSchema: unwrapEffectsSchema(PremiereCaptureClipParamsSchema),
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown, extra: unknown) => {
      try {
        const parsedParams = PremiereCaptureClipParamsSchema.safeParse(args ?? {});
        if (!parsedParams.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsedParams.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const progressExtra = extra as ToolProgressExtra | undefined;
        await emitProgressNotification(
          progressExtra,
          0,
          100,
          "Starting Premiere Pro clip preview capture...",
        );
        const raw = await invoker.invoke(PREMIERE_METHODS.CAPTURE_CLIP, parsedParams.data, {
          tier: "read",
          timeoutMs: CAPTURE_CLIP_TIMEOUT_MS,
        });
        const result = validateResult(
          PREMIERE_METHODS.CAPTURE_CLIP,
          PremiereCaptureClipResultSchema,
          raw,
        );
        await emitProgressNotification(
          progressExtra,
          100,
          100,
          "Premiere Pro clip preview capture complete.",
        );

        const metadata: Record<string, unknown> = {
          sequenceName: result.sequenceName,
          mode: result.mode,
          startSec: result.startSec,
          endSec: result.endSec,
          durationSec: result.durationSec,
          width: result.width,
          height: result.height,
          clipPath: result.clipPath,
          mimeType: result.mimeType,
          byteLength: result.byteLength,
          ...(result.qa ? { qa: result.qa } : {}),
          ...(result.filmstrip
            ? {
                filmstrip: {
                  mimeType: result.filmstrip.mimeType,
                  width: result.filmstrip.width,
                  height: result.filmstrip.height,
                  times: result.filmstrip.times,
                  byteLength: result.filmstrip.byteLength,
                },
              }
            : {}),
          warnings: result.warnings,
        };

        const content: CallToolResult["content"] = [
          {
            type: "text",
            text: JSON.stringify(metadata, null, 2),
          },
        ];

        if (result.filmstrip) {
          content.push({
            type: "image",
            mimeType: result.filmstrip.mimeType,
            data: result.filmstrip.base64,
          });
        }

        return { content };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_export_sequence",
    description:
      "Queue a Premiere Pro sequence export in Adobe Media Encoder using an absolute .epr preset path and output file path.",
    method: PREMIERE_METHODS.EXPORT_SEQUENCE,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremiereExportSequenceParamsSchema,
    resultSchema: PremiereExportSequenceResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_list_installed_assets",
    description:
      "Discover installed Premiere Pro video/audio effects, transitions (via QE), and local .mogrt templates, LUTs, and .prfpset presets.",
    method: PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereListInstalledAssetsParamsSchema,
    resultSchema: PremiereListInstalledAssetsResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_get_live_context",
    description:
      "Read the live Premiere Pro co-editor context: active sequence summary, playhead time/timecode, currently selected video/audio clips, and undoStackIndex.",
    method: PREMIERE_METHODS.GET_LIVE_CONTEXT,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereGetLiveContextParamsSchema,
    resultSchema: PremiereGetLiveContextResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_get_edit_context",
    description:
      "Compound read-only edit context around the Premiere Pro playhead in a single round-trip: live context, nearby clips within [playhead - windowSec, playhead + windowSec], and detailed clip effect properties for selected clips.",
    method: PREMIERE_METHODS.GET_EDIT_CONTEXT,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereGetEditContextParamsSchema,
    advertisedSchema: PremiereGetEditContextParamsSchema.shape,
    resultSchema: PremiereGetEditContextResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_inspect_clip_effects",
    description:
      "Inspect all applied components/effects and readable parameter values on a target clip in a Premiere Pro sequence.",
    method: PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
    annotations: READ_ANNOTATIONS,
    inputSchema: PremiereInspectClipEffectsParamsSchema,
    resultSchema: PremiereInspectClipEffectsResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_place_mogrt",
    description:
      "Import a local .mogrt Motion Graphics Template onto a Premiere Pro sequence and update its Essential Graphics text and control parameters.",
    method: PREMIERE_METHODS.PLACE_MOGRT,
    annotations: MUTATE_ANNOTATIONS,
    inputSchema: PremierePlaceMogrtParamsSchema,
    resultSchema: PremierePlaceMogrtResultSchema,
  });

  registerPremiereJsonTool(server, invoker, {
    name: "premiere_batch_execute",
    description:
      "Execute up to 50 ordered Premiere Pro timeline/effect steps in one ExtendScript round-trip with step-output chaining ($steps[0].field, $steps.<id>.field, $<id>.field), optional autoCheckpoint, and stopOnError receipts (elevates to destructive tier if any step is destructive).",
    method: PREMIERE_METHODS.BATCH_EXECUTE,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    inputSchema: PremiereBatchExecuteParamsSchema,
    resultSchema: PremiereBatchExecuteResultSchema,
    progressMessages: {
      start: "Executing Premiere Pro batch...",
      complete: "Premiere Pro batch execution complete.",
    },
  });

  server.registerTool(
    "premiere_extract_project_style",
    {
      description:
        "Extract deterministic editing style telemetry (resolution, shot pacing, cuts/min, markers, track counts, effect frequencies) from the live Premiere Pro sequence.",
      inputSchema: PremiereExtractProjectStyleParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = PremiereExtractProjectStyleParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const { sequenceId, inspectClipEffects, maxInspectedClips } = parsed.data;

        const rawProject = await invoker.invoke(
          PREMIERE_METHODS.GET_PROJECT_STATE,
          { maxItems: 200, includeBins: true },
          { tier: "read", timeoutMs: READ_TIMEOUT_MS },
        );
        const projectState = validateResult(
          PREMIERE_METHODS.GET_PROJECT_STATE,
          PremiereGetProjectStateResultSchema,
          rawProject,
        );

        const rawTimeline = await invoker.invoke(
          PREMIERE_METHODS.GET_TIMELINE_STATE,
          {
            ...(sequenceId !== undefined ? { sequenceId } : {}),
            includeMarkers: true,
            includeEffects: true,
          },
          { tier: "read", timeoutMs: READ_TIMEOUT_MS },
        );
        const timelineState = validateResult(
          PREMIERE_METHODS.GET_TIMELINE_STATE,
          PremiereGetTimelineStateResultSchema,
          rawTimeline,
        );

        const clipEffects: PremiereInspectClipEffectsResult[] = [];
        if (inspectClipEffects) {
          const allTargets: Array<{
            mediaType: "video" | "audio";
            trackIndex: number;
            clipIndex: number;
          }> = [];
          for (const track of [...timelineState.videoTracks, ...timelineState.audioTracks]) {
            for (const clip of track.clips) {
              if (allTargets.length >= maxInspectedClips) {
                break;
              }
              allTargets.push({
                mediaType: track.mediaType,
                trackIndex: track.index,
                clipIndex: clip.clipIndex,
              });
            }
            if (allTargets.length >= maxInspectedClips) {
              break;
            }
          }

          for (const target of allTargets) {
            const rawInspect = await invoker.invoke(
              PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
              {
                sequenceId: timelineState.sequence.sequenceId,
                target,
                includePropertyValues: true,
              },
              { tier: "read", timeoutMs: READ_TIMEOUT_MS },
            );
            clipEffects.push(
              validateResult(
                PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
                PremiereInspectClipEffectsResultSchema,
                rawInspect,
              ),
            );
          }
        }

        const telemetry = extractPremiereProjectStyle({
          projectState,
          timelineState,
          clipEffects,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(telemetry, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "premiere_duck_music",
    {
      description:
        "Plan and optionally apply speech-aware music ducking Volume > Level keyframes on a Premiere Pro audio clip from explicit speechRegions or dialogueMediaPath silence analysis (supports dryRun: true preview without mutating the sequence).",
      inputSchema: unwrapEffectsSchema(PremiereDuckMusicParamsSchema),
      annotations: MUTATE_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = PremiereDuckMusicParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const data = parsed.data;

        const rawTimeline = await invoker.invoke(
          PREMIERE_METHODS.GET_TIMELINE_STATE,
          {
            ...(data.sequenceId !== undefined ? { sequenceId: data.sequenceId } : {}),
            includeMarkers: false,
            includeEffects: false,
          },
          { tier: "read", timeoutMs: READ_TIMEOUT_MS },
        );
        const timelineState = validateResult(
          PREMIERE_METHODS.GET_TIMELINE_STATE,
          PremiereGetTimelineStateResultSchema,
          rawTimeline,
        );

        const audioTrack = timelineState.audioTracks.find(
          (t) => t.index === data.musicTarget.trackIndex,
        );
        if (!audioTrack) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            `Audio track index ${data.musicTarget.trackIndex} not found in sequence '${timelineState.sequence.sequenceId}'`,
          );
        }

        const clip = audioTrack.clips.find((c) => {
          if (
            data.musicTarget.clipIndex !== undefined &&
            c.clipIndex !== data.musicTarget.clipIndex
          ) {
            return false;
          }
          if (
            data.musicTarget.startTicks !== undefined &&
            c.startTicks !== data.musicTarget.startTicks
          ) {
            return false;
          }
          return true;
        });
        if (!clip) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            `Target audio clip not found on audio track ${data.musicTarget.trackIndex}`,
          );
        }

        let silenceAnalysis: SilenceAnalysis | undefined;
        if (data.speechRegions === undefined && data.dialogueMediaPath !== undefined) {
          const rawSilence = await mediaServices.detectSilences(data.dialogueMediaPath, {
            thresholdDb: data.silenceThresholdDb,
            minDurationSec: data.silenceMinDurationSec,
          });
          silenceAnalysis = validateResult(
            "media_detect_silences",
            SilenceAnalysisSchema,
            rawSilence,
          );
        }

        const inPointTicks = secondsToPremiereTicks(clip.inPointSec);
        const outPointTicks = secondsToPremiereTicks(clip.outPointSec);

        const plan = planMusicDucking({
          clip: {
            startTicks: clip.startTicks,
            endTicks: clip.endTicks,
            inPointTicks,
            ...(outPointTicks > inPointTicks ? { outPointTicks } : {}),
          },
          ...(data.speechRegions !== undefined
            ? { speechRegions: data.speechRegions }
            : { silenceAnalysis }),
          speechOffsetSec: data.speechOffsetSec,
          normalDb: data.normalDb,
          duckDb: data.duckDb,
          attackSec: data.attackSec,
          holdBeforeSec: data.holdBeforeSec,
          holdAfterSec: data.holdAfterSec,
          releaseSec: data.releaseSec,
          mergeGapSec: data.mergeGapSec,
          minSpeechDurationSec: data.minSpeechDurationSec,
          interpolation: data.interpolation,
        });

        const warnings = [...plan.warnings];
        let applied = false;

        if (!data.dryRun) {
          if (plan.keyframes.length > 0) {
            const rawSet = await invoker.invoke(
              PREMIERE_METHODS.SET_CLIP_MOTION,
              {
                sequenceId: timelineState.sequence.sequenceId,
                items: [
                  {
                    target: data.musicTarget,
                    keyframes: plan.keyframes.map((kf) => ({
                      property: "volumeDb" as const,
                      timeOffsetSec: kf.timeOffsetSec,
                      value: kf.volumeDb,
                      interpolation: kf.interpolation,
                    })),
                  },
                ],
              },
              { tier: "mutate", timeoutMs: MUTATION_TIMEOUT_MS },
            );
            const setResult = validateResult(
              PREMIERE_METHODS.SET_CLIP_MOTION,
              PremiereSetClipMotionResultSchema,
              rawSet,
            );
            warnings.push(...setResult.warnings);
            applied = setResult.updated.reduce((sum, item) => sum + item.keyframesSet, 0) > 0;
          } else if (warnings.length === 0) {
            warnings.push(
              "No ducking keyframes overlap the target music clip; skipped applying volume automation.",
            );
          }
        }

        const validated = validateResult("premiere_duck_music", PremiereDuckMusicResultSchema, {
          dryRun: data.dryRun,
          sequenceId: timelineState.sequence.sequenceId,
          clipName: clip.name,
          trackIndex: data.musicTarget.trackIndex,
          clipIndex: clip.clipIndex,
          mergedSpeechRegionCount: plan.mergedSpeechRegions.length,
          keyframeCount: plan.keyframes.length,
          keyframes: plan.keyframes,
          applied,
          warnings,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // ── 8 Local Media & SFX Engine Tools (no Premiere connection required) ─────

  server.registerTool(
    "media_probe",
    {
      description:
        "Probe a local video or audio file via FFprobe to inspect streams, codec, dimensions, rational frame rate, duration, and provenance hash.",
      inputSchema: MediaProbeParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaProbeParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const raw = await mediaServices.probe(parsed.data.filePath);
        const validated = validateResult("media_probe", MediaProbeResultSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_detect_silences",
    {
      description:
        "Analyze a local audio/video file to detect silence regions and frame-aligned non-silent keepSegments.",
      inputSchema: MediaDetectSilencesParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaDetectSilencesParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const opts = {
          ...(parsed.data.thresholdDb !== undefined
            ? { thresholdDb: parsed.data.thresholdDb }
            : {}),
          ...(parsed.data.minDurationSec !== undefined
            ? { minDurationSec: parsed.data.minDurationSec }
            : {}),
          ...(parsed.data.keepMarginSec !== undefined
            ? { keepMarginSec: parsed.data.keepMarginSec }
            : {}),
        };
        const raw = await mediaServices.detectSilences(parsed.data.filePath, opts);
        const validated = validateResult("media_detect_silences", SilenceAnalysisSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_detect_beats",
    {
      description:
        "Estimate BPM and generate a rationally frame-snapped musical beat grid from a local audio or video file.",
      inputSchema: MediaDetectBeatsParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaDetectBeatsParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const opts = {
          ...(parsed.data.bpmHint !== undefined ? { bpmHint: parsed.data.bpmHint } : {}),
          ...(parsed.data.beatsPerBar !== undefined
            ? { beatsPerBar: parsed.data.beatsPerBar }
            : {}),
        };
        const raw = await mediaServices.detectBeats(parsed.data.filePath, opts);
        const validated = validateResult("media_detect_beats", BeatGridAnalysisSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_detect_scenes",
    {
      description:
        "Detect visual scene cuts and shot intervals in a local video file using FFmpeg scene change detection.",
      inputSchema: MediaDetectScenesParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaDetectScenesParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const opts = {
          ...(parsed.data.threshold !== undefined ? { threshold: parsed.data.threshold } : {}),
          ...(parsed.data.minSceneDurationSec !== undefined
            ? { minSceneDurationSec: parsed.data.minSceneDurationSec }
            : {}),
        };
        const raw = await mediaServices.detectScenes(parsed.data.filePath, opts);
        const validated = validateResult("media_detect_scenes", SceneAnalysisSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_analyze_loudness",
    {
      description:
        "Measure integrated loudness (LUFS), true peak (dBTP), loudness range, clipping status, and optional black lead duration.",
      inputSchema: MediaAnalyzeLoudnessParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaAnalyzeLoudnessParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const opts = {
          ...(parsed.data.blackLeadLookaheadSec !== undefined
            ? { blackLeadLookaheadSec: parsed.data.blackLeadLookaheadSec }
            : {}),
        };
        const raw = await mediaServices.analyzeLoudness(parsed.data.filePath, opts);
        const validated = validateResult("media_analyze_loudness", LoudnessReportSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_search_sfx",
    {
      description:
        "Search local SFX directories, CC0 manifests, and optional Freesound catalog with license filtering; optionally download a matching item by downloadItemId into targetDir.",
      inputSchema: MediaSearchSfxBaseSchema,
      annotations: MUTATE_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaSearchSfxParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const data = parsed.data;
        const searchParams: SfxSearchParams = {
          query: data.query,
          allowedLicenses: data.allowedLicenses,
          limit: data.limit,
          ...(data.minDurationSec !== undefined ? { minDurationSec: data.minDurationSec } : {}),
          ...(data.maxDurationSec !== undefined ? { maxDurationSec: data.maxDurationSec } : {}),
        };

        const rawSearch = await mediaServices.searchSfx(searchParams);
        const validatedSearch = validateResult(
          "media_search_sfx",
          SfxSearchResultSchema,
          rawSearch,
        );

        if (data.downloadItemId !== undefined && data.targetDir !== undefined) {
          const matchedItem = validatedSearch.items.find((item) => item.id === data.downloadItemId);
          if (!matchedItem) {
            throw new PulseError(
              "ERR_INVALID_PARAMS",
              `SFX item '${data.downloadItemId}' was not found in search results`,
            );
          }
          const downloaded = await mediaServices.downloadSfx(matchedItem, data.targetDir, {
            allowedLicenses: searchParams.allowedLicenses,
            ...(data.overwrite !== undefined ? { overwrite: data.overwrite } : {}),
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ search: validatedSearch, downloaded }, null, 2),
              },
            ],
          };
        }

        return {
          content: [{ type: "text", text: JSON.stringify({ search: validatedSearch }, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_transcribe",
    {
      description:
        "Transcribe speech in a local audio or video file with word-level timestamps using the optional faster-whisper Python sidecar.",
      inputSchema: MediaTranscribeParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaTranscribeParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const opts = {
          ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
          ...(parsed.data.language !== undefined ? { language: parsed.data.language } : {}),
        };
        const raw = await mediaServices.transcribe(parsed.data.filePath, opts);
        const validated = validateResult("media_transcribe", TranscriptResultSchema, raw);
        return {
          content: [{ type: "text", text: JSON.stringify(validated, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "media_extract_reference_breakdown",
    {
      description:
        "Run deterministic local telemetry extraction (probe, scene cuts, BPM beat grid, and LUFS loudness) on a reference video/audio file without requiring Premiere Pro.",
      inputSchema: MediaExtractReferenceBreakdownParamsSchema,
      annotations: READ_ANNOTATIONS,
    },
    async (args: unknown) => {
      try {
        const parsed = MediaExtractReferenceBreakdownParamsSchema.safeParse(args ?? {});
        if (!parsed.success) {
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            parsed.error.issues.map((i) => i.message).join("; ") || "Invalid tool arguments",
          );
        }
        const data = parsed.data;
        const breakdown = await extractReferenceBreakdown({
          mediaPath: data.mediaPath,
          mediaServices,
          ...(data.sceneThreshold !== undefined ? { sceneThreshold: data.sceneThreshold } : {}),
          ...(data.minSceneDurationSec !== undefined
            ? { minSceneDurationSec: data.minSceneDurationSec }
            : {}),
          ...(data.bpmHint !== undefined ? { bpmHint: data.bpmHint } : {}),
          ...(data.beatsPerBar !== undefined ? { beatsPerBar: data.beatsPerBar } : {}),
          ...(data.blackLeadLookaheadSec !== undefined
            ? { blackLeadLookaheadSec: data.blackLeadLookaheadSec }
            : {}),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(breakdown, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
