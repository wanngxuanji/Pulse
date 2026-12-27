/* eslint-disable no-var */
import {
  isArray,
  makeHostError,
  requireProject,
  resolveComp,
  resolveLayer,
  summarizeComp,
  summarizeLayer,
  type CompSelector,
  type LayerSelector,
} from "./introspect";

function resolveEffectMatchName(params: Record<string, unknown>): string {
  if (typeof params.matchName === "string" && params.matchName.length > 0) {
    return params.matchName;
  }
  var displayName = typeof params.displayName === "string" ? params.displayName : "";
  if (displayName.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Either matchName or displayName must be provided");
  }
  var targetLower = displayName.toLowerCase();
  var installed = app && isArray(app.effects) ? app.effects : [];
  for (var i = 0; i < installed.length; i += 1) {
    var eff = installed[i] as AeEffectInfoItem | undefined;
    if (!eff || !eff.matchName) {
      continue;
    }
    var effDisplay = String(eff.displayName || "").toLowerCase();
    var effMatch = String(eff.matchName || "").toLowerCase();
    if (effDisplay === targetLower || effMatch === targetLower) {
      return String(eff.matchName);
    }
  }
  throw makeHostError("ERR_HOST_EXECUTION", "Installed effect not found: " + displayName);
}

function easeDimensionCount(valueType: number): number {
  if (typeof PropertyValueType !== "undefined" && PropertyValueType) {
    if (valueType === PropertyValueType.TwoD) {
      return 2;
    }
    if (valueType === PropertyValueType.ThreeD) {
      return 3;
    }
  }
  return 1;
}

function buildEaseArray(
  easeSpec: Record<string, unknown>,
  dimensions: number,
): AeKeyframeEaseInstance[] {
  var speed = typeof easeSpec.speed === "number" ? easeSpec.speed : 0;
  var influence = typeof easeSpec.influence === "number" ? easeSpec.influence : 33.33;
  var out: AeKeyframeEaseInstance[] = [];
  for (var i = 0; i < dimensions; i += 1) {
    out.push(new KeyframeEase(speed, influence));
  }
  return out;
}

function defaultEaseArray(dimensions: number): AeKeyframeEaseInstance[] {
  var out: AeKeyframeEaseInstance[] = [];
  for (var i = 0; i < dimensions; i += 1) {
    out.push(new KeyframeEase(0, 33.33));
  }
  return out;
}

export function handleCreateComp(params: Record<string, unknown>): Record<string, unknown> {
  var method = "ae.create_comp";
  var project = requireProject();
  var name = typeof params.name === "string" ? params.name : "";
  if (name.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Composition name is required");
  }
  var width = typeof params.width === "number" ? params.width : 1920;
  var height = typeof params.height === "number" ? params.height : 1080;
  var frameRate = typeof params.frameRate === "number" ? params.frameRate : 30;
  var duration = typeof params.duration === "number" ? params.duration : 10;
  var pixelAspect = typeof params.pixelAspect === "number" ? params.pixelAspect : 1;
  var openInViewer = params.openInViewer !== false;

  app.beginUndoGroup("Pulse: " + method);
  try {
    var comp = project.items.addComp(name, width, height, pixelAspect, duration, frameRate);
    if (openInViewer && typeof comp.openInViewer === "function") {
      comp.openInViewer();
    }
    return {
      comp: summarizeComp(comp),
    };
  } finally {
    app.endUndoGroup();
  }
}

export function handleAddLayer(params: Record<string, unknown>): Record<string, unknown> {
  var method = "ae.add_layer";
  var comp = resolveComp(params as CompSelector);
  var kind = typeof params.kind === "string" ? params.kind : "";
  var name = typeof params.name === "string" ? params.name : "";
  if (name.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Layer name is required");
  }
  var duration = typeof params.duration === "number" ? params.duration : comp.duration;
  var pixelAspect =
    typeof comp.pixelAspect === "number" && comp.pixelAspect > 0 ? comp.pixelAspect : 1;

  app.beginUndoGroup("Pulse: " + method);
  try {
    var layer: AeLayer;
    if (kind === "solid") {
      var color = isArray(params.color) ? (params.color as number[]) : [0.5, 0.5, 0.5];
      layer = comp.layers.addSolid(color, name, comp.width, comp.height, pixelAspect, duration);
    } else if (kind === "text") {
      var textVal = typeof params.text === "string" ? params.text : name;
      layer = comp.layers.addText(textVal);
      layer.name = name;
    } else if (kind === "shape") {
      layer = comp.layers.addShape();
      layer.name = name;
    } else if (kind === "null") {
      layer = comp.layers.addNull(duration);
      layer.name = name;
    } else if (kind === "adjustment") {
      layer = comp.layers.addSolid([1, 1, 1], name, comp.width, comp.height, pixelAspect, duration);
      layer.adjustmentLayer = true;
    } else {
      throw makeHostError("ERR_INVALID_PARAMS", "Unsupported layer kind: " + kind);
    }

    return {
      compName: comp.name,
      layer: summarizeLayer(layer),
    };
  } finally {
    app.endUndoGroup();
  }
}

export function handleApplyEffect(params: Record<string, unknown>): Record<string, unknown> {
  var method = "ae.apply_effect";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);
  var targetMatchName = resolveEffectMatchName(params);

  app.beginUndoGroup("Pulse: " + method);
  try {
    var effectsParade = layer.property("ADBE Effect Parade") as AePropertyGroup | null;
    if (!effectsParade) {
      throw makeHostError("ERR_HOST_EXECUTION", "Target layer does not support effects");
    }
    if (
      typeof effectsParade.canAddProperty === "function" &&
      !effectsParade.canAddProperty(targetMatchName)
    ) {
      throw makeHostError("ERR_HOST_EXECUTION", "Cannot add effect: " + targetMatchName);
    }
    var applied = effectsParade.addProperty(targetMatchName);
    return {
      compName: comp.name,
      layerIndex: layer.index,
      effectName: String(applied.name || targetMatchName),
      effectMatchName: String(applied.matchName || targetMatchName),
      effectIndex: applied.propertyIndex,
    };
  } finally {
    app.endUndoGroup();
  }
}

export function handleSetProperty(params: Record<string, unknown>): Record<string, unknown> {
  var method = "ae.set_property";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);
  var pathRaw = params.propertyPath;
  if (!isArray(pathRaw) || pathRaw.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "propertyPath must be a non-empty array");
  }

  var current: AePropertyBase | AeLayer | null = layer;
  var normalizedPath: string[] = [];
  for (var i = 0; i < pathRaw.length; i += 1) {
    var segment = pathRaw[i];
    if (typeof segment !== "string" || segment.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "propertyPath segment must be a non-empty string");
    }
    normalizedPath.push(segment);
    if (!current) {
      throw makeHostError("ERR_HOST_EXECUTION", "Property segment not found: " + segment);
    }
    current = current.property(segment);
  }

  if (!current || (current as AePropertyBase).propertyType !== PropertyType.PROPERTY) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Target path does not resolve to a writable property",
    );
  }
  var prop = current as AeProperty;

  app.beginUndoGroup("Pulse: " + method);
  try {
    var valueSet = false;
    var keyframesSet = 0;
    var expressionSet = false;

    if (Object.prototype.hasOwnProperty.call(params, "value") && params.value !== undefined) {
      if (prop.numKeys > 0) {
        prop.setValueAtTime(comp.time, params.value);
      } else {
        prop.setValue(params.value);
      }
      valueSet = true;
    }

    if (isArray(params.keyframes)) {
      var fallbackDims = easeDimensionCount(prop.propertyValueType);
      for (var k = 0; k < params.keyframes.length; k += 1) {
        var kf = params.keyframes[k] as Record<string, unknown> | undefined;
        if (!kf || typeof kf.time !== "number") {
          throw makeHostError("ERR_INVALID_PARAMS", "Invalid keyframe entry");
        }
        prop.setValueAtTime(kf.time, kf.value);
        var keyIndex = prop.nearestKeyIndex(kf.time);
        var hasEaseIn = kf.easeIn && typeof kf.easeIn === "object";
        var hasEaseOut = kf.easeOut && typeof kf.easeOut === "object";
        if (hasEaseIn || hasEaseOut) {
          var existingIn: AeKeyframeEaseInstance[] | null = null;
          if (typeof prop.keyInTemporalEase === "function") {
            try {
              var queriedIn = prop.keyInTemporalEase(keyIndex);
              if (isArray(queriedIn) && queriedIn.length > 0) {
                existingIn = queriedIn;
              }
            } catch (err) {
              void err;
            }
          }
          var dims = existingIn ? existingIn.length : fallbackDims;
          var inEase = hasEaseIn
            ? buildEaseArray(kf.easeIn as Record<string, unknown>, dims)
            : existingIn
              ? existingIn
              : defaultEaseArray(dims);
          var outEase = hasEaseOut
            ? buildEaseArray(kf.easeOut as Record<string, unknown>, dims)
            : typeof prop.keyOutTemporalEase === "function"
              ? prop.keyOutTemporalEase(keyIndex)
              : defaultEaseArray(dims);
          prop.setTemporalEaseAtKey(keyIndex, inEase, outEase);
        }
        keyframesSet += 1;
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(params, "expression") &&
      params.expression !== undefined
    ) {
      if (prop.canSetExpression === false) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property does not support expressions");
      }
      if (params.expression === null || params.expression === "") {
        prop.expression = "";
        prop.expressionEnabled = false;
      } else if (typeof params.expression === "string") {
        prop.expression = params.expression;
        prop.expressionEnabled = true;
      } else {
        throw makeHostError("ERR_INVALID_PARAMS", "expression must be a string or null");
      }
      expressionSet = true;
    }

    return {
      compName: comp.name,
      layerIndex: layer.index,
      propertyPath: normalizedPath,
      applied: {
        valueSet: valueSet,
        keyframesSet: keyframesSet,
        expressionSet: expressionSet,
      },
    };
  } finally {
    app.endUndoGroup();
  }
}

/**
 * Invokes After Effects native Undo command (16).
 * Intentionally NOT wrapped in beginUndoGroup/endUndoGroup because nesting
 * Undo inside an open undo group interferes with AE's undo stack.
 */
export function handleUndoLast(): Record<string, unknown> {
  app.executeCommand(16);
  return {
    undone: true,
    message: "Executed Undo command (16)",
  };
}
