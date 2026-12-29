/* eslint-disable no-var */
import { handleBatchExecute } from "./batch";
import { handleCheckpointSequence } from "./checkpoint";
import {
  handleApplyEffectOrTransition,
  handleCreateCaptionTrack,
  handleInspectClipEffects,
  handleListInstalledEffects,
  handleManageMarkers,
  handlePlaceMogrt,
} from "./effects";
import {
  handleGetEditContext,
  handleGetLiveContext,
  handleGetProjectState,
  handleGetTimelineState,
  handleHealthCheck,
} from "./introspect";
import { parseJson, stringifyJson } from "./json-es3";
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
import { handleCaptureClip, handleCaptureFrame, handleExportSequence } from "./vision";

function isKnownErrorCode(code: string): boolean {
  return (
    code === "ERR_INVALID_PARAMS" ||
    code === "ERR_HOST_EXECUTION" ||
    code === "ERR_TIMEOUT" ||
    code === "ERR_PERMISSION_DENIED"
  );
}

function dispatch(jsonPayload: string): string {
  try {
    var parsed: unknown;
    try {
      parsed = parseJson(jsonPayload);
    } catch (parseErr) {
      var parseMsg =
        parseErr && typeof parseErr === "object" && "message" in parseErr
          ? String((parseErr as Error).message)
          : String(parseErr);
      throw makeHostError("ERR_INVALID_PARAMS", "Invalid JSON payload: " + parseMsg);
    }

    if (!parsed || typeof parsed !== "object") {
      throw makeHostError("ERR_INVALID_PARAMS", "Payload must be a JSON object");
    }

    var request = parsed as Record<string, unknown>;
    var method = typeof request.method === "string" ? request.method : "";
    if (method.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "Payload method must be a non-empty string");
    }

    var params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};

    var data: unknown;
    switch (method) {
      case "premiere.health_check":
        data = handleHealthCheck();
        break;
      case "premiere.get_project_state":
        data = handleGetProjectState(params);
        break;
      case "premiere.get_timeline_state":
        data = handleGetTimelineState(params);
        break;
      case "premiere.checkpoint_sequence":
        data = handleCheckpointSequence(params);
        break;
      case "premiere.import_media":
        data = handleImportMedia(params);
        break;
      case "premiere.create_sequence":
        data = handleCreateSequence(params);
        break;
      case "premiere.manage_tracks":
        data = handleManageTracks(params);
        break;
      case "premiere.place_clips":
        data = handlePlaceClips(params);
        break;
      case "premiere.edit_clips":
        data = handleEditClips(params);
        break;
      case "premiere.razor_timeline":
        data = handleRazorTimeline(params);
        break;
      case "premiere.set_clip_motion":
        data = handleSetClipMotion(params);
        break;
      case "premiere.apply_effect_or_transition":
        data = handleApplyEffectOrTransition(params);
        break;
      case "premiere.manage_markers":
        data = handleManageMarkers(params);
        break;
      case "premiere.create_caption_track":
        data = handleCreateCaptionTrack(params);
        break;
      case "premiere.capture_frame":
        data = handleCaptureFrame(params);
        break;
      case "premiere.capture_clip":
        data = handleCaptureClip(params);
        break;
      case "premiere.export_sequence":
        data = handleExportSequence(params);
        break;
      case "premiere.list_installed_assets":
        data = handleListInstalledEffects();
        break;
      case "premiere.inspect_clip_effects":
        data = handleInspectClipEffects(params);
        break;
      case "premiere.get_live_context":
        data = handleGetLiveContext(params);
        break;
      case "premiere.get_edit_context":
        data = handleGetEditContext(params);
        break;
      case "premiere.place_mogrt":
        data = handlePlaceMogrt(params);
        break;
      case "premiere.batch_execute":
        data = handleBatchExecute(params);
        break;
      default:
        throw makeHostError("ERR_INVALID_PARAMS", "Unknown Premiere Pro method: " + method);
    }

    return stringifyJson({
      ok: true,
      data: data,
    });
  } catch (err) {
    var rawCode =
      err && typeof err === "object" && "pulseCode" in err
        ? String((err as HostError).pulseCode)
        : "ERR_HOST_EXECUTION";
    var code = isKnownErrorCode(rawCode) ? rawCode : "ERR_HOST_EXECUTION";
    var message =
      err && typeof err === "object" && "message" in err
        ? String((err as Error).message)
        : String(err);
    return stringifyJson({
      ok: false,
      error: {
        code: code,
        message: message.length > 0 ? message : code,
      },
    });
  }
}

__pulsePremiereDispatchImpl = dispatch;
