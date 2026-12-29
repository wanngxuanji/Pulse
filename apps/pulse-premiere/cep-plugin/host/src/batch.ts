/* eslint-disable no-var */
import { handleCheckpointSequence } from "./checkpoint";
import {
  handleApplyEffectOrTransition,
  handleCreateCaptionTrack,
  handleInspectClipEffects,
  handleManageMarkers,
  handlePlaceMogrt,
} from "./effects";
import {
  handleGetEditContext,
  handleGetLiveContext,
  handleGetTimelineState,
  isArray,
} from "./introspect";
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

interface PathToken {
  kind: "prop" | "index";
  key: string;
  index: number;
}

interface ParsedStepRef {
  raw: string;
  targetKind: "index" | "id";
  stepIndex: number;
  stepId: string;
  tokens: PathToken[];
}

var NON_NEG_INT_RE = /^\d+$/;
var STEP_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
var SHORTHAND_REF_RE = /^\$([A-Za-z_][A-Za-z0-9_-]*)\.(.*)$/;
var PROP_CHAR_RE = /^[A-Za-z0-9_]$/;

function isForbiddenKey(key: string): boolean {
  return key === "__proto__" || key === "prototype" || key === "constructor";
}

function readPropSegment(pathStr: string, startPos: number): { prop: string; nextPos: number } {
  var pos = startPos;
  while (pos < pathStr.length && PROP_CHAR_RE.test(pathStr.charAt(pos))) {
    pos += 1;
  }
  return {
    prop: pathStr.slice(startPos, pos),
    nextPos: pos,
  };
}

function parseFieldPath(pathStr: string, rawRef: string): PathToken[] {
  if (pathStr.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + rawRef);
  }
  var tokens: PathToken[] = [];
  var first = readPropSegment(pathStr, 0);
  if (first.prop.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + rawRef);
  }
  if (isForbiddenKey(first.prop)) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "Forbidden property key '" + first.prop + "' in step reference: " + rawRef,
    );
  }
  tokens.push({ kind: "prop", key: first.prop, index: -1 });

  var pos = first.nextPos;
  while (pos < pathStr.length) {
    var ch = pathStr.charAt(pos);
    if (ch === "[") {
      var closePos = pathStr.indexOf("]", pos + 1);
      if (closePos < 0) {
        throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + rawRef);
      }
      var idxStr = pathStr.slice(pos + 1, closePos);
      if (!NON_NEG_INT_RE.test(idxStr)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Invalid array index in step reference: " + rawRef,
        );
      }
      var idxNum = parseInt(idxStr, 10);
      if (!isFinite(idxNum) || idxNum < 0) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Invalid array index in step reference: " + rawRef,
        );
      }
      tokens.push({ kind: "index", key: idxStr, index: idxNum });
      pos = closePos + 1;
    } else if (ch === ".") {
      var seg = readPropSegment(pathStr, pos + 1);
      if (seg.prop.length === 0) {
        throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + rawRef);
      }
      if (isForbiddenKey(seg.prop)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Forbidden property key '" + seg.prop + "' in step reference: " + rawRef,
        );
      }
      tokens.push({ kind: "prop", key: seg.prop, index: -1 });
      pos = seg.nextPos;
    } else {
      throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + rawRef);
    }
  }

  return tokens;
}

function parseStepRef(value: string): ParsedStepRef | null {
  if (value.length === 0 || value.charAt(0) !== "$") {
    return null;
  }

  if (value === "$steps") {
    throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + value);
  }

  if (value.indexOf("$steps[") === 0) {
    var closeBracket = value.indexOf("]", 7);
    if (closeBracket < 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + value);
    }
    var idxStr = value.slice(7, closeBracket);
    if (!NON_NEG_INT_RE.test(idxStr)) {
      throw makeHostError("ERR_INVALID_PARAMS", "Invalid step index in step reference: " + value);
    }
    var stepIndex = parseInt(idxStr, 10);
    if (!isFinite(stepIndex) || stepIndex < 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "Invalid step index in step reference: " + value);
    }
    if (closeBracket + 1 >= value.length || value.charAt(closeBracket + 1) !== ".") {
      throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + value);
    }
    var indexedFieldPath = value.slice(closeBracket + 2);
    return {
      raw: value,
      targetKind: "index",
      stepIndex: stepIndex,
      stepId: "",
      tokens: parseFieldPath(indexedFieldPath, value),
    };
  }

  if (value.indexOf("$steps.") === 0) {
    var dotPos = value.indexOf(".", 7);
    if (dotPos < 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "Malformed step reference: " + value);
    }
    var namedId = value.slice(7, dotPos);
    if (!STEP_ID_RE.test(namedId) || isForbiddenKey(namedId)) {
      throw makeHostError("ERR_INVALID_PARAMS", "Invalid step id in step reference: " + value);
    }
    var namedFieldPath = value.slice(dotPos + 1);
    return {
      raw: value,
      targetKind: "id",
      stepIndex: -1,
      stepId: namedId,
      tokens: parseFieldPath(namedFieldPath, value),
    };
  }

  var shorthandMatch = SHORTHAND_REF_RE.exec(value);
  if (shorthandMatch && shorthandMatch[1]) {
    var shortId = shorthandMatch[1];
    if (isForbiddenKey(shortId)) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Forbidden property key '" + shortId + "' in step reference: " + value,
      );
    }
    var shortFieldPath = typeof shorthandMatch[2] === "string" ? shorthandMatch[2] : "";
    return {
      raw: value,
      targetKind: "id",
      stepIndex: -1,
      stepId: shortId,
      tokens: parseFieldPath(shortFieldPath, value),
    };
  }

  return null;
}

function validateRefsInValue(
  value: unknown,
  definedIds: Record<string, boolean>,
  stepIndex: number,
): void {
  if (typeof value === "string") {
    var parsed = parseStepRef(value);
    if (!parsed) {
      return;
    }
    if (parsed.targetKind === "index") {
      if (parsed.stepIndex >= stepIndex) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Forward or self step reference '" + value + "' in batch step " + String(stepIndex),
        );
      }
    } else {
      if (!Object.prototype.hasOwnProperty.call(definedIds, parsed.stepId)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Unknown or forward step reference '" + value + "' in batch step " + String(stepIndex),
        );
      }
    }
    return;
  }
  if (isArray(value)) {
    for (var i = 0; i < value.length; i += 1) {
      validateRefsInValue(value[i], definedIds, stepIndex);
    }
    return;
  }
  if (value && typeof value === "object") {
    var rec = value as Record<string, unknown>;
    for (var key in rec) {
      if (Object.prototype.hasOwnProperty.call(rec, key)) {
        validateRefsInValue(rec[key], definedIds, stepIndex);
      }
    }
  }
}

function resolveStepRefValue(
  parsed: ParsedStepRef,
  stepResultsByIndex: Record<string, Record<string, unknown>>,
  stepResultsById: Record<string, Record<string, unknown>>,
  stepFailedByIndex: Record<string, boolean>,
  stepFailedById: Record<string, boolean>,
): unknown {
  var root: Record<string, unknown> | undefined;
  if (parsed.targetKind === "index") {
    var idxKey = String(parsed.stepIndex);
    if (Object.prototype.hasOwnProperty.call(stepFailedByIndex, idxKey)) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Referenced prior step [" + idxKey + "] failed for '" + parsed.raw + "'",
      );
    }
    if (!Object.prototype.hasOwnProperty.call(stepResultsByIndex, idxKey)) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Referenced prior step [" + idxKey + "] has no result for '" + parsed.raw + "'",
      );
    }
    root = stepResultsByIndex[idxKey];
  } else {
    if (Object.prototype.hasOwnProperty.call(stepFailedById, parsed.stepId)) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Referenced prior step '" + parsed.stepId + "' failed for '" + parsed.raw + "'",
      );
    }
    if (!Object.prototype.hasOwnProperty.call(stepResultsById, parsed.stepId)) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Referenced prior step '" + parsed.stepId + "' has no result for '" + parsed.raw + "'",
      );
    }
    root = stepResultsById[parsed.stepId];
  }

  var cur: unknown = root;
  for (var t = 0; t < parsed.tokens.length; t += 1) {
    var tok = parsed.tokens[t]!;
    if (tok.kind === "index") {
      if (!isArray(cur) || tok.index < 0 || tok.index >= cur.length) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Step reference array index out of bounds: " + parsed.raw,
        );
      }
      cur = cur[tok.index];
    } else {
      if (isForbiddenKey(tok.key)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Forbidden property key '" + tok.key + "' in step reference: " + parsed.raw,
        );
      }
      if (!cur || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, tok.key)) {
        throw makeHostError("ERR_INVALID_PARAMS", "Step reference field not found: " + parsed.raw);
      }
      cur = (cur as Record<string, unknown>)[tok.key];
    }
  }

  if (typeof cur === "undefined") {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "Step reference resolved to undefined: " + parsed.raw,
    );
  }
  return cur;
}

function substituteRefsInValue(
  value: unknown,
  stepResultsByIndex: Record<string, Record<string, unknown>>,
  stepResultsById: Record<string, Record<string, unknown>>,
  stepFailedByIndex: Record<string, boolean>,
  stepFailedById: Record<string, boolean>,
): unknown {
  if (typeof value === "string") {
    var parsed = parseStepRef(value);
    if (parsed) {
      return resolveStepRefValue(
        parsed,
        stepResultsByIndex,
        stepResultsById,
        stepFailedByIndex,
        stepFailedById,
      );
    }
    return value;
  }
  if (isArray(value)) {
    var outArr: unknown[] = [];
    for (var i = 0; i < value.length; i += 1) {
      outArr.push(
        substituteRefsInValue(
          value[i],
          stepResultsByIndex,
          stepResultsById,
          stepFailedByIndex,
          stepFailedById,
        ),
      );
    }
    return outArr;
  }
  if (value && typeof value === "object") {
    var rec = value as Record<string, unknown>;
    var outObj: Record<string, unknown> = {};
    for (var key in rec) {
      if (Object.prototype.hasOwnProperty.call(rec, key) && !isForbiddenKey(key)) {
        outObj[key] = substituteRefsInValue(
          rec[key],
          stepResultsByIndex,
          stepResultsById,
          stepFailedByIndex,
          stepFailedById,
        );
      }
    }
    return outObj;
  }
  return value;
}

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
    case "premiere.get_edit_context":
      return handleGetEditContext;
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
    if (Object.prototype.hasOwnProperty.call(rawParams, key) && !isForbiddenKey(key)) {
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
  var definedIds: Record<string, boolean> = {};

  // Validate all steps and step references upfront before mutating or creating a checkpoint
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
    if (typeof stepParams.action === "string" && stepParams.action.charAt(0) === "$") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Step references are not permitted in 'action' parameter (step index " + String(v) + ")",
      );
    }
    validateRefsInValue(stepParams, definedIds, v);

    var stepId = typeof stepObj.id === "string" && stepObj.id.length > 0 ? stepObj.id : "";
    if (stepId.length > 0) {
      if (stepId === "steps" || isForbiddenKey(stepId) || !STEP_ID_RE.test(stepId)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Invalid batch step id '" + stepId + "' at index " + String(v),
        );
      }
      if (Object.prototype.hasOwnProperty.call(definedIds, stepId)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Duplicate batch step id '" + stepId + "' at index " + String(v),
        );
      }
      definedIds[stepId] = true;
    }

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
  var stepResultsByIndex: Record<string, Record<string, unknown>> = {};
  var stepResultsById: Record<string, Record<string, unknown>> = {};
  var stepFailedByIndex: Record<string, boolean> = {};
  var stepFailedById: Record<string, boolean> = {};
  var completedSteps = 0;
  var failedStepIndex: number | null = null;

  for (var i = 0; i < validatedSteps.length; i += 1) {
    var step = validatedSteps[i]!;
    try {
      var substitutedParams = substituteRefsInValue(
        step.params,
        stepResultsByIndex,
        stepResultsById,
        stepFailedByIndex,
        stepFailedById,
      ) as Record<string, unknown>;
      var effectiveParams = cloneStepParamsWithSequenceId(substitutedParams, topSequenceId);
      var stepResult = step.handler(effectiveParams);
      completedSteps += 1;
      stepResultsByIndex[String(i)] = stepResult;
      if (step.id.length > 0) {
        stepResultsById[step.id] = stepResult;
      }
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
      stepFailedByIndex[String(i)] = true;
      if (step.id.length > 0) {
        stepFailedById[step.id] = true;
      }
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
