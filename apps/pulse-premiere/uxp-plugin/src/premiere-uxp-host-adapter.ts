import {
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
  PulseError,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type PermissionTier,
  type PremiereApplyEffectOrTransitionParams,
  type PremiereBatchExecuteParams,
  type PremiereCaptureFrameParams,
  type PremiereCheckpointSequenceParams,
  type PremiereCreateSequenceParams,
  type PremiereEditClipsParams,
  type PremiereExportSequenceParams,
  type PremiereGetEditContextParams,
  type PremiereGetLiveContextParams,
  type PremiereGetProjectStateParams,
  type PremiereGetTimelineStateParams,
  type PremiereImportMediaParams,
  type PremiereInspectClipEffectsParams,
  type PremiereInstalledAsset,
  type PremiereListInstalledAssetsParams,
  type PremiereManageMarkersParams,
  type PremiereManageTracksParams,
  type PremierePlaceClipsParams,
  type PremiereRazorTimelineParams,
  type PremiereSetClipMotionParams,
} from "@pulse/protocol";
import { z } from "zod";
import {
  resolveBatchStepParams,
  validateBatchStepsUpfront,
  type CompletedBatchStep,
} from "./batch-resolver.js";
import type {
  PremiereUxpApi,
  UxpComponent,
  UxpComponentParam,
  UxpCompoundAction,
  UxpMarker,
  UxpProject,
  UxpProjectItem,
  UxpSequence,
  UxpTickTime,
  UxpTrack,
  UxpTrackItem,
} from "./premiere-uxp-api.js";

const TICKS_PER_SECOND = 254_016_000_000;
const DEFAULT_TIMEBASE_TICKS = 8_467_200_000;
const CHECKPOINT_PREFIX = "[checkpoint]";
const UTC_STAMP_RE = /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
const MAX_EDIT_CONTEXT_NEARBY_CLIPS = 100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export interface PremiereUxpHostAdapterOptions {
  api: PremiereUxpApi;
  hostVersion?: string;
  defaultUndoPrefix?: string;
}

const TIER_RANK: Record<PermissionTier, number> = {
  read: 0,
  mutate: 1,
  destructive: 2,
};

interface MethodContract {
  paramsSchema: z.ZodTypeAny;
  resultSchema: z.ZodTypeAny;
  allowUndefinedParams?: boolean;
  acceptsSequenceId?: boolean;
}

const METHOD_CONTRACTS: Record<string, MethodContract> = {
  [PREMIERE_METHODS.HEALTH_CHECK]: {
    paramsSchema: PremiereHealthCheckParamsSchema,
    resultSchema: PremiereHealthCheckResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: false,
  },
  [PREMIERE_METHODS.GET_PROJECT_STATE]: {
    paramsSchema: PremiereGetProjectStateParamsSchema,
    resultSchema: PremiereGetProjectStateResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: false,
  },
  [PREMIERE_METHODS.GET_TIMELINE_STATE]: {
    paramsSchema: PremiereGetTimelineStateParamsSchema,
    resultSchema: PremiereGetTimelineStateResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.CHECKPOINT_SEQUENCE]: {
    paramsSchema: PremiereCheckpointSequenceParamsSchema,
    resultSchema: PremiereCheckpointSequenceResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.IMPORT_MEDIA]: {
    paramsSchema: PremiereImportMediaParamsSchema,
    resultSchema: PremiereImportMediaResultSchema,
    acceptsSequenceId: false,
  },
  [PREMIERE_METHODS.CREATE_SEQUENCE]: {
    paramsSchema: PremiereCreateSequenceParamsSchema,
    resultSchema: PremiereCreateSequenceResultSchema,
    acceptsSequenceId: false,
  },
  [PREMIERE_METHODS.MANAGE_TRACKS]: {
    paramsSchema: PremiereManageTracksParamsSchema,
    resultSchema: PremiereManageTracksResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.PLACE_CLIPS]: {
    paramsSchema: PremierePlaceClipsParamsSchema,
    resultSchema: PremierePlaceClipsResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.EDIT_CLIPS]: {
    paramsSchema: PremiereEditClipsParamsSchema,
    resultSchema: PremiereEditClipsResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.RAZOR_TIMELINE]: {
    paramsSchema: PremiereRazorTimelineParamsSchema,
    resultSchema: PremiereRazorTimelineResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.SET_CLIP_MOTION]: {
    paramsSchema: PremiereSetClipMotionParamsSchema,
    resultSchema: PremiereSetClipMotionResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION]: {
    paramsSchema: PremiereApplyEffectOrTransitionParamsSchema,
    resultSchema: PremiereApplyEffectOrTransitionResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.MANAGE_MARKERS]: {
    paramsSchema: PremiereManageMarkersParamsSchema,
    resultSchema: PremiereManageMarkersResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.CREATE_CAPTION_TRACK]: {
    paramsSchema: PremiereCreateCaptionTrackParamsSchema,
    resultSchema: PremiereCreateCaptionTrackResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.CAPTURE_FRAME]: {
    paramsSchema: PremiereCaptureFrameParamsSchema,
    resultSchema: PremiereCaptureFrameResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.CAPTURE_CLIP]: {
    paramsSchema: PremiereCaptureClipParamsSchema,
    resultSchema: PremiereCaptureClipResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.EXPORT_SEQUENCE]: {
    paramsSchema: PremiereExportSequenceParamsSchema,
    resultSchema: PremiereExportSequenceResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.LIST_INSTALLED_ASSETS]: {
    paramsSchema: PremiereListInstalledAssetsParamsSchema,
    resultSchema: PremiereListInstalledAssetsResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: false,
  },
  [PREMIERE_METHODS.INSPECT_CLIP_EFFECTS]: {
    paramsSchema: PremiereInspectClipEffectsParamsSchema,
    resultSchema: PremiereInspectClipEffectsResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.GET_LIVE_CONTEXT]: {
    paramsSchema: PremiereGetLiveContextParamsSchema,
    resultSchema: PremiereGetLiveContextResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.GET_EDIT_CONTEXT]: {
    paramsSchema: PremiereGetEditContextParamsSchema,
    resultSchema: PremiereGetEditContextResultSchema,
    allowUndefinedParams: true,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.PLACE_MOGRT]: {
    paramsSchema: PremierePlaceMogrtParamsSchema,
    resultSchema: PremierePlaceMogrtResultSchema,
    acceptsSequenceId: true,
  },
  [PREMIERE_METHODS.BATCH_EXECUTE]: {
    paramsSchema: PremiereBatchExecuteParamsSchema,
    resultSchema: PremiereBatchExecuteResultSchema,
    acceptsSequenceId: false,
  },
};

class BatchTransactionAbortError extends Error {
  constructor() {
    super("Batch transaction aborted for atomic rollback");
    this.name = "BatchTransactionAbortError";
  }
}

function readActionField(params: unknown): string | undefined {
  if (typeof params === "object" && params !== null && "action" in params) {
    const action = (params as { action?: unknown }).action;
    return typeof action === "string" ? action : undefined;
  }
  return undefined;
}

/**
 * Authoritative permission tier resolver for Adobe Premiere Pro RPC methods (UXP sandbox safe).
 */
export function resolvePremiereUxpMethodTier(method: string, params?: unknown): PermissionTier {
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
            if (resolvePremiereUxpMethodTier(stepMethod, stepParams) === "destructive") {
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

function assertNoNulBytes(value: unknown, seen = new WeakSet<object>()): void {
  if (typeof value === "string") {
    if (value.includes("\u0000")) {
      throw new PulseError("ERR_INVALID_PARAMS", "Parameters must not contain NUL (\\u0000) bytes");
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoNulBytes(item, seen);
    }
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assertNoNulBytes(k, seen);
    assertNoNulBytes(v, seen);
  }
}

function normalizeFrameRate(rawFps: number): number {
  if (!Number.isFinite(rawFps) || rawFps <= 0) {
    return 30;
  }
  if (Math.abs(rawFps - 23.976) < 0.02) {
    return 24000 / 1001;
  }
  if (Math.abs(rawFps - 29.97) < 0.02) {
    return 30000 / 1001;
  }
  if (Math.abs(rawFps - 59.94) < 0.02) {
    return 60000 / 1001;
  }
  const nearestInt = Math.round(rawFps);
  if (nearestInt > 0 && Math.abs(rawFps - nearestInt) < 0.001) {
    return nearestInt;
  }
  return rawFps;
}

function parseTimebaseTicks(timebase: string | number | undefined): number {
  const num = Number(timebase);
  if (!Number.isFinite(num) || num <= 0) {
    return DEFAULT_TIMEBASE_TICKS;
  }
  return Math.round(num);
}

function timebaseToFrameRate(timebase: string | number | undefined): number {
  return normalizeFrameRate(TICKS_PER_SECOND / parseTimebaseTicks(timebase));
}

function secondsToTicksString(seconds: number, frameTicks?: number): string {
  const safeSec = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  let ticks: number;
  if (typeof frameTicks === "number" && Number.isFinite(frameTicks) && frameTicks > 0) {
    const frameIndex = Math.round((safeSec * TICKS_PER_SECOND) / frameTicks);
    ticks = frameIndex * frameTicks;
  } else {
    ticks = Math.round(safeSec * TICKS_PER_SECOND);
  }
  if (!Number.isFinite(ticks) || ticks < 0) {
    return "0";
  }
  return Math.round(ticks).toFixed(0);
}

function ticksToSeconds(ticksStr: string | number | undefined): number {
  const num = Number(ticksStr);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return num / TICKS_PER_SECOND;
}

function readTickTimeSeconds(timeObj: UxpTickTime | null | undefined): number {
  if (!timeObj) {
    return 0;
  }
  if (typeof timeObj.ticks === "string" && /^\d+$/.test(timeObj.ticks)) {
    return ticksToSeconds(timeObj.ticks);
  }
  if (
    typeof timeObj.ticksNumber === "number" &&
    Number.isFinite(timeObj.ticksNumber) &&
    timeObj.ticksNumber >= 0
  ) {
    return ticksToSeconds(timeObj.ticksNumber);
  }
  if (typeof timeObj.ticks === "number" && Number.isFinite(timeObj.ticks) && timeObj.ticks >= 0) {
    return ticksToSeconds(timeObj.ticks);
  }
  if (
    typeof timeObj.seconds === "number" &&
    Number.isFinite(timeObj.seconds) &&
    timeObj.seconds >= 0
  ) {
    return timeObj.seconds;
  }
  return 0;
}

function readTickTimeTicks(timeObj: UxpTickTime | null | undefined): string {
  if (!timeObj) {
    return "0";
  }
  if (typeof timeObj.ticks === "string" && /^\d+$/.test(timeObj.ticks)) {
    return timeObj.ticks;
  }
  if (
    typeof timeObj.ticksNumber === "number" &&
    Number.isFinite(timeObj.ticksNumber) &&
    timeObj.ticksNumber >= 0
  ) {
    return Math.round(timeObj.ticksNumber).toFixed(0);
  }
  if (typeof timeObj.ticks === "number" && Number.isFinite(timeObj.ticks) && timeObj.ticks >= 0) {
    return Math.round(timeObj.ticks).toFixed(0);
  }
  return secondsToTicksString(readTickTimeSeconds(timeObj));
}

function pad2(n: number): string {
  const safe = Math.floor(Math.max(0, n));
  return safe < 10 ? `0${safe}` : String(safe);
}

function secondsToTimecode(seconds: number, timebaseTicks: string | number | undefined): string {
  const frameTicks = parseTimebaseTicks(timebaseTicks);
  const nominalFps = Math.max(1, Math.round(TICKS_PER_SECOND / frameTicks));
  const safeSec = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalFrames = Math.max(0, Math.round((safeSec * TICKS_PER_SECOND) / frameTicks));

  const frames = totalFrames % nominalFps;
  const totalSecs = Math.floor(totalFrames / nominalFps);
  const secs = totalSecs % 60;
  const totalMins = Math.floor(totalSecs / 60);
  const mins = totalMins % 60;
  const hours = Math.floor(totalMins / 60);

  return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}:${pad2(frames)}`;
}

function formatUtcStamp(): string {
  const d = new Date();
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}-${pad2(d.getUTCMinutes())}-${pad2(d.getUTCSeconds())}Z`
  );
}

function dbToPremiereLinearVolume(db: number): number {
  if (!Number.isFinite(db) || db <= -96) {
    return 0;
  }
  return Math.max(0, Math.min(1, 0.17782794 * Math.pow(10, db / 20)));
}

function normalizePathForCompare(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length) {
    return false;
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return false;
    }
  }
  return true;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
    out += i + 1 < len ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : "=";
    out += i + 2 < len ? BASE64_ALPHABET[triplet & 0x3f] : "=";
  }
  return out;
}

function mapProjectItemType(
  item: UxpProjectItem,
): "clip" | "bin" | "sequence" | "root" | "file" | "unknown" {
  if (item.type === "clip" || item.type === 1) {
    return "clip";
  }
  if (item.type === "bin" || item.type === 2 || item.isBin === true) {
    return "bin";
  }
  if (item.type === "root" || item.type === 3) {
    return "root";
  }
  if (item.type === "file" || item.type === 4) {
    return "file";
  }
  if (item.type === "sequence") {
    return "sequence";
  }
  return "unknown";
}

/**
 * Native Adobe Premiere Pro 25.6+ UXP `HostAdapter` implementation.
 * Wraps mutating operations in `project.lockedAccess` + `project.executeTransaction`
 * so multi-step `premiere.batch_execute` edits commit or roll back atomically as a single undo step.
 */
export class PremiereUxpHostAdapter implements HostAdapter {
  private readonly api: PremiereUxpApi;
  private readonly configuredHostVersion?: string;
  private readonly defaultUndoPrefix: string;

  constructor(options: PremiereUxpHostAdapterOptions) {
    this.api = options.api;
    this.configuredHostVersion = options.hostVersion;
    this.defaultUndoPrefix = options.defaultUndoPrefix ?? "Pulse";
  }

  resolveMethodTier(method: string, params?: unknown): PermissionTier {
    return resolvePremiereUxpMethodTier(method, params);
  }

  async getCapabilities(): Promise<HostCapabilities> {
    const hostVersion = this.configuredHostVersion ?? this.api.appVersion ?? "25.6.0";
    return {
      app: "premiere",
      hostVersion,
      adapterKind: "uxp",
      supportsAtomicUndoGroup: true,
      supportsSequenceSnapshot: true,
      canEnumerateInstalledEffects: Boolean(
        this.api.VideoFilterFactory || this.api.TransitionFactory,
      ),
      canCaptureFrame: Boolean(this.api.Exporter?.exportFramePNG),
    };
  }

  async execute<TParams, TResult>(
    method: string,
    params: TParams,
    ctx: ExecutionContext,
  ): Promise<TResult> {
    if (ctx.signal?.aborted) {
      throw new PulseError("ERR_TIMEOUT", `Premiere Pro UXP call "${method}" was aborted`);
    }

    const contract = Object.prototype.hasOwnProperty.call(METHOD_CONTRACTS, method)
      ? METHOD_CONTRACTS[method]
      : undefined;
    if (!contract) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unknown Premiere Pro method: ${method}`);
    }

    const inputParams =
      params === undefined && contract.allowUndefinedParams ? {} : (params as unknown);

    assertNoNulBytes(method);
    assertNoNulBytes(inputParams);

    const requiredTier = this.resolveMethodTier(method, inputParams);
    if (TIER_RANK[ctx.tier] < TIER_RANK[requiredTier]) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Method "${method}" requires "${requiredTier}" tier (got "${ctx.tier}")`,
      );
    }

    const parsedParams = contract.paramsSchema.safeParse(inputParams);
    if (!parsedParams.success) {
      throw new PulseError("ERR_INVALID_PARAMS", `Invalid parameters for ${method}`, {
        issues: parsedParams.error.issues,
      });
    }

    const rawResult = await this.dispatchMethod(method, parsedParams.data, ctx, null);

    const parsedResult = contract.resultSchema.safeParse(rawResult);
    if (!parsedResult.success) {
      throw new PulseError("ERR_HOST_EXECUTION", `Invalid result payload returned by ${method}`, {
        issues: parsedResult.error.issues,
      });
    }

    return parsedResult.data as TResult;
  }

  private async dispatchMethod(
    method: string,
    params: unknown,
    ctx: ExecutionContext,
    activeTx: UxpCompoundAction | null,
  ): Promise<unknown> {
    switch (method) {
      case PREMIERE_METHODS.HEALTH_CHECK:
        return await this.handleHealthCheck();
      case PREMIERE_METHODS.GET_PROJECT_STATE:
        return await this.handleGetProjectState(params as PremiereGetProjectStateParams);
      case PREMIERE_METHODS.GET_TIMELINE_STATE:
        return await this.handleGetTimelineState(params as PremiereGetTimelineStateParams);
      case PREMIERE_METHODS.GET_LIVE_CONTEXT:
        return await this.handleGetLiveContext(params as PremiereGetLiveContextParams);
      case PREMIERE_METHODS.GET_EDIT_CONTEXT:
        return await this.handleGetEditContext(params as PremiereGetEditContextParams);
      case PREMIERE_METHODS.CHECKPOINT_SEQUENCE:
        return await this.handleCheckpointSequence(
          params as PremiereCheckpointSequenceParams,
          activeTx,
        );
      case PREMIERE_METHODS.IMPORT_MEDIA:
        return await this.handleImportMedia(params as PremiereImportMediaParams, activeTx);
      case PREMIERE_METHODS.CREATE_SEQUENCE:
        return await this.handleCreateSequence(params as PremiereCreateSequenceParams, activeTx);
      case PREMIERE_METHODS.MANAGE_TRACKS:
        return await this.handleManageTracks(params as PremiereManageTracksParams, activeTx);
      case PREMIERE_METHODS.PLACE_CLIPS:
        return await this.handlePlaceClips(params as PremierePlaceClipsParams, activeTx);
      case PREMIERE_METHODS.EDIT_CLIPS:
        return await this.handleEditClips(params as PremiereEditClipsParams, activeTx);
      case PREMIERE_METHODS.MANAGE_MARKERS:
        return await this.handleManageMarkers(params as PremiereManageMarkersParams, activeTx);
      case PREMIERE_METHODS.INSPECT_CLIP_EFFECTS:
        return await this.handleInspectClipEffects(params as PremiereInspectClipEffectsParams);
      case PREMIERE_METHODS.BATCH_EXECUTE:
        return await this.handleBatchExecute(params as PremiereBatchExecuteParams, ctx);
      case PREMIERE_METHODS.LIST_INSTALLED_ASSETS:
        return await this.handleListInstalledAssets(params as PremiereListInstalledAssetsParams);
      case PREMIERE_METHODS.SET_CLIP_MOTION:
        return await this.handleSetClipMotion(params as PremiereSetClipMotionParams, activeTx);
      case PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION:
        return await this.handleApplyEffectOrTransition(
          params as PremiereApplyEffectOrTransitionParams,
          activeTx,
        );
      case PREMIERE_METHODS.RAZOR_TIMELINE:
        return await this.handleRazorTimeline(params as PremiereRazorTimelineParams, activeTx);
      case PREMIERE_METHODS.EXPORT_SEQUENCE:
        return await this.handleExportSequence(params as PremiereExportSequenceParams);
      case PREMIERE_METHODS.CAPTURE_FRAME:
        return await this.handleCaptureFrame(params as PremiereCaptureFrameParams);
      case PREMIERE_METHODS.PLACE_MOGRT:
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "premiere.place_mogrt is not supported by Premiere Pro 25.6 UXP APIs. Switch to CEP 12 (pulse setup --runtime cep) for MOGRT placement and text control editing.",
        );
      case PREMIERE_METHODS.CREATE_CAPTION_TRACK:
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "premiere.create_caption_track is not supported by Premiere Pro 25.6 UXP APIs. Switch to CEP 12 (pulse setup --runtime cep) for native caption track creation.",
        );
      case PREMIERE_METHODS.CAPTURE_CLIP:
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "premiere.capture_clip is not supported by Premiere Pro 25.6 UXP APIs when direct H.264 preset export is unavailable. Switch to CEP 12 (pulse setup --runtime cep) for clip capture and motion QA.",
        );
      default:
        throw new PulseError("ERR_INVALID_PARAMS", `Unknown Premiere Pro method: ${method}`);
    }
  }

  private async requireProject(): Promise<UxpProject> {
    const project = await this.api.Project.getActiveProject();
    if (!project) {
      throw new PulseError("ERR_HOST_EXECUTION", "No active Premiere Pro project");
    }
    return project;
  }

  private async resolveSequence(project: UxpProject, sequenceId?: string): Promise<UxpSequence> {
    if (sequenceId) {
      const sequences = await project.getSequences();
      const matched = sequences.find((seq) => seq.guid === sequenceId);
      if (!matched) {
        throw new PulseError("ERR_HOST_EXECUTION", `Sequence not found: ${sequenceId}`);
      }
      return matched;
    }
    const active = await project.getActiveSequence();
    if (!active) {
      throw new PulseError("ERR_HOST_EXECUTION", "No active Premiere Pro sequence");
    }
    return active;
  }

  private async runInTransaction<T>(
    project: UxpProject,
    label: string,
    activeTx: UxpCompoundAction | null,
    fn: (compoundAction: UxpCompoundAction) => Promise<T>,
  ): Promise<T> {
    if (activeTx !== null) {
      return await fn(activeTx);
    }
    let result!: T;
    await project.lockedAccess(async () => {
      await project.executeTransaction(async (compoundAction) => {
        result = await fn(compoundAction);
      }, `${this.defaultUndoPrefix}: ${label}`);
    });
    return result;
  }

  private async readUndoStackIndex(project: UxpProject | null | undefined): Promise<number | null> {
    if (!project?.getUndoStackIndex) {
      return null;
    }
    const idx = await project.getUndoStackIndex();
    if (typeof idx === "number" && Number.isFinite(idx) && idx >= 0) {
      return Math.floor(idx);
    }
    return null;
  }

  private async readProjectItemName(item: UxpProjectItem): Promise<string> {
    if (item.getName) {
      return String((await item.getName()) ?? "");
    }
    return String(item.name ?? "");
  }

  private async readProjectItemNodeId(item: UxpProjectItem): Promise<string> {
    if (item.getNodeId) {
      const id = await item.getNodeId();
      if (id) {
        return id;
      }
    }
    return item.nodeId ?? "unknown";
  }

  private async readProjectItemMediaPath(item: UxpProjectItem): Promise<string | null> {
    const fn = item.getMediaPath ?? item.getMediaFilePath;
    if (!fn) {
      return null;
    }
    const mediaPath = await fn.call(item);
    return typeof mediaPath === "string" && mediaPath.length > 0 ? mediaPath : null;
  }

  private async getSequenceTracks(
    seq: UxpSequence,
    mediaType: "video" | "audio",
  ): Promise<UxpTrack[]> {
    if (mediaType === "audio") {
      if (seq.getAudioTracks) {
        return await seq.getAudioTracks();
      }
      const count = seq.getAudioTrackCount ? await seq.getAudioTrackCount() : 0;
      const tracks: UxpTrack[] = [];
      for (let i = 0; i < count; i += 1) {
        const track = seq.getAudioTrack ? await seq.getAudioTrack(i) : null;
        if (track) {
          tracks.push(track);
        }
      }
      return tracks;
    }

    if (seq.getVideoTracks) {
      return await seq.getVideoTracks();
    }
    const count = seq.getVideoTrackCount ? await seq.getVideoTrackCount() : 0;
    const tracks: UxpTrack[] = [];
    for (let i = 0; i < count; i += 1) {
      const track = seq.getVideoTrack ? await seq.getVideoTrack(i) : null;
      if (track) {
        tracks.push(track);
      }
    }
    return tracks;
  }

  private async getTrackAt(
    seq: UxpSequence,
    mediaType: "video" | "audio",
    trackIndex: number,
  ): Promise<UxpTrack> {
    const tracks = await this.getSequenceTracks(seq, mediaType);
    const track = tracks[trackIndex];
    if (!track) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `${mediaType} track index out of range: ${trackIndex}`,
      );
    }
    return track;
  }

  private async getTrackClips(track: UxpTrack): Promise<UxpTrackItem[]> {
    if (!track.getTrackItems) {
      return [];
    }
    return (await track.getTrackItems(1, false)) ?? [];
  }

  private async getComponentList(clip: UxpTrackItem): Promise<UxpComponent[]> {
    if (!clip.getComponentChain) {
      return [];
    }
    const chain = await clip.getComponentChain();
    if (!chain) {
      return [];
    }
    if (chain.getComponents) {
      return (await chain.getComponents()) ?? [];
    }
    const count = chain.getComponentCount ? await chain.getComponentCount() : 0;
    const comps: UxpComponent[] = [];
    for (let i = 0; i < count; i += 1) {
      const comp = chain.getComponentAtIndex ? await chain.getComponentAtIndex(i) : null;
      if (comp) {
        comps.push(comp);
      }
    }
    return comps;
  }

  private async getComponentParams(comp: UxpComponent): Promise<UxpComponentParam[]> {
    if (comp.getParamList) {
      return (await comp.getParamList()) ?? [];
    }
    const count = comp.getParamCount ? await comp.getParamCount() : 0;
    const params: UxpComponentParam[] = [];
    for (let i = 0; i < count; i += 1) {
      const p = comp.getParam ? await comp.getParam(i) : null;
      if (p) {
        params.push(p);
      }
    }
    return params;
  }

  private async readComponentName(comp: UxpComponent): Promise<string> {
    if (comp.getDisplayName) {
      return String((await comp.getDisplayName()) ?? "");
    }
    return String(comp.displayName ?? "");
  }

  private async readComponentMatchName(comp: UxpComponent): Promise<string | undefined> {
    if (comp.getMatchName) {
      const m = await comp.getMatchName();
      return typeof m === "string" && m.length > 0 ? m : undefined;
    }
    return typeof comp.matchName === "string" && comp.matchName.length > 0
      ? comp.matchName
      : undefined;
  }

  private async readParamName(param: UxpComponentParam): Promise<string> {
    if (param.getDisplayName) {
      return String((await param.getDisplayName()) ?? "");
    }
    return String(param.displayName ?? "");
  }

  private async summarizeSequence(seq: UxpSequence): Promise<Record<string, unknown>> {
    const name = seq.getName ? await seq.getName() : seq.name;
    const frameSize = seq.getFrameSize ? await seq.getFrameSize() : { width: 1920, height: 1080 };
    const rawTimebase = seq.getTimebase ? await seq.getTimebase() : DEFAULT_TIMEBASE_TICKS;
    const timebaseNum = parseTimebaseTicks(rawTimebase);
    const endTime = seq.getEndTime ? await seq.getEndTime() : undefined;
    const videoTracks = await this.getSequenceTracks(seq, "video");
    const audioTracks = await this.getSequenceTracks(seq, "audio");

    return {
      sequenceId: seq.guid || "unknown",
      name: name || "Untitled",
      width: Math.max(1, Math.round(frameSize.width || 1920)),
      height: Math.max(1, Math.round(frameSize.height || 1080)),
      frameRate: timebaseToFrameRate(timebaseNum),
      timebaseTicks: Math.round(timebaseNum).toFixed(0),
      durationSec: readTickTimeSeconds(endTime),
      videoTrackCount: videoTracks.length,
      audioTrackCount: audioTracks.length,
    };
  }

  private async summarizeProjectItem(
    item: UxpProjectItem,
    binPath?: string,
  ): Promise<Record<string, unknown>> {
    const children = item.getItems ? await item.getItems() : undefined;
    const out: Record<string, unknown> = {
      nodeId: await this.readProjectItemNodeId(item),
      name: await this.readProjectItemName(item),
      type: mapProjectItemType(item),
      mediaPath: await this.readProjectItemMediaPath(item),
    };
    if (binPath && binPath.length > 0) {
      out.binPath = binPath;
    }
    if (Array.isArray(children)) {
      out.childrenCount = children.length;
    }
    return out;
  }

  private async summarizeTrackClip(
    clip: UxpTrackItem,
    clipIndex: number,
    includeEffects: boolean,
  ): Promise<Record<string, unknown>> {
    const projectItem = clip.getProjectItem ? await clip.getProjectItem() : null;
    const nodeId = projectItem ? await this.readProjectItemNodeId(projectItem) : null;
    const mediaPath = projectItem ? await this.readProjectItemMediaPath(projectItem) : null;
    const start = clip.getStartTime ? await clip.getStartTime() : undefined;
    const end = clip.getEndTime ? await clip.getEndTime() : undefined;
    const inPt = clip.getInPoint ? await clip.getInPoint() : undefined;
    const outPt = clip.getOutPoint ? await clip.getOutPoint() : undefined;
    const disabled = clip.isDisabled ? Boolean(await clip.isDisabled()) : false;
    const name = clip.getName ? await clip.getName() : String(clip.name ?? "");

    const effects: string[] = [];
    if (includeEffects) {
      const comps = await this.getComponentList(clip);
      for (const comp of comps) {
        const displayName = await this.readComponentName(comp);
        if (displayName.length > 0) {
          effects.push(displayName);
        }
      }
    }

    return {
      clipIndex,
      name,
      nodeId,
      mediaPath,
      startSec: readTickTimeSeconds(start),
      endSec: readTickTimeSeconds(end),
      startTicks: readTickTimeTicks(start),
      endTicks: readTickTimeTicks(end),
      inPointSec: readTickTimeSeconds(inPt),
      outPointSec: readTickTimeSeconds(outPt),
      disabled,
      effects,
    };
  }

  private async summarizeSelectedClip(
    clip: UxpTrackItem,
    mediaType: "video" | "audio",
    trackIndex: number,
    clipIndex: number,
    includeEffects: boolean,
  ): Promise<Record<string, unknown>> {
    const projectItem = clip.getProjectItem ? await clip.getProjectItem() : null;
    const nodeId = projectItem ? await this.readProjectItemNodeId(projectItem) : null;
    const mediaPath = projectItem ? await this.readProjectItemMediaPath(projectItem) : null;
    const start = clip.getStartTime ? await clip.getStartTime() : undefined;
    const end = clip.getEndTime ? await clip.getEndTime() : undefined;
    const disabled = clip.isDisabled ? Boolean(await clip.isDisabled()) : false;
    const name = clip.getName ? await clip.getName() : String(clip.name ?? "");

    const effects: string[] = [];
    if (includeEffects) {
      const comps = await this.getComponentList(clip);
      for (const comp of comps) {
        const displayName = await this.readComponentName(comp);
        if (displayName.length > 0) {
          effects.push(displayName);
        }
      }
    }

    return {
      mediaType,
      trackIndex,
      clipIndex,
      name,
      nodeId,
      mediaPath,
      startSec: readTickTimeSeconds(start),
      endSec: readTickTimeSeconds(end),
      startTicks: readTickTimeTicks(start),
      endTicks: readTickTimeTicks(end),
      disabled,
      effects,
    };
  }

  private async summarizeTrack(
    track: UxpTrack,
    index: number,
    mediaType: "video" | "audio",
    includeEffects: boolean,
  ): Promise<Record<string, unknown>> {
    const items = await this.getTrackClips(track);
    const clips: Array<Record<string, unknown>> = [];
    for (let i = 0; i < items.length; i += 1) {
      clips.push(await this.summarizeTrackClip(items[i]!, i, includeEffects));
    }
    const name = track.getName
      ? await track.getName()
      : (track.name ?? `${mediaType} ${index + 1}`);
    const muted = track.isMuted ? Boolean(await track.isMuted()) : false;
    const locked = track.isLocked ? Boolean(await track.isLocked()) : false;

    return {
      index,
      mediaType,
      name,
      muted,
      locked,
      clips,
    };
  }

  private async summarizeMarker(marker: UxpMarker): Promise<Record<string, unknown>> {
    const start = marker.getStart ? await marker.getStart() : marker.start;
    const duration = marker.getDuration ? await marker.getDuration() : marker.duration;
    const name = marker.getName ? await marker.getName() : (marker.name ?? "");
    const comments = marker.getComments ? await marker.getComments() : (marker.comments ?? "");
    const colorIndex = marker.getColorIndex ? await marker.getColorIndex() : marker.colorIndex;

    const out: Record<string, unknown> = {
      guid: marker.guid || "unknown",
      timeSec: readTickTimeSeconds(start),
      durationSec: readTickTimeSeconds(duration),
      name,
      comments,
    };
    if (
      typeof colorIndex === "number" &&
      Number.isFinite(colorIndex) &&
      colorIndex >= 0 &&
      colorIndex <= 7
    ) {
      out.colorIndex = Math.floor(colorIndex);
    }
    return out;
  }

  private async readSequenceMarkers(seq: UxpSequence): Promise<Array<Record<string, unknown>>> {
    if (!this.api.Markers) {
      return [];
    }
    const container = await this.api.Markers.getMarkers(seq);
    const markers = await container.getMarkers();
    const out: Array<Record<string, unknown>> = [];
    for (const marker of markers) {
      out.push(await this.summarizeMarker(marker));
    }
    return out;
  }

  private async countSequenceClips(seq: UxpSequence): Promise<number> {
    let total = 0;
    for (const track of await this.getSequenceTracks(seq, "video")) {
      total += (await this.getTrackClips(track)).length;
    }
    for (const track of await this.getSequenceTracks(seq, "audio")) {
      total += (await this.getTrackClips(track)).length;
    }
    return total;
  }

  private async findProjectItemByNodeId(
    root: UxpProjectItem,
    nodeId: string,
  ): Promise<UxpProjectItem | null> {
    if ((await this.readProjectItemNodeId(root)) === nodeId) {
      return root;
    }
    const children = root.getItems ? await root.getItems() : [];
    for (const child of children) {
      const found = await this.findProjectItemByNodeId(child, nodeId);
      if (found) {
        return found;
      }
    }
    return null;
  }

  private async findProjectItemByMediaPath(
    root: UxpProjectItem,
    mediaPath: string,
  ): Promise<UxpProjectItem | null> {
    const target = normalizePathForCompare(mediaPath);
    const currentPath = await this.readProjectItemMediaPath(root);
    if (currentPath && normalizePathForCompare(currentPath) === target) {
      return root;
    }
    const children = root.getItems ? await root.getItems() : [];
    for (const child of children) {
      const found = await this.findProjectItemByMediaPath(child, mediaPath);
      if (found) {
        return found;
      }
    }
    return null;
  }

  private async findChildBinByName(
    parent: UxpProjectItem,
    binName: string,
  ): Promise<UxpProjectItem | null> {
    const children = parent.getItems ? await parent.getItems() : [];
    for (const child of children) {
      if (
        mapProjectItemType(child) === "bin" &&
        (await this.readProjectItemName(child)) === binName
      ) {
        return child;
      }
    }
    return null;
  }

  private async resolveOrCreateBin(
    root: UxpProjectItem,
    binPath: string,
    compoundAction: UxpCompoundAction | null,
  ): Promise<UxpProjectItem> {
    const parts = binPath
      .replace(/\\/g, "/")
      .split("/")
      .filter((s) => s.length > 0);
    let current = root;
    for (const segment of parts) {
      const existing = await this.findChildBinByName(current, segment);
      if (existing) {
        current = existing;
        continue;
      }
      if (compoundAction && current.createBinAction) {
        compoundAction.addAction(current.createBinAction(segment, false));
        const created = await this.findChildBinByName(current, segment);
        if (!created) {
          throw new PulseError("ERR_HOST_EXECUTION", `Failed to create bin: ${segment}`);
        }
        current = created;
      } else if (current.createBin) {
        current = await current.createBin(segment);
      } else {
        throw new PulseError("ERR_HOST_EXECUTION", `Cannot create bin '${segment}' on UXP host`);
      }
    }
    return current;
  }

  private async resolveClipTarget(
    seq: UxpSequence,
    target: {
      mediaType: "video" | "audio";
      trackIndex: number;
      clipIndex?: number;
      startTicks?: string;
    },
  ): Promise<{
    track: UxpTrack;
    clip: UxpTrackItem;
    clipIndex: number;
    mediaType: "video" | "audio";
    trackIndex: number;
  }> {
    const track = await this.getTrackAt(seq, target.mediaType, target.trackIndex);
    const clips = await this.getTrackClips(track);

    if (target.startTicks !== undefined) {
      for (let i = 0; i < clips.length; i += 1) {
        const clip = clips[i]!;
        const start = clip.getStartTime ? await clip.getStartTime() : undefined;
        if (readTickTimeTicks(start) === target.startTicks) {
          return {
            track,
            clip,
            clipIndex: i,
            mediaType: target.mediaType,
            trackIndex: target.trackIndex,
          };
        }
      }
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Clip not found at startTicks ${target.startTicks} on ${target.mediaType} track ${target.trackIndex}`,
      );
    }

    if (target.clipIndex !== undefined) {
      const clip = clips[target.clipIndex];
      if (!clip) {
        throw new PulseError("ERR_HOST_EXECUTION", `Clip index out of range: ${target.clipIndex}`);
      }
      return {
        track,
        clip,
        clipIndex: target.clipIndex,
        mediaType: target.mediaType,
        trackIndex: target.trackIndex,
      };
    }

    throw new PulseError("ERR_INVALID_PARAMS", "Either clipIndex or startTicks must be provided");
  }

  private async requireSequenceEditor(seq: UxpSequence) {
    if (!this.api.SequenceEditor) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "SequenceEditor API is not available on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
      );
    }
    return await this.api.SequenceEditor.getEditor(seq);
  }

  // ---------------------------------------------------------------------------
  // 14 Supported Methods
  // ---------------------------------------------------------------------------

  private async handleHealthCheck(): Promise<Record<string, unknown>> {
    const project = await this.api.Project.getActiveProject();
    const activeSeq = project ? await project.getActiveSequence() : null;
    const activeName = activeSeq
      ? activeSeq.getName
        ? await activeSeq.getName()
        : activeSeq.name
      : null;

    return {
      ok: true,
      appVersion: this.configuredHostVersion ?? this.api.appVersion ?? "25.6.0",
      qeEnabled: false,
      hasActiveProject: Boolean(project),
      activeSequenceName: activeName,
      activeSequenceId: activeSeq ? activeSeq.guid : null,
      undoStackIndex: await this.readUndoStackIndex(project),
    };
  }

  private async handleGetProjectState(
    params: PremiereGetProjectStateParams,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const sequences = await project.getSequences();
    const sequenceSummaries: Array<Record<string, unknown>> = [];
    for (const seq of sequences) {
      sequenceSummaries.push(await this.summarizeSequence(seq));
    }

    const activeSeq = await project.getActiveSequence();
    const activeSequence = activeSeq ? await this.summarizeSequence(activeSeq) : null;

    const items: Array<Record<string, unknown>> = [];
    let totalItems = 0;

    const walk = async (node: UxpProjectItem, currentPath: string): Promise<void> => {
      const children = node.getItems ? await node.getItems() : [];
      for (const child of children) {
        const isBin = mapProjectItemType(child) === "bin";
        const childName = await this.readProjectItemName(child);
        const childPath = currentPath.length > 0 ? `${currentPath}/${childName}` : childName;
        if (!isBin || params.includeBins) {
          totalItems += 1;
          if (items.length < params.maxItems) {
            items.push(
              await this.summarizeProjectItem(child, currentPath.length > 0 ? currentPath : "/"),
            );
          }
        }
        if (isBin) {
          await walk(child, childPath);
        }
      }
    };

    const rootItem = await project.getRootItem();
    if (rootItem) {
      await walk(rootItem, "");
    }

    const projectName = project.getName ? await project.getName() : (project.name ?? null);
    const projectPath = project.getPath ? await project.getPath() : (project.path ?? null);

    return {
      projectName: projectName && projectName.length > 0 ? projectName : null,
      projectPath: projectPath && projectPath.length > 0 ? projectPath : null,
      activeSequence,
      sequences: sequenceSummaries,
      items,
      totalItems,
    };
  }

  private async handleGetTimelineState(
    params: PremiereGetTimelineStateParams,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const playhead = seq.getPlayerPosition ? await seq.getPlayerPosition() : undefined;

    const rawVideoTracks = await this.getSequenceTracks(seq, "video");
    const videoTracks: Array<Record<string, unknown>> = [];
    for (let i = 0; i < rawVideoTracks.length; i += 1) {
      videoTracks.push(
        await this.summarizeTrack(rawVideoTracks[i]!, i, "video", params.includeEffects),
      );
    }

    const rawAudioTracks = await this.getSequenceTracks(seq, "audio");
    const audioTracks: Array<Record<string, unknown>> = [];
    for (let i = 0; i < rawAudioTracks.length; i += 1) {
      audioTracks.push(
        await this.summarizeTrack(rawAudioTracks[i]!, i, "audio", params.includeEffects),
      );
    }

    return {
      sequence: await this.summarizeSequence(seq),
      playheadSec: readTickTimeSeconds(playhead),
      playheadTicks: readTickTimeTicks(playhead),
      videoTracks,
      audioTracks,
      markers: params.includeMarkers ? await this.readSequenceMarkers(seq) : [],
      undoStackIndex: await this.readUndoStackIndex(project),
    };
  }

  private async handleGetLiveContext(
    params: PremiereGetLiveContextParams,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    let seq: UxpSequence | null = null;
    if (params.sequenceId) {
      seq = await this.resolveSequence(project, params.sequenceId);
    } else {
      seq = (await project.getActiveSequence()) ?? null;
    }

    const undoStackIndex = await this.readUndoStackIndex(project);
    if (!seq) {
      return {
        hasActiveSequence: false,
        sequence: null,
        playheadSec: 0,
        playheadTicks: "0",
        timecode: "00:00:00:00",
        selectedVideoClips: [],
        selectedAudioClips: [],
        undoStackIndex,
      };
    }

    const playhead = seq.getPlayerPosition ? await seq.getPlayerPosition() : undefined;
    const playheadSec = readTickTimeSeconds(playhead);
    const playheadTicks = readTickTimeTicks(playhead);
    const timebase = seq.getTimebase ? await seq.getTimebase() : DEFAULT_TIMEBASE_TICKS;
    const timecode = secondsToTimecode(playheadSec, timebase);

    const selectedVideoClips: Array<Record<string, unknown>> = [];
    const selectedAudioClips: Array<Record<string, unknown>> = [];

    if (seq.getSelection) {
      const selection = await seq.getSelection();
      for (const item of selection) {
        const summary = await this.summarizeSelectedClip(
          item.clip,
          item.mediaType,
          item.trackIndex,
          item.clipIndex,
          params.includeEffects,
        );
        if (item.mediaType === "audio") {
          selectedAudioClips.push(summary);
        } else {
          selectedVideoClips.push(summary);
        }
      }
    } else {
      const vTracks = await this.getSequenceTracks(seq, "video");
      for (let t = 0; t < vTracks.length; t += 1) {
        const clips = await this.getTrackClips(vTracks[t]!);
        for (let c = 0; c < clips.length; c += 1) {
          const clip = clips[c]!;
          if (clip.isSelected && (await clip.isSelected())) {
            selectedVideoClips.push(
              await this.summarizeSelectedClip(clip, "video", t, c, params.includeEffects),
            );
          }
        }
      }
      const aTracks = await this.getSequenceTracks(seq, "audio");
      for (let t = 0; t < aTracks.length; t += 1) {
        const clips = await this.getTrackClips(aTracks[t]!);
        for (let c = 0; c < clips.length; c += 1) {
          const clip = clips[c]!;
          if (clip.isSelected && (await clip.isSelected())) {
            selectedAudioClips.push(
              await this.summarizeSelectedClip(clip, "audio", t, c, params.includeEffects),
            );
          }
        }
      }
    }

    return {
      hasActiveSequence: true,
      sequence: await this.summarizeSequence(seq),
      playheadSec,
      playheadTicks,
      timecode,
      selectedVideoClips,
      selectedAudioClips,
      undoStackIndex,
    };
  }

  private async handleGetEditContext(
    params: PremiereGetEditContextParams,
  ): Promise<Record<string, unknown>> {
    const liveContext = (await this.handleGetLiveContext({
      sequenceId: params.sequenceId,
      includeEffects: params.includeClipEffects,
    })) as {
      hasActiveSequence: boolean;
      playheadSec: number;
      selectedVideoClips: Array<Record<string, unknown>>;
      selectedAudioClips: Array<Record<string, unknown>>;
    };

    if (!liveContext.hasActiveSequence) {
      return {
        liveContext,
        windowStartSec: null,
        windowEndSec: null,
        nearbyClips: [],
        selectedClipEffects: [],
        truncatedClips: false,
        truncatedEffects: false,
      };
    }

    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const windowStartSec = Math.max(0, liveContext.playheadSec - params.windowSec);
    const windowEndSec = liveContext.playheadSec + params.windowSec;

    const nearbyClips: Array<Record<string, unknown>> = [];
    let truncatedClips = false;

    const scanTracks = async (mediaType: "video" | "audio"): Promise<void> => {
      const tracks = await this.getSequenceTracks(seq, mediaType);
      for (let t = 0; t < tracks.length; t += 1) {
        const clips = await this.getTrackClips(tracks[t]!);
        for (let c = 0; c < clips.length; c += 1) {
          const clip = clips[c]!;
          const startSec = readTickTimeSeconds(
            clip.getStartTime ? await clip.getStartTime() : undefined,
          );
          const endSec = readTickTimeSeconds(clip.getEndTime ? await clip.getEndTime() : undefined);
          if (endSec >= windowStartSec && startSec <= windowEndSec) {
            if (nearbyClips.length >= MAX_EDIT_CONTEXT_NEARBY_CLIPS) {
              truncatedClips = true;
              return;
            }
            nearbyClips.push(
              await this.summarizeSelectedClip(clip, mediaType, t, c, params.includeClipEffects),
            );
          }
        }
      }
    };

    await scanTracks("video");
    if (!truncatedClips) {
      await scanTracks("audio");
    }

    const allSelected = [...liveContext.selectedVideoClips, ...liveContext.selectedAudioClips];
    const selectedClipEffects: Array<Record<string, unknown>> = [];
    let truncatedEffects = false;

    if (params.includeClipEffects && params.maxSelectedInspect > 0) {
      if (allSelected.length > params.maxSelectedInspect) {
        truncatedEffects = true;
      }
      const inspectCount = Math.min(allSelected.length, params.maxSelectedInspect);
      for (let i = 0; i < inspectCount; i += 1) {
        const sel = allSelected[i]!;
        const inspected = await this.handleInspectClipEffects({
          sequenceId: seq.guid,
          target: {
            mediaType: sel.mediaType === "audio" ? "audio" : "video",
            trackIndex: Number(sel.trackIndex),
            clipIndex: Number(sel.clipIndex),
          },
          includePropertyValues: true,
        });
        selectedClipEffects.push(inspected);
      }
    }

    return {
      liveContext,
      windowStartSec,
      windowEndSec,
      nearbyClips,
      selectedClipEffects,
      truncatedClips,
      truncatedEffects,
    };
  }

  private async handleCheckpointSequence(
    params: PremiereCheckpointSequenceParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();

    if (params.action === "undo") {
      if (!project.getUndoStackIndex || !project.undo) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "Guarded host undo stack inspection is not exposed by this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep) or undo manually in Premiere Pro.",
        );
      }
      const currentIdx = await this.readUndoStackIndex(project);
      if (currentIdx === null) {
        throw new PulseError("ERR_HOST_EXECUTION", "Unable to read Premiere Pro undo stack index");
      }
      if (currentIdx !== params.expectedUndoStackIndex) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Undo stack index mismatch: expected ${params.expectedUndoStackIndex}, actual ${currentIdx}`,
        );
      }
      await project.undo(params.steps);
      const afterIdx =
        (await this.readUndoStackIndex(project)) ?? Math.max(0, currentIdx - params.steps);
      return {
        action: "undo",
        undoneSteps: params.steps,
        previousUndoStackIndex: currentIdx,
        currentUndoStackIndex: afterIdx,
      };
    }

    // action === "create"
    const origSeq = await this.resolveSequence(project, params.sequenceId);
    if (!origSeq.createCloneAction) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "Sequence.createCloneAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
      );
    }

    const origId = origSeq.guid;
    const origName = origSeq.getName ? await origSeq.getName() : origSeq.name;
    const expectedVideoTracks = (await this.getSequenceTracks(origSeq, "video")).length;
    const expectedAudioTracks = (await this.getSequenceTracks(origSeq, "audio")).length;
    const expectedClips = await this.countSequenceClips(origSeq);

    const backupBinName = params.backupBinName ?? "_Pulse_Backups";
    const maxBackups = params.maxBackups ?? 10;
    const label = params.label ?? "snapshot";
    const checkpointName = `${CHECKPOINT_PREFIX} ${origName} - ${label} - ${formatUtcStamp()}`;

    const beforeIds = new Set((await project.getSequences()).map((s) => s.guid));

    const created = await this.runInTransaction(
      project,
      `checkpoint_sequence (${label})`,
      activeTx,
      async (compoundAction) => {
        compoundAction.addAction(origSeq.createCloneAction!());

        const afterSeqs = await project.getSequences();
        const cloned = afterSeqs.find((s) => !beforeIds.has(s.guid));
        if (!cloned) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            "Failed to locate cloned sequence after Sequence.createCloneAction()",
          );
        }

        if (cloned.createRenameAction) {
          compoundAction.addAction(cloned.createRenameAction(checkpointName));
        }

        const actualVideoTracks = (await this.getSequenceTracks(cloned, "video")).length;
        const actualAudioTracks = (await this.getSequenceTracks(cloned, "audio")).length;
        const actualClips = await this.countSequenceClips(cloned);

        if (
          actualVideoTracks !== expectedVideoTracks ||
          actualAudioTracks !== expectedAudioTracks ||
          actualClips !== expectedClips
        ) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            "Checkpoint verification failed: cloned sequence track/clip counts do not match source",
          );
        }

        let prunedCount = 0;
        const rootItem = await project.getRootItem();
        if (rootItem) {
          const backupBin = await this.resolveOrCreateBin(rootItem, backupBinName, compoundAction);
          const clonedItem = cloned.getProjectItem ? await cloned.getProjectItem() : null;
          if (clonedItem && rootItem.createMoveItemAction) {
            compoundAction.addAction(rootItem.createMoveItemAction(clonedItem, backupBin));
          }

          // Prune oldest checkpoint entries beyond maxBackups
          const binChildren = backupBin.getItems ? await backupBin.getItems() : [];
          const clonedNodeId = clonedItem ? await this.readProjectItemNodeId(clonedItem) : "";
          const cpEntries: Array<{
            item: UxpProjectItem;
            name: string;
            stamp: string;
            order: number;
            isCurrent: boolean;
          }> = [];

          for (let i = 0; i < binChildren.length; i += 1) {
            const child = binChildren[i]!;
            if (mapProjectItemType(child) === "bin") {
              continue;
            }
            const childName = await this.readProjectItemName(child);
            if (!childName.startsWith(CHECKPOINT_PREFIX)) {
              continue;
            }
            const childNodeId = await this.readProjectItemNodeId(child);
            const match = UTC_STAMP_RE.exec(childName);
            cpEntries.push({
              item: child,
              name: childName,
              stamp: match?.[0] ?? "",
              order: i,
              isCurrent: clonedNodeId.length > 0 && childNodeId === clonedNodeId,
            });
          }

          if (cpEntries.length > maxBackups) {
            cpEntries.sort((a, b) => {
              if (a.isCurrent !== b.isCurrent) {
                return a.isCurrent ? 1 : -1;
              }
              if (a.stamp.length > 0 && b.stamp.length > 0 && a.stamp !== b.stamp) {
                return a.stamp < b.stamp ? -1 : 1;
              }
              return a.order - b.order;
            });

            const toPrune = cpEntries.slice(0, cpEntries.length - maxBackups);
            const allSeqs = await project.getSequences();
            for (const entry of toPrune) {
              if (entry.isCurrent) {
                continue;
              }
              const matchingSeq = allSeqs.find(
                (s) => s.guid !== origId && s.guid !== cloned.guid && s.name === entry.name,
              );
              if (matchingSeq && project.deleteSequence) {
                await project.deleteSequence(matchingSeq);
              }
              if (backupBin.createRemoveItemAction) {
                compoundAction.addAction(backupBin.createRemoveItemAction(entry.item));
                prunedCount += 1;
              } else if (matchingSeq) {
                prunedCount += 1;
              }
            }
          }
        }

        if (project.setActiveSequence) {
          await project.setActiveSequence(origSeq);
        }

        return {
          checkpointSequenceId: cloned.guid,
          actualVideoTracks,
          actualAudioTracks,
          actualClips,
          prunedCount,
        };
      },
    );

    return {
      action: "create",
      sourceSequenceId: origId,
      checkpointSequenceId: created.checkpointSequenceId,
      checkpointName,
      videoTrackCount: created.actualVideoTracks,
      audioTrackCount: created.actualAudioTracks,
      clipCount: created.actualClips,
      undoStackIndex: await this.readUndoStackIndex(project),
      backupBinPath: `/${backupBinName}`,
      prunedCount: created.prunedCount,
    };
  }

  private async handleImportMedia(
    params: PremiereImportMediaParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const rootItem = await project.getRootItem();
    const warnings: string[] = [];

    const runImport = async (
      compoundAction: UxpCompoundAction | null,
    ): Promise<UxpProjectItem[]> => {
      const targetBin = params.targetBinPath
        ? await this.resolveOrCreateBin(rootItem, params.targetBinPath, compoundAction)
        : rootItem;

      const reused: UxpProjectItem[] = [];
      const toImport: string[] = [];

      for (const filePath of params.files) {
        const existing = await this.findProjectItemByMediaPath(rootItem, filePath);
        if (existing) {
          reused.push(existing);
          warnings.push(`Reused already-imported media: ${filePath}`);
        } else {
          toImport.push(filePath);
        }
      }

      if (toImport.length > 0) {
        const ok = await project.importFiles(toImport, true, targetBin, false);
        if (!ok) {
          throw new PulseError("ERR_HOST_EXECUTION", "project.importFiles() returned false");
        }
      }

      const resolved: UxpProjectItem[] = [...reused];
      for (const filePath of toImport) {
        const found = await this.findProjectItemByMediaPath(rootItem, filePath);
        if (found) {
          resolved.push(found);
        } else {
          warnings.push(`Imported file could not be read back immediately: ${filePath}`);
        }
      }
      return resolved;
    };

    let importedItems: UxpProjectItem[];
    if (activeTx !== null) {
      importedItems = await runImport(activeTx);
    } else if (params.targetBinPath) {
      importedItems = await this.runInTransaction(project, "import_media", null, runImport);
    } else {
      importedItems = await project.lockedAccess(() => runImport(null));
    }

    const summaries: Array<Record<string, unknown>> = [];
    for (const item of importedItems) {
      summaries.push(await this.summarizeProjectItem(item, params.targetBinPath ?? "/"));
    }

    return {
      imported: summaries,
      targetBinPath: params.targetBinPath ?? null,
      warnings,
    };
  }

  private async handleCreateSequence(
    params: PremiereCreateSequenceParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();

    const createdSeq = await this.runInTransaction(
      project,
      `create_sequence (${params.mode})`,
      activeTx,
      async (compoundAction) => {
        if (params.mode === "preset") {
          if (!project.createSequenceFromPreset) {
            throw new PulseError(
              "ERR_UNSUPPORTED",
              "Project.createSequenceFromPreset() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
            );
          }
          const created = await project.createSequenceFromPreset(params.name, params.presetPath!);
          if (!created) {
            throw new PulseError("ERR_HOST_EXECUTION", "createSequenceFromPreset returned null");
          }
          return created;
        }

        if (params.mode === "from_clips") {
          if (!project.createSequenceFromMedia) {
            throw new PulseError(
              "ERR_UNSUPPORTED",
              "Project.createSequenceFromMedia() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
            );
          }
          const root = await project.getRootItem();
          const items: UxpProjectItem[] = [];
          for (const nodeId of params.clipNodeIds ?? []) {
            const item = await this.findProjectItemByNodeId(root, nodeId);
            if (!item) {
              throw new PulseError("ERR_HOST_EXECUTION", `ProjectItem not found: ${nodeId}`);
            }
            items.push(item);
          }
          const created = await project.createSequenceFromMedia(params.name, items, root);
          if (!created) {
            throw new PulseError("ERR_HOST_EXECUTION", "createSequenceFromMedia returned null");
          }
          return created;
        }

        // mode === "clone"
        const source = await this.resolveSequence(project, params.sourceSequenceId);
        if (!source.createCloneAction) {
          throw new PulseError(
            "ERR_UNSUPPORTED",
            "Sequence.createCloneAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
          );
        }
        const beforeIds = new Set((await project.getSequences()).map((s) => s.guid));
        compoundAction.addAction(source.createCloneAction());
        const cloned = (await project.getSequences()).find((s) => !beforeIds.has(s.guid));
        if (!cloned) {
          throw new PulseError("ERR_HOST_EXECUTION", "Failed to locate cloned sequence");
        }
        if (cloned.createRenameAction) {
          compoundAction.addAction(cloned.createRenameAction(params.name));
        }

        if (params.clearContents === true) {
          const editor = await this.requireSequenceEditor(cloned);
          if (editor.createRemoveItemsAction) {
            const allClips: UxpTrackItem[] = [];
            for (const track of await this.getSequenceTracks(cloned, "video")) {
              allClips.push(...(await this.getTrackClips(track)));
            }
            for (const track of await this.getSequenceTracks(cloned, "audio")) {
              allClips.push(...(await this.getTrackClips(track)));
            }
            if (allClips.length > 0) {
              compoundAction.addAction(editor.createRemoveItemsAction(allClips, false, false));
            }
          }
        }

        if (project.setActiveSequence) {
          await project.setActiveSequence(cloned);
        }
        return cloned;
      },
    );

    return {
      sequence: await this.summarizeSequence(createdSeq),
      mode: params.mode,
    };
  }

  private async handleManageTracks(
    params: PremiereManageTracksParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const prevTracks = await this.getSequenceTracks(seq, params.mediaType);
    const prevCount = prevTracks.length;

    if (params.action === "add") {
      const count = params.count ?? 1;
      const editor = await this.requireSequenceEditor(seq);
      if (!editor.createAddTracksAction) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "SequenceEditor.createAddTracksAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }

      await this.runInTransaction(
        project,
        "manage_tracks (add)",
        activeTx,
        async (compoundAction) => {
          compoundAction.addAction(
            editor.createAddTracksAction!(params.mediaType, count, params.trackIndex),
          );
        },
      );

      const currentCount = (await this.getSequenceTracks(seq, params.mediaType)).length;
      if (currentCount <= prevCount) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Track count did not increase after add (${prevCount} -> ${currentCount})`,
        );
      }

      return {
        sequenceId: seq.guid,
        action: "add",
        mediaType: params.mediaType,
        previousTrackCount: prevCount,
        currentTrackCount: currentCount,
        usedQeFallback: false,
      };
    }

    if (params.action === "delete") {
      const trackIndex = params.trackIndex!;
      const targetTrack = await this.getTrackAt(seq, params.mediaType, trackIndex);
      const clips = await this.getTrackClips(targetTrack);
      if (clips.length > 0) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Refusing to delete non-empty ${params.mediaType} track ${trackIndex} (${clips.length} clips present)`,
        );
      }
      const editor = await this.requireSequenceEditor(seq);
      if (!editor.createRemoveTracksAction) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "SequenceEditor.createRemoveTracksAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }

      await this.runInTransaction(
        project,
        "manage_tracks (delete)",
        activeTx,
        async (compoundAction) => {
          compoundAction.addAction(editor.createRemoveTracksAction!(params.mediaType, trackIndex));
        },
      );

      const currentCount = (await this.getSequenceTracks(seq, params.mediaType)).length;
      if (currentCount >= prevCount) {
        throw new PulseError("ERR_HOST_EXECUTION", "Track count did not decrease after delete");
      }

      return {
        sequenceId: seq.guid,
        action: "delete",
        mediaType: params.mediaType,
        previousTrackCount: prevCount,
        currentTrackCount: currentCount,
        trackIndex,
        usedQeFallback: false,
      };
    }

    // action === "set_state"
    const trackIndex = params.trackIndex!;
    const targetTrack = await this.getTrackAt(seq, params.mediaType, trackIndex);

    await this.runInTransaction(
      project,
      "manage_tracks (set_state)",
      activeTx,
      async (compoundAction) => {
        if (params.muted !== undefined) {
          if (!targetTrack.createSetMutedAction) {
            throw new PulseError(
              "ERR_UNSUPPORTED",
              "Track.createSetMutedAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
            );
          }
          compoundAction.addAction(targetTrack.createSetMutedAction(params.muted));
        }
        if (params.locked !== undefined) {
          if (!targetTrack.createSetLockedAction) {
            throw new PulseError(
              "ERR_UNSUPPORTED",
              "Track.createSetLockedAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
            );
          }
          compoundAction.addAction(targetTrack.createSetLockedAction(params.locked));
        }
      },
    );

    const updatedTrack = await this.getTrackAt(seq, params.mediaType, trackIndex);
    return {
      sequenceId: seq.guid,
      action: "set_state",
      mediaType: params.mediaType,
      previousTrackCount: prevCount,
      currentTrackCount: (await this.getSequenceTracks(seq, params.mediaType)).length,
      trackIndex,
      muted: updatedTrack.isMuted ? Boolean(await updatedTrack.isMuted()) : params.muted,
      locked: updatedTrack.isLocked ? Boolean(await updatedTrack.isLocked()) : params.locked,
    };
  }

  private async handlePlaceClips(
    params: PremierePlaceClipsParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const rootItem = await project.getRootItem();
    const editor = await this.requireSequenceEditor(seq);
    const rawTimebase = seq.getTimebase ? await seq.getTimebase() : DEFAULT_TIMEBASE_TICKS;
    const frameTicks = parseTimebaseTicks(rawTimebase);

    const placeFn =
      params.mode === "insert"
        ? editor.createInsertProjectItemAction
        : editor.createOverwriteItemAction;
    if (!placeFn) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        `SequenceEditor ${params.mode} clip action is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).`,
      );
    }

    const placed: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];

    await this.runInTransaction(project, "place_clips", activeTx, async (compoundAction) => {
      for (let i = 0; i < params.items.length; i += 1) {
        const entry = params.items[i]!;
        const projectItem = await this.findProjectItemByNodeId(rootItem, entry.projectItemNodeId);
        if (!projectItem) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            `ProjectItem not found: ${entry.projectItemNodeId}`,
          );
        }

        // Validate target track exists
        const track = await this.getTrackAt(seq, entry.mediaType, entry.trackIndex);

        if (entry.sourceInSec !== undefined) {
          const inTick = this.api.TickTime.createWithSeconds(entry.sourceInSec);
          if (projectItem.createSetInPointAction) {
            compoundAction.addAction(projectItem.createSetInPointAction(inTick, 4));
          } else if (projectItem.setInPoint) {
            await projectItem.setInPoint(inTick);
          }
        }
        if (entry.sourceOutSec !== undefined) {
          const outTick = this.api.TickTime.createWithSeconds(entry.sourceOutSec);
          if (projectItem.createSetOutPointAction) {
            compoundAction.addAction(projectItem.createSetOutPointAction(outTick, 4));
          } else if (projectItem.setOutPoint) {
            await projectItem.setOutPoint(outTick);
          }
        }

        const timeObj = this.api.TickTime.createWithSeconds(entry.timeSec);
        const expectedTicks = secondsToTicksString(entry.timeSec, frameTicks);

        const audioTracks = await this.getSequenceTracks(seq, "audio");
        const beforeAudioCounts =
          entry.mediaType === "video" && !entry.linkAudio
            ? await Promise.all(audioTracks.map(async (t) => (await this.getTrackClips(t)).length))
            : null;

        const videoTrackIdx = entry.mediaType === "video" ? entry.trackIndex : -1;
        const audioTrackIdx =
          entry.mediaType === "audio"
            ? entry.trackIndex
            : entry.linkAudio && audioTracks.length > 0
              ? Math.min(entry.trackIndex, audioTracks.length - 1)
              : -1;

        compoundAction.addAction(
          placeFn.call(editor, projectItem, timeObj, videoTrackIdx, audioTrackIdx),
        );

        let linkedAudioRemoved = false;
        if (beforeAudioCounts !== null && editor.createRemoveItemsAction) {
          for (let a = 0; a < audioTracks.length; a += 1) {
            const afterClips = await this.getTrackClips(audioTracks[a]!);
            if (afterClips.length > (beforeAudioCounts[a] ?? 0)) {
              for (let c = afterClips.length - 1; c >= 0; c -= 1) {
                const candidate = afterClips[c]!;
                const candStart = candidate.getStartTime
                  ? await candidate.getStartTime()
                  : undefined;
                if (readTickTimeTicks(candStart) === expectedTicks) {
                  compoundAction.addAction(
                    editor.createRemoveItemsAction([candidate], false, false),
                  );
                  linkedAudioRemoved = true;
                  break;
                }
              }
            }
          }
        }

        const trackClips = await this.getTrackClips(track);
        let matchedClip: UxpTrackItem | null = null;
        for (let c = trackClips.length - 1; c >= 0; c -= 1) {
          const cand = trackClips[c]!;
          const candStart = cand.getStartTime ? await cand.getStartTime() : undefined;
          if (readTickTimeTicks(candStart) === expectedTicks) {
            matchedClip = cand;
            break;
          }
        }
        if (!matchedClip && trackClips.length > 0) {
          matchedClip = trackClips[trackClips.length - 1] ?? null;
          warnings.push(`Clip ${i} matched by last track item fallback`);
        }
        if (!matchedClip) {
          throw new PulseError("ERR_HOST_EXECUTION", "Placed clip could not be verified on track");
        }

        const startTime = matchedClip.getStartTime ? await matchedClip.getStartTime() : timeObj;
        const endTime = matchedClip.getEndTime ? await matchedClip.getEndTime() : timeObj;
        const placedEntry: Record<string, unknown> = {
          index: i,
          projectItemNodeId: entry.projectItemNodeId,
          mediaType: entry.mediaType,
          trackIndex: entry.trackIndex,
          startSec: readTickTimeSeconds(startTime),
          endSec: readTickTimeSeconds(endTime),
          startTicks: readTickTimeTicks(startTime),
          endTicks: readTickTimeTicks(endTime),
        };
        if (entry.mediaType === "video" && !entry.linkAudio) {
          placedEntry.linkedAudioRemoved = linkedAudioRemoved;
        }
        placed.push(placedEntry);
      }
    });

    return {
      sequenceId: seq.guid,
      mode: params.mode,
      placed,
      warnings,
    };
  }

  private async handleEditClips(
    params: PremiereEditClipsParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const resolved = await this.resolveClipTarget(seq, params.target);
    const { clip, track } = resolved;
    const warnings: string[] = [];

    if (params.action === "trim" || params.action === "move") {
      const origStart = readTickTimeSeconds(
        clip.getStartTime ? await clip.getStartTime() : undefined,
      );
      const origEnd = readTickTimeSeconds(clip.getEndTime ? await clip.getEndTime() : undefined);
      const origDuration = origEnd > origStart ? origEnd - origStart : 0;

      const wantedStart = params.startSec ?? origStart;
      const wantedEnd =
        params.endSec !== undefined
          ? params.endSec
          : params.action === "move"
            ? wantedStart + origDuration
            : origEnd;

      if (wantedEnd <= wantedStart) {
        throw new PulseError("ERR_INVALID_PARAMS", "Clip endSec must be greater than startSec");
      }

      await this.runInTransaction(
        project,
        `edit_clips (${params.action})`,
        activeTx,
        async (compoundAction) => {
          if (wantedStart !== origStart || wantedEnd !== origEnd) {
            if (!clip.createSetStartAction || !clip.createSetEndAction) {
              throw new PulseError(
                "ERR_UNSUPPORTED",
                "TrackItem start/end mutation actions are unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
              );
            }
            const startTime = this.api.TickTime.createWithSeconds(wantedStart);
            const endTime = this.api.TickTime.createWithSeconds(wantedEnd);
            if (wantedStart > origStart) {
              compoundAction.addAction(clip.createSetEndAction(endTime));
              compoundAction.addAction(clip.createSetStartAction(startTime));
            } else {
              compoundAction.addAction(clip.createSetStartAction(startTime));
              compoundAction.addAction(clip.createSetEndAction(endTime));
            }
          }

          if (params.inPointSec !== undefined) {
            if (!clip.createSetInPointAction) {
              throw new PulseError(
                "ERR_UNSUPPORTED",
                "TrackItem.createSetInPointAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
              );
            }
            compoundAction.addAction(
              clip.createSetInPointAction(this.api.TickTime.createWithSeconds(params.inPointSec)),
            );
          }
          if (params.outPointSec !== undefined) {
            if (!clip.createSetOutPointAction) {
              throw new PulseError(
                "ERR_UNSUPPORTED",
                "TrackItem.createSetOutPointAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
              );
            }
            compoundAction.addAction(
              clip.createSetOutPointAction(this.api.TickTime.createWithSeconds(params.outPointSec)),
            );
          }
        },
      );

      const actualStart = readTickTimeSeconds(
        clip.getStartTime ? await clip.getStartTime() : undefined,
      );
      const actualEnd = readTickTimeSeconds(clip.getEndTime ? await clip.getEndTime() : undefined);
      const frameTol = 1 / 12 + 0.001;
      const verified =
        Math.abs(actualStart - wantedStart) <= frameTol &&
        Math.abs(actualEnd - wantedEnd) <= frameTol;

      return {
        sequenceId: seq.guid,
        action: params.action,
        verified,
        clip: await this.summarizeTrackClip(clip, resolved.clipIndex, true),
        warnings,
      };
    }

    if (params.action === "set_enabled") {
      if (!clip.createSetDisabledAction) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "TrackItem.createSetDisabledAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }
      const enabled = Boolean(params.enabled);
      await this.runInTransaction(
        project,
        "edit_clips (set_enabled)",
        activeTx,
        async (compoundAction) => {
          compoundAction.addAction(clip.createSetDisabledAction!(!enabled));
        },
      );
      const isDisabled = clip.isDisabled ? Boolean(await clip.isDisabled()) : !enabled;
      return {
        sequenceId: seq.guid,
        action: "set_enabled",
        verified: isDisabled === !enabled,
        clip: await this.summarizeTrackClip(clip, resolved.clipIndex, true),
        warnings,
      };
    }

    // action === "remove"
    const editor = await this.requireSequenceEditor(seq);
    if (!editor.createRemoveItemsAction) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "SequenceEditor.createRemoveItemsAction() is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
      );
    }
    const beforeCount = (await this.getTrackClips(track)).length;
    await this.runInTransaction(
      project,
      "edit_clips (remove)",
      activeTx,
      async (compoundAction) => {
        compoundAction.addAction(
          editor.createRemoveItemsAction!(
            [clip],
            Boolean(params.ripple),
            Boolean(params.alignToVideo),
          ),
        );
      },
    );
    const afterCount = (await this.getTrackClips(track)).length;

    return {
      sequenceId: seq.guid,
      action: "remove",
      verified: afterCount < beforeCount,
      clip: null,
      warnings,
    };
  }

  private async handleManageMarkers(
    params: PremiereManageMarkersParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);

    if (!this.api.Markers) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "Markers API is unavailable on this Premiere Pro UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
      );
    }

    const container = await this.api.Markers.getMarkers(seq);

    if (params.action === "list") {
      return {
        sequenceId: seq.guid,
        action: "list",
        markers: await this.readSequenceMarkers(seq),
        marker: null,
      };
    }

    if (params.action === "add") {
      const beforeGuids = new Set((await container.getMarkers()).map((m) => m.guid));
      const startTick = this.api.TickTime.createWithSeconds(params.timeSec!);
      const durationTick =
        params.durationSec !== undefined
          ? this.api.TickTime.createWithSeconds(params.durationSec)
          : undefined;

      await this.runInTransaction(
        project,
        "manage_markers (add)",
        activeTx,
        async (compoundAction) => {
          compoundAction.addAction(
            container.createAddMarkerAction(
              params.name ?? "",
              "Comment",
              startTick,
              durationTick,
              params.comments ?? "",
              params.colorIndex,
            ),
          );
        },
      );

      const allAfter = await container.getMarkers();
      const added = allAfter.find((m) => !beforeGuids.has(m.guid)) ?? allAfter[allAfter.length - 1];
      return {
        sequenceId: seq.guid,
        action: "add",
        markers: await this.readSequenceMarkers(seq),
        marker: added ? await this.summarizeMarker(added) : null,
      };
    }

    const allMarkers = await container.getMarkers();
    const target = allMarkers.find((m) => m.guid === params.guid);
    if (!target) {
      throw new PulseError("ERR_HOST_EXECUTION", `Marker not found: ${params.guid}`);
    }

    if (params.action === "update") {
      await this.runInTransaction(
        project,
        "manage_markers (update)",
        activeTx,
        async (compoundAction) => {
          if (container.createUpdateMarkerAction) {
            compoundAction.addAction(
              container.createUpdateMarkerAction(target, {
                name: params.name,
                comments: params.comments,
                duration:
                  params.durationSec !== undefined
                    ? this.api.TickTime.createWithSeconds(params.durationSec)
                    : undefined,
                colorIndex: params.colorIndex,
              }),
            );
            return;
          }
          if (params.name !== undefined && target.createSetNameAction) {
            compoundAction.addAction(target.createSetNameAction(params.name));
          }
          if (params.comments !== undefined && target.createSetCommentsAction) {
            compoundAction.addAction(target.createSetCommentsAction(params.comments));
          }
          if (params.durationSec !== undefined && target.createSetDurationAction) {
            compoundAction.addAction(
              target.createSetDurationAction(
                this.api.TickTime.createWithSeconds(params.durationSec),
              ),
            );
          }
          if (params.colorIndex !== undefined && target.createSetColorByIndexAction) {
            compoundAction.addAction(target.createSetColorByIndexAction(params.colorIndex));
          }
        },
      );

      const refreshed = (await container.getMarkers()).find((m) => m.guid === params.guid);
      return {
        sequenceId: seq.guid,
        action: "update",
        markers: await this.readSequenceMarkers(seq),
        marker: refreshed ? await this.summarizeMarker(refreshed) : null,
      };
    }

    // action === "delete"
    await this.runInTransaction(
      project,
      "manage_markers (delete)",
      activeTx,
      async (compoundAction) => {
        compoundAction.addAction(container.createRemoveMarkerAction(target));
      },
    );

    return {
      sequenceId: seq.guid,
      action: "delete",
      markers: await this.readSequenceMarkers(seq),
      marker: null,
    };
  }

  private async handleInspectClipEffects(
    params: PremiereInspectClipEffectsParams,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const resolved = await this.resolveClipTarget(seq, params.target);
    const comps = await this.getComponentList(resolved.clip);
    const warnings: string[] = [];

    const components: Array<Record<string, unknown>> = [];
    for (let i = 0; i < comps.length; i += 1) {
      const comp = comps[i]!;
      const displayName = await this.readComponentName(comp);
      const matchName = await this.readComponentMatchName(comp);
      const paramList = await this.getComponentParams(comp);

      const properties: Array<Record<string, unknown>> = [];
      for (const p of paramList) {
        const pName = await this.readParamName(p);
        const pMatchName = p.getMatchName ? await p.getMatchName() : p.matchName;
        const isTimeVarying = p.isTimeVarying ? Boolean(await p.isTimeVarying()) : false;
        const isColor = p.isColor ? Boolean(await p.isColor()) : undefined;
        let value: unknown = null;
        if (params.includePropertyValues) {
          if (p.getValue) {
            value = await p.getValue();
          } else if (p.getStartValue) {
            value = await p.getStartValue();
          }
        }
        const propEntry: Record<string, unknown> = {
          displayName: pName,
          value,
          isTimeVarying,
        };
        if (typeof pMatchName === "string" && pMatchName.length > 0) {
          propEntry.matchName = pMatchName;
        }
        if (isColor !== undefined) {
          propEntry.isColor = isColor;
        }
        properties.push(propEntry);
      }

      const compEntry: Record<string, unknown> = {
        index: i,
        displayName,
        properties,
      };
      if (matchName) {
        compEntry.matchName = matchName;
      }
      components.push(compEntry);
    }

    const clipName = resolved.clip.getName
      ? await resolved.clip.getName()
      : String(resolved.clip.name ?? "");

    return {
      sequenceId: seq.guid,
      clipName,
      mediaType: resolved.mediaType,
      trackIndex: resolved.trackIndex,
      clipIndex: resolved.clipIndex,
      components,
      warnings,
    };
  }

  private async handleBatchExecute(
    params: PremiereBatchExecuteParams,
    ctx: ExecutionContext,
  ): Promise<Record<string, unknown>> {
    // Upfront validation BEFORE any checkpoint or host transaction
    validateBatchStepsUpfront(params.steps);

    const project = await this.requireProject();
    const warnings: string[] = [];
    let checkpointSequenceId: string | null = null;

    if (params.autoCheckpoint) {
      const cp = (await this.handleCheckpointSequence(
        {
          action: "create",
          sequenceId: params.sequenceId,
          label: params.checkpointLabel ?? "batch",
        },
        null,
      )) as { checkpointSequenceId?: string };
      checkpointSequenceId = cp.checkpointSequenceId ?? null;
    }

    const receipts: Array<Record<string, unknown>> = [];
    const completedSteps: CompletedBatchStep[] = [];
    let succeededCount = 0;
    let failedStepIndex: number | null = null;
    let rolledBack = false;

    const undoLabel = `${this.defaultUndoPrefix}: batch_execute (${params.steps.length} steps)`;

    try {
      await project.lockedAccess(async () => {
        await project.executeTransaction(async (compoundAction) => {
          for (let i = 0; i < params.steps.length; i += 1) {
            const step = params.steps[i]!;
            const contract = Object.prototype.hasOwnProperty.call(METHOD_CONTRACTS, step.method)
              ? METHOD_CONTRACTS[step.method]
              : undefined;

            try {
              if (!contract) {
                throw new PulseError(
                  "ERR_INVALID_PARAMS",
                  `Unsupported batch step method at index ${i}: ${step.method}`,
                );
              }

              const substituted = resolveBatchStepParams(step.params, completedSteps) as Record<
                string,
                unknown
              >;
              assertNoNulBytes(substituted);

              const effectiveParams: Record<string, unknown> = { ...substituted };
              if (
                params.sequenceId &&
                contract.acceptsSequenceId &&
                (effectiveParams.sequenceId === undefined || effectiveParams.sequenceId === "")
              ) {
                effectiveParams.sequenceId = params.sequenceId;
              }

              const requiredTier = this.resolveMethodTier(step.method, effectiveParams);
              if (TIER_RANK[ctx.tier] < TIER_RANK[requiredTier]) {
                throw new PulseError(
                  "ERR_PERMISSION_DENIED",
                  `Batch step ${i} ("${step.method}") requires "${requiredTier}" tier (got "${ctx.tier}")`,
                );
              }

              const parsedStepParams = contract.paramsSchema.safeParse(effectiveParams);
              if (!parsedStepParams.success) {
                throw new PulseError(
                  "ERR_INVALID_PARAMS",
                  `Invalid parameters for batch step ${i} (${step.method})`,
                  { issues: parsedStepParams.error.issues },
                );
              }

              const rawStepResult = await this.dispatchMethod(
                step.method,
                parsedStepParams.data,
                ctx,
                compoundAction,
              );
              const validatedStepResult = contract.resultSchema.safeParse(rawStepResult);
              if (!validatedStepResult.success) {
                throw new PulseError(
                  "ERR_HOST_EXECUTION",
                  `Invalid result returned by batch step ${i} (${step.method})`,
                  { issues: validatedStepResult.error.issues },
                );
              }

              succeededCount += 1;
              completedSteps.push({ id: step.id, result: validatedStepResult.data });
              const okReceipt: Record<string, unknown> = {
                index: i,
                method: step.method,
                ok: true,
                result: validatedStepResult.data,
              };
              if (step.id) {
                okReceipt.id = step.id;
              }
              receipts.push(okReceipt);
            } catch (err) {
              completedSteps.push({ id: step.id, result: undefined, failed: true });
              const errorCode = err instanceof PulseError ? err.code : "ERR_HOST_EXECUTION";
              const errorMessage = err instanceof Error ? err.message : String(err);

              if (failedStepIndex === null) {
                failedStepIndex = i;
              }

              const failReceipt: Record<string, unknown> = {
                index: i,
                method: step.method,
                ok: false,
                errorCode,
                errorMessage: errorMessage.length > 0 ? errorMessage : errorCode,
              };
              if (step.id) {
                failReceipt.id = step.id;
              }
              receipts.push(failReceipt);

              if (params.stopOnError) {
                const remaining = params.steps.length - i - 1;
                warnings.push(
                  `Batch halted at step ${i} (${step.method}); transaction rolled back (zero partial mutations committed); ${remaining} remaining step(s) skipped`,
                );
                rolledBack = true;
                throw new BatchTransactionAbortError();
              }
            }
          }
        }, undoLabel);
      });
    } catch (err) {
      if (!(err instanceof BatchTransactionAbortError)) {
        throw err;
      }
    }

    let resolvedSequenceId = params.sequenceId;
    if (!resolvedSequenceId) {
      const activeSeq = await project.getActiveSequence();
      if (activeSeq?.guid) {
        resolvedSequenceId = activeSeq.guid;
      }
    }

    const out: Record<string, unknown> = {
      ok: failedStepIndex === null,
      checkpointSequenceId,
      totalSteps: params.steps.length,
      completedSteps: rolledBack ? 0 : succeededCount,
      failedStepIndex,
      receipts,
      warnings,
    };
    if (resolvedSequenceId) {
      out.sequenceId = resolvedSequenceId;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 6 Partial Methods
  // ---------------------------------------------------------------------------

  private async handleListInstalledAssets(
    params: PremiereListInstalledAssetsParams,
  ): Promise<Record<string, unknown>> {
    if (!this.api.VideoFilterFactory && !this.api.TransitionFactory) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "VideoFilterFactory and TransitionFactory are unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep) to enumerate installed effects and transitions.",
      );
    }

    const assets: PremiereInstalledAsset[] = [];
    const warnings: string[] = [];
    const kindFilter = params.kinds ? new Set(params.kinds) : null;

    if (this.api.VideoFilterFactory && (!kindFilter || kindFilter.has("video_effect"))) {
      const displayNames = this.api.VideoFilterFactory.getDisplayNames
        ? await this.api.VideoFilterFactory.getDisplayNames()
        : [];
      const matchNames = this.api.VideoFilterFactory.getMatchNames
        ? await this.api.VideoFilterFactory.getMatchNames()
        : [];
      const count = Math.max(displayNames.length, matchNames.length);
      for (let i = 0; i < count; i += 1) {
        const displayName = displayNames[i] ?? matchNames[i];
        const matchName = matchNames[i];
        if (!displayName) {
          continue;
        }
        assets.push({
          kind: "video_effect",
          name: displayName,
          matchName,
          readOnly: false,
        });
      }
    }

    if (this.api.TransitionFactory && (!kindFilter || kindFilter.has("video_transition"))) {
      const displayNames = this.api.TransitionFactory.getVideoTransitionDisplayNames
        ? await this.api.TransitionFactory.getVideoTransitionDisplayNames()
        : [];
      const matchNames = this.api.TransitionFactory.getVideoTransitionMatchNames
        ? await this.api.TransitionFactory.getVideoTransitionMatchNames()
        : [];
      const count = Math.max(displayNames.length, matchNames.length);
      for (let i = 0; i < count; i += 1) {
        const displayName = displayNames[i] ?? matchNames[i];
        const matchName = matchNames[i];
        if (!displayName) {
          continue;
        }
        assets.push({
          kind: "video_transition",
          name: displayName,
          matchName,
          readOnly: false,
        });
      }
    }

    if (kindFilter && (kindFilter.has("audio_effect") || kindFilter.has("audio_transition"))) {
      warnings.push(
        "Premiere Pro 25.6 UXP does not expose audio effect/transition enumeration; switch to CEP 12 (pulse setup --runtime cep) for audio asset lists.",
      );
    }

    let filtered = assets;
    if (params.search && params.search.trim().length > 0) {
      const needle = params.search.trim().toLowerCase();
      filtered = filtered.filter(
        (asset) =>
          asset.name.toLowerCase().includes(needle) ||
          (asset.matchName?.toLowerCase().includes(needle) ?? false),
      );
    }

    const totalCount = filtered.length;
    if (params.maxResults !== undefined && filtered.length > params.maxResults) {
      filtered = filtered.slice(0, params.maxResults);
    }

    return {
      assets: filtered,
      totalCount,
      warnings,
    };
  }

  private async findClipMotionParam(
    clip: UxpTrackItem,
    propKey: string,
  ): Promise<UxpComponentParam | null> {
    const mapping: Record<string, { comp: string; param: string }> = {
      position: { comp: "motion", param: "position" },
      anchorPoint: { comp: "motion", param: "anchor point" },
      scale: { comp: "motion", param: "scale" },
      scaleWidth: { comp: "motion", param: "scale width" },
      uniformScale: { comp: "motion", param: "uniform scale" },
      rotation: { comp: "motion", param: "rotation" },
      opacity: { comp: "opacity", param: "opacity" },
      volumeDb: { comp: "volume", param: "level" },
    };
    const spec = mapping[propKey];
    if (!spec) {
      return null;
    }

    const comps = await this.getComponentList(clip);
    for (const comp of comps) {
      const compName = (await this.readComponentName(comp)).toLowerCase();
      if (compName !== spec.comp) {
        continue;
      }
      const params = await this.getComponentParams(comp);
      for (const param of params) {
        const paramName = (await this.readParamName(param)).toLowerCase();
        if (paramName === spec.param) {
          return param;
        }
      }
    }
    return null;
  }

  private normalizeMotionValue(
    propKey: string,
    value: unknown,
    frameW: number,
    frameH: number,
  ): unknown {
    if (
      (propKey === "position" || propKey === "anchorPoint") &&
      Array.isArray(value) &&
      value.length >= 2
    ) {
      return [Number(value[0]) / frameW, Number(value[1]) / frameH];
    }
    if (propKey === "volumeDb") {
      return dbToPremiereLinearVolume(Number(value));
    }
    return value;
  }

  private async handleSetClipMotion(
    params: PremiereSetClipMotionParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const frameSize = seq.getFrameSize ? await seq.getFrameSize() : { width: 1920, height: 1080 };
    const frameW = Math.max(1, frameSize.width || 1920);
    const frameH = Math.max(1, frameSize.height || 1080);

    const staticKeys = [
      "position",
      "anchorPoint",
      "uniformScale",
      "scale",
      "scaleWidth",
      "rotation",
      "opacity",
      "volumeDb",
    ] as const;

    const updated: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];

    await this.runInTransaction(project, "set_clip_motion", activeTx, async (compoundAction) => {
      for (let i = 0; i < params.items.length; i += 1) {
        const item = params.items[i]!;
        const resolved = await this.resolveClipTarget(seq, item.target);
        const clip = resolved.clip;
        const updatedProperties: string[] = [];
        let keyframesSet = 0;

        for (const key of staticKeys) {
          const val = item[key];
          if (val === undefined) {
            continue;
          }
          const param = await this.findClipMotionParam(clip, key);
          if (!param) {
            warnings.push(`Property '${key}' not found on clip index ${resolved.clipIndex}`);
            continue;
          }
          if (!param.createSetValueAction) {
            throw new PulseError(
              "ERR_UNSUPPORTED",
              `ComponentParam.createSetValueAction() is unavailable for '${key}' on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).`,
            );
          }
          const normalized = this.normalizeMotionValue(key, val, frameW, frameH);
          compoundAction.addAction(param.createSetValueAction(normalized, true));
          updatedProperties.push(key);
        }

        if (item.keyframes) {
          const clipInSec = readTickTimeSeconds(
            clip.getInPoint ? await clip.getInPoint() : undefined,
          );
          for (const kf of item.keyframes) {
            const param = await this.findClipMotionParam(clip, kf.property);
            if (!param) {
              warnings.push(`Keyframe property '${kf.property}' not found on clip`);
              continue;
            }
            if (!param.createAddKeyframeAction) {
              throw new PulseError(
                "ERR_UNSUPPORTED",
                `ComponentParam.createAddKeyframeAction() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep) for motion keyframing.`,
              );
            }
            const isTimeVarying = param.isTimeVarying
              ? Boolean(await param.isTimeVarying())
              : false;
            if (!isTimeVarying && param.createSetTimeVaryingAction) {
              compoundAction.addAction(param.createSetTimeVaryingAction(true));
            }
            const kfTime = this.api.TickTime.createWithSeconds(clipInSec + kf.timeOffsetSec);
            const kfValue = this.normalizeMotionValue(kf.property, kf.value, frameW, frameH);
            compoundAction.addAction(
              param.createAddKeyframeAction(kfTime, kfValue, kf.interpolation),
            );

            if (kf.interpolation === "bezier") {
              if (param.createSetInterpolationAtKeyframeAction) {
                compoundAction.addAction(
                  param.createSetInterpolationAtKeyframeAction(kfTime, "bezier"),
                );
              } else {
                warnings.push(
                  `Bezier temporal interpolation on '${kf.property}' may fall back to linear on Premiere Pro 25.6 UXP.`,
                );
              }
            }

            keyframesSet += 1;
            if (!updatedProperties.includes(kf.property)) {
              updatedProperties.push(kf.property);
            }
          }
        }

        updated.push({
          index: i,
          mediaType: resolved.mediaType,
          trackIndex: resolved.trackIndex,
          updatedProperties,
          keyframesSet,
        });
      }
    });

    return {
      sequenceId: seq.guid,
      updated,
      warnings,
    };
  }

  private async handleApplyEffectOrTransition(
    params: PremiereApplyEffectOrTransitionParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    if (params.mediaType === "audio") {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        `Audio ${params.kind}s are not supported by Premiere Pro 25.6 UXP APIs. Switch to CEP 12 (pulse setup --runtime cep) for audio effects and transitions.`,
      );
    }

    if (params.lumetriLutPath) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "Lumetri custom .cube LUT path injection is not supported by Premiere Pro 25.6 UXP APIs. Switch to CEP 12 (pulse setup --runtime cep) for Lumetri LUT assignment.",
      );
    }

    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const warnings: string[] = [];

    if (params.kind === "effect") {
      const resolved = await this.resolveClipTarget(seq, {
        mediaType: params.mediaType,
        trackIndex: params.trackIndex,
        clipIndex: params.clipIndex,
        startTicks: params.startTicks,
      });
      const chain = resolved.clip.getComponentChain
        ? await resolved.clip.getComponentChain()
        : null;
      if (!chain) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "TrackItem.getComponentChain() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }

      const beforeComps = await this.getComponentList(resolved.clip);
      const beforeCount = beforeComps.length;

      if (params.action === "remove") {
        if (!chain.createRemoveComponentAction) {
          throw new PulseError(
            "ERR_UNSUPPORTED",
            "ComponentChain.createRemoveComponentAction() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
          );
        }
        const needle = params.name.toLowerCase();
        let targetComp: UxpComponent | null = null;
        for (const comp of beforeComps) {
          const dName = (await this.readComponentName(comp)).toLowerCase();
          const mName = ((await this.readComponentMatchName(comp)) ?? "").toLowerCase();
          if (dName === needle || mName === needle) {
            targetComp = comp;
            break;
          }
        }
        if (!targetComp) {
          throw new PulseError("ERR_HOST_EXECUTION", `Effect not found on clip: ${params.name}`);
        }
        await this.runInTransaction(
          project,
          "apply_effect_or_transition (remove effect)",
          activeTx,
          async (compoundAction) => {
            compoundAction.addAction(chain.createRemoveComponentAction!(targetComp!));
          },
        );
        const afterCount = (await this.getComponentList(resolved.clip)).length;
        return {
          sequenceId: seq.guid,
          kind: "effect",
          action: "remove",
          name: params.name,
          verified: afterCount < beforeCount,
          componentCountBefore: beforeCount,
          componentCountAfter: afterCount,
          warnings,
        };
      }

      // Apply video effect
      if (!this.api.VideoFilterFactory?.createComponent) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "VideoFilterFactory.createComponent() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }
      const addActionFn = chain.createAddVideoFilterAction ?? chain.createAppendComponentAction;
      if (!addActionFn) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "ComponentChain video filter append action is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }

      const component = await this.api.VideoFilterFactory.createComponent(params.name);
      if (!component) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          `Video effect not found in Premiere Pro: ${params.name}`,
        );
      }

      await this.runInTransaction(
        project,
        `apply_effect (${params.name})`,
        activeTx,
        async (compoundAction) => {
          compoundAction.addAction(addActionFn.call(chain, component));
          if (params.params && Object.keys(params.params).length > 0) {
            const afterComps = await this.getComponentList(resolved.clip);
            const addedComp = afterComps[afterComps.length - 1];
            if (addedComp) {
              const compParams = await this.getComponentParams(addedComp);
              for (const [key, val] of Object.entries(params.params)) {
                const targetKey = key.toLowerCase();
                let applied = false;
                for (const p of compParams) {
                  const pName = (await this.readParamName(p)).toLowerCase();
                  if (pName === targetKey) {
                    if (p.createSetValueAction) {
                      compoundAction.addAction(p.createSetValueAction(val, true));
                      applied = true;
                    }
                    break;
                  }
                }
                if (!applied) {
                  warnings.push(`Effect parameter not found or read-only: ${key}`);
                }
              }
            }
          }
        },
      );

      const afterCount = (await this.getComponentList(resolved.clip)).length;
      return {
        sequenceId: seq.guid,
        kind: "effect",
        action: "apply",
        name: params.name,
        verified: afterCount > beforeCount,
        componentCountBefore: beforeCount,
        componentCountAfter: afterCount,
        warnings,
      };
    }

    // kind === "transition"
    const resolved = await this.resolveClipTarget(seq, {
      mediaType: params.mediaType,
      trackIndex: params.trackIndex,
      clipIndex: params.clipIndex ?? 0,
      startTicks: params.startTicks,
    });
    const track = resolved.track;

    if (params.action === "remove") {
      if (!resolved.clip.createRemoveVideoTransitionAction) {
        throw new PulseError(
          "ERR_UNSUPPORTED",
          "TrackItem.createRemoveVideoTransitionAction() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
        );
      }
      const beforeTransitions = track.getTransitions ? (await track.getTransitions()).length : 0;
      await this.runInTransaction(
        project,
        `remove_transition (${params.name})`,
        activeTx,
        async (compoundAction) => {
          compoundAction.addAction(resolved.clip.createRemoveVideoTransitionAction!(params.name));
        },
      );
      const afterTransitions = track.getTransitions ? (await track.getTransitions()).length : 0;
      return {
        sequenceId: seq.guid,
        kind: "transition",
        action: "remove",
        name: params.name,
        verified: afterTransitions < beforeTransitions,
        warnings,
      };
    }

    if (!this.api.TransitionFactory?.createVideoTransition) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "TransitionFactory.createVideoTransition() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
      );
    }
    if (!resolved.clip.createAddVideoTransitionAction) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "TrackItem.createAddVideoTransitionAction() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep).",
      );
    }

    const transition = await this.api.TransitionFactory.createVideoTransition(params.name);
    if (!transition) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        `Video transition not found in Premiere Pro: ${params.name}`,
      );
    }

    const beforeTransitions = track.getTransitions ? (await track.getTransitions()).length : 0;
    await this.runInTransaction(
      project,
      `apply_transition (${params.name})`,
      activeTx,
      async (compoundAction) => {
        compoundAction.addAction(resolved.clip.createAddVideoTransitionAction!(transition, true));
      },
    );
    const afterTransitions = track.getTransitions ? (await track.getTransitions()).length : 0;

    return {
      sequenceId: seq.guid,
      kind: "transition",
      action: "apply",
      name: params.name,
      verified: afterTransitions > beforeTransitions,
      warnings,
    };
  }

  private async handleRazorTimeline(
    params: PremiereRazorTimelineParams,
    activeTx: UxpCompoundAction | null,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const editor = await this.requireSequenceEditor(seq);

    if (!editor.createSplitItemAction && !editor.createRazorAction) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "Premiere Pro 25.6 UXP SequenceEditor does not expose split/razor actions on this host build. Switch to CEP 12 (pulse setup --runtime cep) for timeline razor cuts.",
      );
    }

    const timebase = seq.getTimebase ? await seq.getTimebase() : DEFAULT_TIMEBASE_TICKS;
    const timecode = secondsToTimecode(params.timeSec, timebase);
    const splitTime = this.api.TickTime.createWithSeconds(params.timeSec);

    const targets: Array<{ mediaType: "video" | "audio"; trackIndex: number }> = [];
    if (params.tracks && params.tracks.length > 0) {
      for (const ref of params.tracks) {
        targets.push({ mediaType: ref.mediaType, trackIndex: ref.trackIndex });
      }
    } else {
      const vTracks = await this.getSequenceTracks(seq, "video");
      for (let v = 0; v < vTracks.length; v += 1) {
        targets.push({ mediaType: "video", trackIndex: v });
      }
      const aTracks = await this.getSequenceTracks(seq, "audio");
      for (let a = 0; a < aTracks.length; a += 1) {
        targets.push({ mediaType: "audio", trackIndex: a });
      }
    }

    const tracksSplit: Array<{ mediaType: "video" | "audio"; trackIndex: number }> = [];
    let clipsCreated = 0;

    await this.runInTransaction(project, "razor_timeline", activeTx, async (compoundAction) => {
      for (const target of targets) {
        const track = await this.getTrackAt(seq, target.mediaType, target.trackIndex);
        const beforeClips = await this.getTrackClips(track);
        const beforeCount = beforeClips.length;

        if (editor.createRazorAction) {
          compoundAction.addAction(
            editor.createRazorAction(target.mediaType, target.trackIndex, splitTime),
          );
        } else if (editor.createSplitItemAction) {
          for (const clip of beforeClips) {
            const startSec = readTickTimeSeconds(
              clip.getStartTime ? await clip.getStartTime() : undefined,
            );
            const endSec = readTickTimeSeconds(
              clip.getEndTime ? await clip.getEndTime() : undefined,
            );
            if (params.timeSec > startSec && params.timeSec < endSec) {
              compoundAction.addAction(editor.createSplitItemAction(clip, splitTime));
            }
          }
        }

        const afterCount = (await this.getTrackClips(track)).length;
        if (afterCount > beforeCount) {
          clipsCreated += afterCount - beforeCount;
          tracksSplit.push(target);
        }
      }
    });

    return {
      sequenceId: seq.guid,
      timeSec: params.timeSec,
      timecode,
      tracksSplit,
      clipsCreated,
    };
  }

  private async handleExportSequence(
    params: PremiereExportSequenceParams,
  ): Promise<Record<string, unknown>> {
    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);

    const manager = this.api.EncoderManager?.getManager
      ? await this.api.EncoderManager.getManager()
      : this.api.EncoderManager;
    const exportFn = manager?.exportSequence
      ? manager.exportSequence.bind(manager)
      : this.api.Exporter?.exportSequence?.bind(this.api.Exporter);

    if (!exportFn) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "EncoderManager.exportSequence() / Exporter.exportSequence() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep) for sequence exports.",
      );
    }

    const raw = await exportFn(seq, params.outputPath, params.presetPath, params.range, {
      removeOnCompletion: params.removeOnCompletion,
      startBatch: params.startBatch,
    });

    const queued = typeof raw === "boolean" ? raw : (raw.queued ?? true);
    const batchStarted =
      typeof raw === "boolean" ? Boolean(params.startBatch && raw) : Boolean(raw.batchStarted);
    const jobId = typeof raw === "object" && raw !== null ? raw.jobId : undefined;

    const out: Record<string, unknown> = {
      sequenceId: seq.guid,
      outputPath: params.outputPath,
      presetPath: params.presetPath,
      queued,
      batchStarted,
      warnings: [],
    };
    if (jobId) {
      out.jobId = jobId;
    }
    return out;
  }

  private async handleCaptureFrame(
    params: PremiereCaptureFrameParams,
  ): Promise<Record<string, unknown>> {
    if (!this.api.Exporter?.exportFramePNG) {
      throw new PulseError(
        "ERR_UNSUPPORTED",
        "Exporter.exportFramePNG() is unavailable on this Premiere Pro 25.6 UXP build. Switch to CEP 12 (pulse setup --runtime cep) for PNG frame capture.",
      );
    }

    const project = await this.requireProject();
    const seq = await this.resolveSequence(project, params.sequenceId);
    const playhead = seq.getPlayerPosition ? await seq.getPlayerPosition() : undefined;
    const targetSec = params.timeSec ?? readTickTimeSeconds(playhead);
    const targetTime = this.api.TickTime.createWithSeconds(targetSec);
    const timebase = seq.getTimebase ? await seq.getTimebase() : DEFAULT_TIMEBASE_TICKS;
    const frameSize = seq.getFrameSize ? await seq.getFrameSize() : { width: 1920, height: 1080 };
    const sequenceName = (seq.getName ? await seq.getName() : seq.name) || "Untitled";

    const raw = await this.api.Exporter.exportFramePNG(seq, targetTime);

    let pngBytes: Uint8Array;
    let width = Math.max(1, Math.round(frameSize.width || 1920));
    let height = Math.max(1, Math.round(frameSize.height || 1080));

    if (raw instanceof Uint8Array) {
      pngBytes = raw;
    } else if (typeof raw === "string") {
      if (!this.api.readFileBytes) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          "Exporter.exportFramePNG() returned a file path but readFileBytes() is unavailable in this UXP runtime",
        );
      }
      pngBytes = await this.api.readFileBytes(raw);
    } else if (raw && typeof raw === "object" && raw.bytes instanceof Uint8Array) {
      pngBytes = raw.bytes;
      if (typeof raw.width === "number" && raw.width > 0) {
        width = Math.round(raw.width);
      }
      if (typeof raw.height === "number" && raw.height > 0) {
        height = Math.round(raw.height);
      }
    } else {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Exporter.exportFramePNG() returned an unexpected payload",
      );
    }

    if (pngBytes.byteLength === 0 || !hasPngSignature(pngBytes)) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Captured frame bytes are empty or do not contain a valid PNG signature",
      );
    }

    return {
      mimeType: "image/png" as const,
      base64: bytesToBase64(pngBytes),
      width,
      height,
      timeSec: targetSec,
      timecode: secondsToTimecode(targetSec, timebase),
      sequenceName,
      byteLength: pngBytes.byteLength,
    };
  }
}
