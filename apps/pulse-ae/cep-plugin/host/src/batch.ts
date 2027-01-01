/* eslint-disable no-var */
import { handleEssentialGraphics } from "./essential-graphics";
import {
  detectLayerType,
  handleGetCompDetail,
  handleGetEditContext,
  handleGetLayerProperties,
  handleGetLiveContext,
  handleGetProjectState,
  handleHealthCheck,
  handleListEffects,
  isArray,
  makeHostError,
  resolveComp,
  type CompSelector,
  type HostError,
} from "./introspect";
import { handleLayout } from "./layout";
import { handleAddLayer, handleApplyEffect, handleCreateComp, handleSetProperty } from "./mutate";
import {
  handleMaskAndMatte,
  handleModifyLayer,
  handlePrecompose,
  handleStyleText,
  handleTextAnimate,
  type UndoGroupOptions,
} from "./pro-motion";
import { handleListFonts, handleSampleComp } from "./rich-text-and-sample";
import { handleScene3d } from "./scene-3d";
import { handleShapeOps } from "./shape-ops";

type AeBatchHandler = (
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
) => Record<string, unknown>;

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

function resolveBatchHandler(method: string): AeBatchHandler | null {
  switch (method) {
    case "ae.create_comp":
      return handleCreateComp;
    case "ae.add_layer":
      return handleAddLayer;
    case "ae.apply_effect":
      return handleApplyEffect;
    case "ae.set_property":
      return handleSetProperty;
    case "ae.modify_layer":
      return handleModifyLayer;
    case "ae.precompose":
      return handlePrecompose;
    case "ae.style_text":
      return handleStyleText;
    case "ae.text_animate":
      return handleTextAnimate;
    case "ae.mask_and_matte":
      return handleMaskAndMatte;
    case "ae.essential_graphics":
      return handleEssentialGraphics;
    case "ae.layout":
      return handleLayout;
    case "ae.shape_ops":
      return handleShapeOps;
    case "ae.scene_3d":
      return handleScene3d;
    case "ae.health_check":
      return function () {
        return handleHealthCheck();
      };
    case "ae.get_project_state":
      return function () {
        return handleGetProjectState();
      };
    case "ae.list_effects":
      return function (p) {
        return handleListEffects(p);
      };
    case "ae.list_fonts":
      return function (p) {
        return handleListFonts(p);
      };
    case "ae.sample_comp":
      return function (p) {
        return handleSampleComp(p);
      };
    case "ae.get_comp_detail":
      return function (p) {
        return handleGetCompDetail(p);
      };
    case "ae.get_layer_properties":
      return function (p) {
        return handleGetLayerProperties(p);
      };
    case "ae.get_live_context":
      return function (p) {
        return handleGetLiveContext(p);
      };
    case "ae.get_edit_context":
      return function (p) {
        return handleGetEditContext(p);
      };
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
  var failed = false;
  var failMessage = "";

  for (var t = 0; t < parsed.tokens.length; t += 1) {
    var tok = parsed.tokens[t]!;
    if (tok.kind === "index") {
      if (!isArray(cur) || tok.index < 0 || tok.index >= cur.length) {
        failed = true;
        failMessage = "Step reference array index out of bounds: " + parsed.raw;
        break;
      }
      cur = cur[tok.index];
    } else {
      if (isForbiddenKey(tok.key)) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Forbidden property key '" + tok.key + "' in step reference: " + parsed.raw,
        );
      }
      if (isArray(cur)) {
        if (!NON_NEG_INT_RE.test(tok.key)) {
          failed = true;
          failMessage = "Step reference field not found: " + parsed.raw;
          break;
        }
        var dotIdx = parseInt(tok.key, 10);
        if (!isFinite(dotIdx) || dotIdx < 0 || dotIdx >= cur.length) {
          failed = true;
          failMessage = "Step reference array index out of bounds: " + parsed.raw;
          break;
        }
        cur = cur[dotIdx];
      } else if (
        cur &&
        typeof cur === "object" &&
        Object.prototype.hasOwnProperty.call(cur, tok.key)
      ) {
        cur = (cur as Record<string, unknown>)[tok.key];
      } else {
        failed = true;
        failMessage = "Step reference field not found: " + parsed.raw;
        break;
      }
    }
  }

  if (!failed && typeof cur !== "undefined") {
    return cur;
  }

  // Convenience aliases for common nested result fields ($step.layerIndex -> $step.layer.index, $step.compId -> $step.comp.id)
  if (parsed.tokens.length === 1 && parsed.tokens[0]!.kind === "prop" && root) {
    var singleKey = parsed.tokens[0]!.key;
    if (singleKey === "layerIndex" && root.layer && typeof root.layer === "object") {
      var layerRec = root.layer as Record<string, unknown>;
      if (typeof layerRec.index === "number") {
        return layerRec.index;
      }
    }
    if (singleKey === "compId" && root.comp && typeof root.comp === "object") {
      var compRec = root.comp as Record<string, unknown>;
      if (typeof compRec.id === "number") {
        return compRec.id;
      }
    }
  }

  throw makeHostError(
    "ERR_INVALID_PARAMS",
    failMessage.length > 0 ? failMessage : "Step reference resolved to undefined: " + parsed.raw,
  );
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

function inspectGroupForMotionIssues(
  group: AePropertyGroup,
  layer: AeLayer,
  findings: Array<Record<string, unknown>>,
  checkLinear: boolean,
): void {
  var count = typeof group.numProperties === "number" ? group.numProperties : 0;
  for (var i = 1; i <= count; i += 1) {
    var child = group.property(i);
    if (!child) {
      continue;
    }
    if (child.propertyType === PropertyType.PROPERTY) {
      var prop = child as AeProperty;
      try {
        if (typeof prop.expressionError === "string" && prop.expressionError.length > 0) {
          findings.push({
            code: "expression_error",
            severity: "error",
            layerIndex: layer.index,
            layerName: String(layer.name || ""),
            message:
              "Expression error on '" +
              String(prop.name || prop.matchName) +
              "': " +
              prop.expressionError,
          });
        }

        if (
          checkLinear &&
          typeof prop.numKeys === "number" &&
          prop.numKeys >= 2 &&
          !prop.expressionEnabled &&
          typeof prop.keyInInterpolationType === "function" &&
          typeof prop.keyOutInterpolationType === "function" &&
          typeof KeyframeInterpolationType !== "undefined"
        ) {
          var allLinear = true;
          for (var k = 1; k <= prop.numKeys; k += 1) {
            if (
              prop.keyInInterpolationType(k) !== KeyframeInterpolationType.LINEAR ||
              prop.keyOutInterpolationType(k) !== KeyframeInterpolationType.LINEAR
            ) {
              allLinear = false;
              break;
            }
          }
          if (allLinear) {
            findings.push({
              code: "linear_only_keyframes",
              severity: "warning",
              layerIndex: layer.index,
              layerName: String(layer.name || ""),
              message:
                "Property '" +
                String(prop.name || prop.matchName) +
                "' uses linear-only keyframes without easing",
            });
          }
        }
      } catch (propErr) {
        void propErr;
      }
    } else {
      inspectGroupForMotionIssues(child as AePropertyGroup, layer, findings, false);
    }
  }
}

function readLayerPositionXY(transform: AePropertyGroup): [number, number] | null {
  try {
    var posProp = transform.property("ADBE Position") as AeProperty | null;
    if (!posProp) {
      return null;
    }
    if (posProp.dimensionsSeparated === true) {
      var posXProp = transform.property("ADBE Position_0") as AeProperty | null;
      var posYProp = transform.property("ADBE Position_1") as AeProperty | null;
      if (posXProp && posYProp) {
        var sx = posXProp.value;
        var sy = posYProp.value;
        if (typeof sx === "number" && typeof sy === "number" && isFinite(sx) && isFinite(sy)) {
          return [sx, sy];
        }
      }
      return null;
    }
    var val = posProp.value;
    if (isArray(val) && val.length >= 2) {
      var px = val[0];
      var py = val[1];
      if (typeof px === "number" && typeof py === "number" && isFinite(px) && isFinite(py)) {
        return [px, py];
      }
    }
  } catch (err) {
    void err;
  }
  return null;
}

function runDeterministicMotionReview(compSelector: CompSelector): Array<Record<string, unknown>> {
  var findings: Array<Record<string, unknown>> = [];
  var comp: AeCompItem;
  try {
    comp = resolveComp(compSelector);
  } catch (err) {
    void err;
    return findings;
  }

  var startCounts: Record<string, number> = {};
  var startFirstLayer: Record<string, AeLayer> = {};

  for (var i = 1; i <= comp.numLayers; i += 1) {
    var layer = comp.layer(i);
    if (!layer || !layer.enabled) {
      continue;
    }

    if (layer.outPoint <= layer.inPoint) {
      findings.push({
        code: "zero_duration_layer",
        severity: "warning",
        layerIndex: layer.index,
        layerName: String(layer.name || ""),
        message: "Layer has zero or negative duration (outPoint <= inPoint)",
      });
    }

    var startKey = String(Math.round(layer.inPoint * 1000) / 1000);
    startCounts[startKey] = (startCounts[startKey] || 0) + 1;
    if (!startFirstLayer[startKey]) {
      startFirstLayer[startKey] = layer;
    }

    var layerType = detectLayerType(layer);
    var transform = layer.property("ADBE Transform Group") as AePropertyGroup | null;
    if (transform) {
      // Skip comp-space bounds checks for parented layers (local coordinates) and cameras/lights (3D world space)
      if (!layer.parent && layerType !== "camera" && layerType !== "light") {
        var posXY = readLayerPositionXY(transform);
        if (
          posXY &&
          (posXY[0] < 0 || posXY[0] > comp.width || posXY[1] < 0 || posXY[1] > comp.height)
        ) {
          findings.push({
            code: "off_screen_bounds",
            severity: "warning",
            layerIndex: layer.index,
            layerName: String(layer.name || ""),
            message:
              "Layer position [" +
              String(posXY[0]) +
              ", " +
              String(posXY[1]) +
              "] is outside comp bounds (" +
              String(comp.width) +
              "x" +
              String(comp.height) +
              ")",
          });
        }
      }

      inspectGroupForMotionIssues(transform, layer, findings, true);
    }

    var effects = layer.property("ADBE Effect Parade") as AePropertyGroup | null;
    if (effects) {
      inspectGroupForMotionIssues(effects, layer, findings, false);
    }
  }

  for (var tKey in startCounts) {
    if (Object.prototype.hasOwnProperty.call(startCounts, tKey)) {
      var countAtTime = startCounts[tKey] || 0;
      if (countAtTime >= 3) {
        var sampleLayer = startFirstLayer[tKey];
        findings.push({
          code: "unison_start_times",
          severity: "warning",
          layerIndex: sampleLayer ? sampleLayer.index : undefined,
          layerName: sampleLayer ? String(sampleLayer.name || "") : undefined,
          message:
            String(countAtTime) +
            " enabled layers start in unison at t=" +
            tKey +
            "s; consider staggering entrances",
        });
      }
    }
  }

  return findings;
}

export function handleBatchExecute(params: Record<string, unknown>): Record<string, unknown> {
  if (!isArray(params.steps) || params.steps.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "steps must be a non-empty array");
  }
  if (params.steps.length > 50) {
    throw makeHostError("ERR_INVALID_PARAMS", "steps cannot exceed 50 items per batch");
  }

  var rawSteps = params.steps;
  var validatedSteps: Array<{
    id: string;
    method: string;
    params: Record<string, unknown>;
    handler: AeBatchHandler;
  }> = [];
  var definedIds: Record<string, boolean> = {};

  // Upfront pre-flight validation BEFORE mutating the comp or opening an undo group
  for (var v = 0; v < rawSteps.length; v += 1) {
    var rawStep = rawSteps[v];
    if (!rawStep || typeof rawStep !== "object") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Batch step at index " + String(v) + " must be an object",
      );
    }
    var stepObj = rawStep as Record<string, unknown>;
    var stepMethod = typeof stepObj.method === "string" ? stepObj.method : "";
    if (stepMethod === "ae.batch_execute") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Nested ae.batch_execute is not allowed (step index " + String(v) + ")",
      );
    }
    if (stepMethod === "ae.undo_last") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "ae.undo_last cannot be executed inside ae.batch_execute (step index " + String(v) + ")",
      );
    }
    if (stepMethod === "ae.render_overlay") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "ae.render_overlay cannot be executed inside ae.batch_execute (step index " +
          String(v) +
          ")",
      );
    }
    var handler = resolveBatchHandler(stepMethod);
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
    if (
      typeof stepParams.action === "string" &&
      stepParams.action.length > 0 &&
      stepParams.action.charAt(0) === "$"
    ) {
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

  var undoGroupName =
    typeof params.undoGroupName === "string" && params.undoGroupName.length > 0
      ? params.undoGroupName
      : "Pulse: batch";
  var stopOnError = params.stopOnError !== false;
  var reviewMotion = params.reviewMotion === true;

  var receipts: Array<Record<string, unknown>> = [];
  var stepResultsByIndex: Record<string, Record<string, unknown>> = {};
  var stepResultsById: Record<string, Record<string, unknown>> = {};
  var stepFailedByIndex: Record<string, boolean> = {};
  var stepFailedById: Record<string, boolean> = {};
  var completedSteps = 0;
  var failedStepIndex: number | null = null;
  var reviewFindings: Array<Record<string, unknown>> = [];

  app.beginUndoGroup(undoGroupName);
  try {
    for (var i = 0; i < validatedSteps.length; i += 1) {
      var step = validatedSteps[i]!;
      try {
        var resolvedParams = substituteRefsInValue(
          step.params,
          stepResultsByIndex,
          stepResultsById,
          stepFailedByIndex,
          stepFailedById,
        ) as Record<string, unknown>;
        var stepResult = step.handler(resolvedParams, { skipUndoGroup: true });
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
          break;
        }
      }
    }

    if (reviewMotion) {
      reviewFindings = runDeterministicMotionReview({
        compId: typeof params.reviewCompId === "number" ? params.reviewCompId : undefined,
        compName:
          typeof params.reviewCompName === "string" && params.reviewCompName.length > 0
            ? params.reviewCompName
            : undefined,
      });
    }

    return {
      ok: failedStepIndex === null,
      undoGroupName: undoGroupName,
      totalSteps: validatedSteps.length,
      completedSteps: completedSteps,
      failedStepIndex: failedStepIndex,
      receipts: receipts,
      reviewFindings: reviewFindings,
    };
  } finally {
    app.endUndoGroup();
  }
}
