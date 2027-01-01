/* eslint-disable no-var */
import { handleBatchExecute } from "./batch";
import { handleEssentialGraphics } from "./essential-graphics";
import {
  enterSuppressDialogs,
  exitSuppressDialogs,
  handleGetCompDetail,
  handleGetEditContext,
  handleGetLayerProperties,
  handleGetLiveContext,
  handleGetProjectState,
  handleHealthCheck,
  handleListEffects,
  makeHostError,
  type HostError,
} from "./introspect";
import { jsonParse, jsonStringify } from "./json-es3";
import { handleLayout } from "./layout";
import {
  handleAddLayer,
  handleApplyEffect,
  handleCreateComp,
  handleSetProperty,
  handleUndoLast,
} from "./mutate";
import {
  handleMaskAndMatte,
  handleModifyLayer,
  handlePrecompose,
  handleStyleText,
  handleTextAnimate,
} from "./pro-motion";
import { handleListFonts, handleSampleComp } from "./rich-text-and-sample";
import { handleScene3d } from "./scene-3d";
import { handleShapeOps } from "./shape-ops";
import { handleCaptureFrame, handleRenderOverlay } from "./vision";

function isKnownErrorCode(code: string): boolean {
  return (
    code === "ERR_INVALID_PARAMS" ||
    code === "ERR_HOST_EXECUTION" ||
    code === "ERR_TIMEOUT" ||
    code === "ERR_PERMISSION_DENIED"
  );
}

function dispatch(jsonPayload: string): string {
  var aeWarnings: string[] = [];
  try {
    var parsed: unknown;
    try {
      parsed = jsonParse(jsonPayload);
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
    var hadPrevOnError = false;
    var prevOnError: unknown = null;
    var installedOnError = false;
    var suppressedDialogs = false;

    if (typeof app !== "undefined" && app) {
      try {
        prevOnError = app.onError;
        hadPrevOnError = true;
        app.onError = function (aeErr: unknown) {
          try {
            if (aeWarnings.length < 50) {
              if (aeErr && typeof aeErr === "object" && "message" in aeErr) {
                aeWarnings.push(String((aeErr as Error).message));
              } else {
                aeWarnings.push(String(aeErr));
              }
            }
          } catch (collectErr) {
            void collectErr;
          }
        };
        installedOnError = true;
      } catch (hookErr) {
        void hookErr;
      }
      suppressedDialogs = enterSuppressDialogs();
    }

    try {
      switch (method) {
        case "ae.health_check":
          data = handleHealthCheck();
          break;
        case "ae.get_project_state":
          data = handleGetProjectState();
          break;
        case "ae.list_effects":
          data = handleListEffects(params);
          break;
        case "ae.list_fonts":
          data = handleListFonts(params);
          break;
        case "ae.sample_comp":
          data = handleSampleComp(params);
          break;
        case "ae.get_comp_detail":
          data = handleGetCompDetail(params);
          break;
        case "ae.get_layer_properties":
          data = handleGetLayerProperties(params);
          break;
        case "ae.get_live_context":
          data = handleGetLiveContext(params);
          break;
        case "ae.get_edit_context":
          data = handleGetEditContext(params);
          break;
        case "ae.create_comp":
          data = handleCreateComp(params);
          break;
        case "ae.add_layer":
          data = handleAddLayer(params);
          break;
        case "ae.apply_effect":
          data = handleApplyEffect(params);
          break;
        case "ae.set_property":
          data = handleSetProperty(params);
          break;
        case "ae.undo_last":
          data = handleUndoLast();
          break;
        case "ae.capture_frame":
          data = handleCaptureFrame(params);
          break;
        case "ae.render_overlay":
          data = handleRenderOverlay(params);
          break;
        case "ae.essential_graphics":
          data = handleEssentialGraphics(params);
          break;
        case "ae.layout":
          data = handleLayout(params);
          break;
        case "ae.shape_ops":
          data = handleShapeOps(params);
          break;
        case "ae.scene_3d":
          data = handleScene3d(params);
          break;
        case "ae.modify_layer":
          data = handleModifyLayer(params);
          break;
        case "ae.precompose":
          data = handlePrecompose(params);
          break;
        case "ae.style_text":
          data = handleStyleText(params);
          break;
        case "ae.text_animate":
          data = handleTextAnimate(params);
          break;
        case "ae.mask_and_matte":
          data = handleMaskAndMatte(params);
          break;
        case "ae.batch_execute":
          data = handleBatchExecute(params);
          break;
        default:
          throw makeHostError("ERR_INVALID_PARAMS", "Unknown After Effects method: " + method);
      }
    } finally {
      exitSuppressDialogs(suppressedDialogs);
      if (installedOnError && hadPrevOnError && typeof app !== "undefined" && app) {
        try {
          if (typeof prevOnError === "function") {
            app.onError = prevOnError as (err: unknown) => void;
          } else {
            app.onError = null;
          }
        } catch (restoreErr) {
          void restoreErr;
        }
      }
    }

    var okEnvelope: Record<string, unknown> = {
      ok: true,
      data: data,
    };
    if (aeWarnings.length > 0) {
      okEnvelope.warnings = aeWarnings;
    }
    return jsonStringify(okEnvelope);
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
    var errEnvelope: Record<string, unknown> = {
      ok: false,
      error: {
        code: code,
        message: message.length > 0 ? message : code,
      },
    };
    if (aeWarnings.length > 0) {
      errEnvelope.warnings = aeWarnings;
    }
    return jsonStringify(errEnvelope);
  }
}

__pulseAeDispatchImpl = dispatch;
