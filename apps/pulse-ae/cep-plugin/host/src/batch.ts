/* eslint-disable no-var */
import {
  detectLayerType,
  handleGetCompDetail,
  handleGetLayerProperties,
  handleGetProjectState,
  handleHealthCheck,
  handleListEffects,
  isArray,
  makeHostError,
  resolveComp,
  type CompSelector,
  type HostError,
} from "./introspect";
import { handleAddLayer, handleApplyEffect, handleCreateComp, handleSetProperty } from "./mutate";
import {
  handleMaskAndMatte,
  handleModifyLayer,
  handlePrecompose,
  handleStyleText,
  handleTextAnimate,
  type UndoGroupOptions,
} from "./pro-motion";

type AeBatchHandler = (
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
) => Record<string, unknown>;

var STEP_REF_RE = /^\$([A-Za-z_][A-Za-z0-9_-]*)\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)$/;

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
    case "ae.get_comp_detail":
      return function (p) {
        return handleGetCompDetail(p);
      };
    case "ae.get_layer_properties":
      return function (p) {
        return handleGetLayerProperties(p);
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
    var match = STEP_REF_RE.exec(value);
    if (match && match[1]) {
      var refId = match[1];
      if (!Object.prototype.hasOwnProperty.call(definedIds, refId)) {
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

function resolveRefPath(
  stepResults: Record<string, Record<string, unknown>>,
  refId: string,
  fieldPath: string,
  rawRef: string,
): unknown {
  if (!Object.prototype.hasOwnProperty.call(stepResults, refId)) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Referenced step '" + refId + "' has no result for '" + rawRef + "'",
    );
  }
  var root = stepResults[refId];
  var parts = fieldPath.split(".");
  var cur: unknown = root;
  var failed = false;
  for (var i = 0; i < parts.length; i += 1) {
    var seg = parts[i]!;
    if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, seg)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      failed = true;
      break;
    }
  }

  if (!failed && cur !== undefined) {
    return cur;
  }

  // Convenience aliases for common nested result fields ($step.layerIndex -> $step.layer.index, $step.compId -> $step.comp.id)
  if (parts.length === 1 && root) {
    if (parts[0] === "layerIndex" && root.layer && typeof root.layer === "object") {
      var layerRec = root.layer as Record<string, unknown>;
      if (typeof layerRec.index === "number") {
        return layerRec.index;
      }
    }
    if (parts[0] === "compId" && root.comp && typeof root.comp === "object") {
      var compRec = root.comp as Record<string, unknown>;
      if (typeof compRec.id === "number") {
        return compRec.id;
      }
    }
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Step reference resolved to undefined: " + rawRef);
}

function substituteRefsInValue(
  value: unknown,
  stepResults: Record<string, Record<string, unknown>>,
): unknown {
  if (typeof value === "string") {
    var match = STEP_REF_RE.exec(value);
    if (match && match[1] && match[2]) {
      return resolveRefPath(stepResults, match[1], match[2], value);
    }
    return value;
  }
  if (isArray(value)) {
    var outArr: unknown[] = [];
    for (var i = 0; i < value.length; i += 1) {
      outArr.push(substituteRefsInValue(value[i], stepResults));
    }
    return outArr;
  }
  if (value && typeof value === "object") {
    var rec = value as Record<string, unknown>;
    var outObj: Record<string, unknown> = {};
    for (var key in rec) {
      if (Object.prototype.hasOwnProperty.call(rec, key)) {
        outObj[key] = substituteRefsInValue(rec[key], stepResults);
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
    validateRefsInValue(stepParams, definedIds, v);

    var stepId = typeof stepObj.id === "string" && stepObj.id.length > 0 ? stepObj.id : "";
    if (stepId.length > 0) {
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
  var stepResults: Record<string, Record<string, unknown>> = {};
  var completedSteps = 0;
  var failedStepIndex: number | null = null;
  var reviewFindings: Array<Record<string, unknown>> = [];

  app.beginUndoGroup(undoGroupName);
  try {
    for (var i = 0; i < validatedSteps.length; i += 1) {
      var step = validatedSteps[i]!;
      try {
        var resolvedParams = substituteRefsInValue(step.params, stepResults) as Record<
          string,
          unknown
        >;
        var stepResult = step.handler(resolvedParams, { skipUndoGroup: true });
        completedSteps += 1;
        if (step.id.length > 0) {
          stepResults[step.id] = stepResult;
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
