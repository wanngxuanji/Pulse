/* eslint-disable no-var */
import { handleCheckpointSequence } from "./checkpoint";
import {
  handleApplyEffectOrTransition,
  handleCreateCaptionTrack,
  handleInspectClipEffects,
  handleManageMarkers,
  handlePlaceMogrt,
} from "./effects";
import { handleGetLiveContext, handleGetTimelineState, isArray } from "./introspect";
import { makeHostError, type HostError } from "./ticks";
import {
  handleCreateSequence,
  handleEditClips,
  handleImportMedia,
  handleManageTracks,
  handlePlaceClips,
  handleRazorTimeline,
  handleSetClipMotion,
} from "./timeline";

type BatchStepHandler = (params: Record<string, unknown>) => Record<string, unknown>;

function resolveBatchStepHandler(method: string): BatchStepHandler | null {
  switch (method) {
    case "premiere.razor_timeline":
      return handleRazorTimeline;
    case "premiere.place_clips":
      return handlePlaceClips;
    case "premiere.edit_clips":
      return handleEditClips;
    case "premiere.set_clip_motion":
      return handleSetClipMotion;
    case "premiere.apply_effect_or_transition":
      return handleApplyEffectOrTransition;
    case "premiere.place_mogrt":
      return handlePlaceMogrt;
    case "premiere.manage_markers":
      return handleManageMarkers;
    case "premiere.manage_tracks":
      return handleManageTracks;
    case "premiere.checkpoint_sequence":
      return handleCheckpointSequence;
    case "premiere.import_media":
      return handleImportMedia;
    case "premiere.create_sequence":
      return handleCreateSequence;
    case "premiere.create_caption_track":
      return handleCreateCaptionTrack;
    case "premiere.get_timeline_state":
      return handleGetTimelineState;
    case "premiere.get_live_context":
      return handleGetLiveContext;
    case "premiere.inspect_clip_effects":
      return handleInspectClipEffects;
    default:
      return null;
  }
}

function isKnownErrorCode(code: string): boolean {
  return (
    code === "ERR_INVALID_PARAMS" ||
    code === "ERR_HOST_EXECUTION" ||
    code === "ERR_TIMEOUT" ||
    code === "ERR_PERMISSION_DENIED"
  );
}

function cloneStepParamsWithSequenceId(
  rawParams: Record<string, unknown>,
  defaultSequenceId: string,
): Record<string, unknown> {
  if (defaultSequenceId.length === 0) {
    return rawParams;
  }
  if (typeof rawParams.sequenceId === "string" && rawParams.sequenceId.length > 0) {
    return rawParams;
  }
  var copy: Record<string, unknown> = {};
  for (var key in rawParams) {
    if (Object.prototype.hasOwnProperty.call(rawParams, key)) {
      copy[key] = rawParams[key];
    }
  }
  copy.sequenceId = defaultSequenceId;
  return copy;
}

export function handleBatchExecute(params: Record<string, unknown>): Record<string, unknown> {
  if (!isArray(params.steps) || params.steps.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "steps must be a non-empty array");
  }
  if (params.steps.length > 50) {
    throw makeHostError("ERR_INVALID_PARAMS", "steps cannot exceed 50 items per batch");
  }

  var steps = params.steps;
  var validatedSteps: Array<{
    id: string;
    method: string;
    params: Record<string, unknown>;
    handler: BatchStepHandler;
  }> = [];

  // Validate all steps upfront before mutating or creating a checkpoint
  for (var v = 0; v < steps.length; v += 1) {
    var rawStep = steps[v];
    if (!rawStep || typeof rawStep !== "object") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Batch step at index " + String(v) + " must be an object",
      );
    }
    var stepObj = rawStep as Record<string, unknown>;
    var stepMethod = typeof stepObj.method === "string" ? stepObj.method : "";
    if (stepMethod === "premiere.batch_execute") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Nested premiere.batch_execute is not allowed (step index " + String(v) + ")",
      );
    }
    var handler = resolveBatchStepHandler(stepMethod);
    if (!handler) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Unsupported batch step method at index " + String(v) + ": " + stepMethod,
      );
    }
    var stepParams =
      stepObj.params && typeof stepObj.params === "object"
        ? (stepObj.params as Record<string, unknown>)
        : {};
    var stepId = typeof stepObj.id === "string" && stepObj.id.length > 0 ? stepObj.id : "";
    validatedSteps.push({
      id: stepId,
      method: stepMethod,
      params: stepParams,
      handler: handler,
    });
  }

  var topSequenceId =
    typeof params.sequenceId === "string" && params.sequenceId.length > 0 ? params.sequenceId : "";
  var stopOnError = params.stopOnError !== false;
  var autoCheckpoint = params.autoCheckpoint === true;
  var warnings: string[] = [];
  var checkpointSequenceId: string | null = null;

  if (autoCheckpoint) {
    var cpParams: Record<string, unknown> = {
      action: "create",
      label:
        typeof params.checkpointLabel === "string" && params.checkpointLabel.length > 0
          ? params.checkpointLabel
          : "batch",
    };
    if (topSequenceId.length > 0) {
      cpParams.sequenceId = topSequenceId;
    }
    var cpRes = handleCheckpointSequence(cpParams);
    if (typeof cpRes.checkpointSequenceId === "string" && cpRes.checkpointSequenceId.length > 0) {
      checkpointSequenceId = cpRes.checkpointSequenceId;
    }
  }

  var receipts: Array<Record<string, unknown>> = [];
  var completedSteps = 0;
  var failedStepIndex: number | null = null;

  for (var i = 0; i < validatedSteps.length; i += 1) {
    var step = validatedSteps[i]!;
    var effectiveParams = cloneStepParamsWithSequenceId(step.params, topSequenceId);
    try {
      var stepResult = step.handler(effectiveParams);
      completedSteps += 1;
      var okReceipt: Record<string, unknown> = {
        index: i,
        method: step.method,
        ok: true,
        result: stepResult,
      };
      if (step.id.length > 0) {
        okReceipt.id = step.id;
      }
      receipts.push(okReceipt);
    } catch (err) {
      var rawCode =
        err && typeof err === "object" && "pulseCode" in err
          ? String((err as HostError).pulseCode)
          : "ERR_HOST_EXECUTION";
      var errCode = isKnownErrorCode(rawCode) ? rawCode : "ERR_HOST_EXECUTION";
      var errMessage =
        err && typeof err === "object" && "message" in err
          ? String((err as Error).message)
          : String(err);
      if (failedStepIndex === null) {
        failedStepIndex = i;
      }
      var failReceipt: Record<string, unknown> = {
        index: i,
        method: step.method,
        ok: false,
        errorCode: errCode,
        errorMessage: errMessage.length > 0 ? errMessage : errCode,
      };
      if (step.id.length > 0) {
        failReceipt.id = step.id;
      }
      receipts.push(failReceipt);
      if (stopOnError) {
        warnings.push(
          "Batch halted at step " +
            String(i) +
            " (" +
            step.method +
            "); " +
            String(validatedSteps.length - i - 1) +
            " remaining step(s) skipped",
        );
        break;
      }
    }
  }

  var resolvedSequenceId = topSequenceId;
  if (
    resolvedSequenceId.length === 0 &&
    typeof app !== "undefined" &&
    app &&
    app.project &&
    app.project.activeSequence &&
    typeof app.project.activeSequence.sequenceID === "string"
  ) {
    resolvedSequenceId = app.project.activeSequence.sequenceID;
  }

  var out: Record<string, unknown> = {
    ok: failedStepIndex === null,
    checkpointSequenceId: checkpointSequenceId,
    totalSteps: validatedSteps.length,
    completedSteps: completedSteps,
    failedStepIndex: failedStepIndex,
    receipts: receipts,
    warnings: warnings,
  };
  if (resolvedSequenceId.length > 0) {
    out.sequenceId = resolvedSequenceId;
  }
  return out;
}
