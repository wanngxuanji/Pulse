/* eslint-disable no-var */
import {
  isArray,
  makeHostError,
  resolveComp,
  resolveLayer,
  type CompSelector,
  type LayerSelector,
} from "./introspect";
import { type UndoGroupOptions } from "./pro-motion";

export interface LayoutRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  centerX: number;
  centerY: number;
}

interface PositionShiftResult {
  deltaPosition: [number, number];
  keyframesUpdated: number;
}

var MAX_PARENT_DEPTH = 32;
var SINGULAR_DET_EPS = 1e-9;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && isFinite(value);
}

function buildRect(left: number, top: number, width: number, height: number): LayoutRect {
  var safeWidth = width < 0 ? 0 : width;
  var safeHeight = height < 0 ? 0 : height;
  return {
    left: left,
    top: top,
    width: safeWidth,
    height: safeHeight,
    right: left + safeWidth,
    bottom: top + safeHeight,
    centerX: left + safeWidth / 2,
    centerY: top + safeHeight / 2,
  };
}

function resolveEvalTime(comp: AeCompItem, params: Record<string, unknown>): number {
  if (isFiniteNumber(params.time)) {
    return params.time;
  }
  if (isFiniteNumber(comp.time)) {
    return comp.time;
  }
  return 0;
}

function resolveTargetLayers(comp: AeCompItem, params: Record<string, unknown>): AeLayer[] {
  var numLayers = isFiniteNumber(comp.numLayers) ? comp.numLayers : 0;

  if (isArray(params.layerIndices) && params.layerIndices.length > 0) {
    var outByIndices: AeLayer[] = [];
    var seen: Record<string, boolean> = {};
    for (var i = 0; i < params.layerIndices.length; i += 1) {
      var rawIdx = params.layerIndices[i];
      if (
        typeof rawIdx !== "number" ||
        !isFinite(rawIdx) ||
        Math.floor(rawIdx) !== rawIdx ||
        rawIdx < 1 ||
        rawIdx > numLayers
      ) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "Layer index out of range (1.." + String(numLayers) + "): " + String(rawIdx),
        );
      }
      var key = String(rawIdx);
      if (!Object.prototype.hasOwnProperty.call(seen, key)) {
        seen[key] = true;
        outByIndices.push(comp.layer(rawIdx));
      }
    }
    return outByIndices;
  }

  var hasSingleIndex = typeof params.layerIndex === "number" && isFinite(params.layerIndex);
  var hasSingleName = typeof params.layerName === "string" && params.layerName.length > 0;
  if (hasSingleIndex || hasSingleName) {
    return [resolveLayer(comp, params as LayerSelector)];
  }

  try {
    if (comp.selectedLayers && comp.selectedLayers.length > 0) {
      var selectedCopy: AeLayer[] = [];
      for (var s = 0; s < comp.selectedLayers.length; s += 1) {
        var selLayer = comp.selectedLayers[s];
        if (selLayer) {
          selectedCopy.push(selLayer);
        }
      }
      if (selectedCopy.length > 0) {
        return selectedCopy;
      }
    }
  } catch (err) {
    void err;
  }

  throw makeHostError("ERR_HOST_EXECUTION", "No target layers specified and no layers selected");
}

function readLocalRect(
  layer: AeLayer,
  time: number,
  includeExtents: boolean,
  warnings: string[],
): LayoutRect {
  if (typeof layer.sourceRectAtTime === "function") {
    try {
      var rect = layer.sourceRectAtTime(time, includeExtents);
      if (
        rect &&
        isFiniteNumber(rect.left) &&
        isFiniteNumber(rect.top) &&
        isFiniteNumber(rect.width) &&
        isFiniteNumber(rect.height)
      ) {
        return buildRect(rect.left, rect.top, rect.width, rect.height);
      }
    } catch (err) {
      void err;
    }
  }

  try {
    var src = layer.source;
    if (src && isFiniteNumber(src.width) && isFiniteNumber(src.height)) {
      if (src.width > 0 && src.height > 0) {
        return buildRect(0, 0, src.width, src.height);
      }
    }
  } catch (srcErr) {
    void srcErr;
  }

  warnings.push(
    "Layer '" +
      String(layer.name || "") +
      "' (#" +
      String(layer.index) +
      ") has no sourceRectAtTime or positive source dimensions; fell back to zero-size origin rect",
  );
  return buildRect(0, 0, 0, 0);
}

function getTransformGroup(layer: AeLayer): AePropertyGroup {
  var group = layer.property("ADBE Transform Group") as AePropertyGroup | null;
  if (!group) {
    group = layer.property("Transform") as AePropertyGroup | null;
  }
  if (!group) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Layer '" + String(layer.name || "") + "' (#" + String(layer.index) + ") has no Transform",
    );
  }
  return group;
}

function readPropValueAtTime(prop: AeProperty, time: number): unknown {
  if (typeof prop.valueAtTime === "function") {
    try {
      return prop.valueAtTime(time, false);
    } catch (err) {
      void err;
    }
  }
  return prop.value;
}

function readVec2FromValue(value: unknown, fallbackX: number, fallbackY: number): [number, number] {
  if (isArray(value) && value.length >= 2) {
    var x = isFiniteNumber(value[0]) ? value[0] : fallbackX;
    var y = isFiniteNumber(value[1]) ? value[1] : fallbackY;
    return [x, y];
  }
  return [fallbackX, fallbackY];
}

function readAnchorAtTime(transform: AePropertyGroup, time: number): [number, number] {
  var prop = transform.property("ADBE Anchor Point") as AeProperty | null;
  if (!prop) {
    return [0, 0];
  }
  return readVec2FromValue(readPropValueAtTime(prop, time), 0, 0);
}

function readPositionAtTime(transform: AePropertyGroup, time: number): [number, number] {
  var posProp = transform.property("ADBE Position") as AeProperty | null;
  if (!posProp) {
    return [0, 0];
  }
  if (posProp.dimensionsSeparated === true) {
    var posXProp = transform.property("ADBE Position_0") as AeProperty | null;
    var posYProp = transform.property("ADBE Position_1") as AeProperty | null;
    var px = 0;
    var py = 0;
    if (posXProp) {
      var rawX = readPropValueAtTime(posXProp, time);
      if (isFiniteNumber(rawX)) {
        px = rawX;
      }
    }
    if (posYProp) {
      var rawY = readPropValueAtTime(posYProp, time);
      if (isFiniteNumber(rawY)) {
        py = rawY;
      }
    }
    return [px, py];
  }
  return readVec2FromValue(readPropValueAtTime(posProp, time), 0, 0);
}

function readScaleAtTime(transform: AePropertyGroup, time: number): [number, number] {
  var scaleProp = transform.property("ADBE Scale") as AeProperty | null;
  if (!scaleProp) {
    return [100, 100];
  }
  return readVec2FromValue(readPropValueAtTime(scaleProp, time), 100, 100);
}

function readRotationAtTime(transform: AePropertyGroup, time: number): number {
  var rotProp = transform.property("ADBE Rotate Z") as AeProperty | null;
  if (!rotProp) {
    rotProp = transform.property("ADBE Rotation") as AeProperty | null;
  }
  if (!rotProp) {
    rotProp = transform.property("Rotation") as AeProperty | null;
  }
  if (!rotProp) {
    return 0;
  }
  var val = readPropValueAtTime(rotProp, time);
  if (isFiniteNumber(val)) {
    return val;
  }
  return 0;
}

function getLayer2DMatrix(layer: AeLayer, time: number): number[] {
  var transform = layer.property("ADBE Transform Group") as AePropertyGroup | null;
  if (!transform) {
    transform = layer.property("Transform") as AePropertyGroup | null;
  }
  if (!transform) {
    return [1, 0, 0, 1, 0, 0];
  }

  var anchor = readAnchorAtTime(transform, time);
  var pos = readPositionAtTime(transform, time);
  var scale = readScaleAtTime(transform, time);
  var rot = readRotationAtTime(transform, time);

  var rad = (rot * Math.PI) / 180;
  var cos = Math.cos(rad);
  var sin = Math.sin(rad);
  var sx = scale[0] / 100;
  var sy = scale[1] / 100;

  var a = sx * cos;
  var b = sx * sin;
  var c = -sy * sin;
  var d = sy * cos;
  var tx = pos[0] - (a * anchor[0] + c * anchor[1]);
  var ty = pos[1] - (b * anchor[0] + d * anchor[1]);

  return [a, b, c, d, tx, ty];
}

function multiplyAffine(m1: number[], m2: number[]): number[] {
  var a = m1[0]! * m2[0]! + m1[2]! * m2[1]!;
  var b = m1[1]! * m2[0]! + m1[3]! * m2[1]!;
  var c = m1[0]! * m2[2]! + m1[2]! * m2[3]!;
  var d = m1[1]! * m2[2]! + m1[3]! * m2[3]!;
  var tx = m1[0]! * m2[4]! + m1[2]! * m2[5]! + m1[4]!;
  var ty = m1[1]! * m2[4]! + m1[3]! * m2[5]! + m1[5]!;
  return [a, b, c, d, tx, ty];
}

function getParentChain(layer: AeLayer): AeLayer[] {
  var chain: AeLayer[] = [];
  var visited: Record<string, boolean> = {};
  if (isFiniteNumber(layer.index)) {
    visited[String(layer.index)] = true;
  }

  var current: AeLayer | null = null;
  try {
    current = layer.parent;
  } catch (err) {
    void err;
    current = null;
  }

  var depth = 0;
  while (current && depth < MAX_PARENT_DEPTH) {
    if (isFiniteNumber(current.index)) {
      var idxKey = String(current.index);
      if (Object.prototype.hasOwnProperty.call(visited, idxKey)) {
        break;
      }
      visited[idxKey] = true;
    }
    chain.push(current);
    depth += 1;
    try {
      current = current.parent;
    } catch (nextErr) {
      void nextErr;
      current = null;
    }
  }
  return chain;
}

function getParentToCompMatrix(layer: AeLayer, time: number): number[] {
  var chain = getParentChain(layer);
  var mat: number[] = [1, 0, 0, 1, 0, 0];
  for (var i = chain.length - 1; i >= 0; i -= 1) {
    mat = multiplyAffine(mat, getLayer2DMatrix(chain[i]!, time));
  }
  return mat;
}

function getLayerToCompMatrix(layer: AeLayer, time: number): number[] {
  var parentMat = getParentToCompMatrix(layer, time);
  var localMat = getLayer2DMatrix(layer, time);
  return multiplyAffine(parentMat, localMat);
}

function applyAffinePoint(mat: number[], x: number, y: number): [number, number] {
  var nx = mat[0]! * x + mat[2]! * y + mat[4]!;
  var ny = mat[1]! * x + mat[3]! * y + mat[5]!;
  return [nx, ny];
}

export function computeLayerCompBounds(
  layer: AeLayer,
  time: number,
  includeExtents: boolean,
  warnings: string[],
): { localRect: LayoutRect; compBounds: LayoutRect } {
  var localRect = readLocalRect(layer, time, includeExtents, warnings);
  var mat = getLayerToCompMatrix(layer, time);

  var p0 = applyAffinePoint(mat, localRect.left, localRect.top);
  var p1 = applyAffinePoint(mat, localRect.right, localRect.top);
  var p2 = applyAffinePoint(mat, localRect.right, localRect.bottom);
  var p3 = applyAffinePoint(mat, localRect.left, localRect.bottom);

  var minX = Math.min(Math.min(p0[0], p1[0]), Math.min(p2[0], p3[0]));
  var maxX = Math.max(Math.max(p0[0], p1[0]), Math.max(p2[0], p3[0]));
  var minY = Math.min(Math.min(p0[1], p1[1]), Math.min(p2[1], p3[1]));
  var maxY = Math.max(Math.max(p0[1], p1[1]), Math.max(p2[1], p3[1]));

  return {
    localRect: localRect,
    compBounds: buildRect(minX, minY, maxX - minX, maxY - minY),
  };
}

function convertCompDeltaToParentLocal(
  layer: AeLayer,
  compDx: number,
  compDy: number,
  time: number,
): [number, number] {
  var hasParent = false;
  try {
    hasParent = layer.parent !== null && typeof layer.parent !== "undefined";
  } catch (err) {
    void err;
    hasParent = false;
  }
  if (!hasParent) {
    return [compDx, compDy];
  }

  var pm = getParentToCompMatrix(layer, time);
  var a = pm[0]!;
  var b = pm[1]!;
  var c = pm[2]!;
  var d = pm[3]!;
  var det = a * d - b * c;
  if (!isFinite(det) || Math.abs(det) < SINGULAR_DET_EPS) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Cannot invert singular parent transform matrix for layer '" +
        String(layer.name || "") +
        "' (#" +
        String(layer.index) +
        ") (parent scale is zero)",
    );
  }

  var localDx = (d * compDx - c * compDy) / det;
  var localDy = (-b * compDx + a * compDy) / det;
  if (!isFinite(localDx) || !isFinite(localDy)) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Non-finite parent-local delta computed for layer '" +
        String(layer.name || "") +
        "' (#" +
        String(layer.index) +
        ")",
    );
  }
  return [localDx, localDy];
}

function anchorPresetFactors(preset: string): [number, number] {
  var fx = 0.5;
  var fy = 0.5;

  if (preset === "top_left" || preset === "middle_left" || preset === "bottom_left") {
    fx = 0;
  } else if (preset === "top_right" || preset === "middle_right" || preset === "bottom_right") {
    fx = 1;
  }

  if (preset === "top_left" || preset === "top_center" || preset === "top_right") {
    fy = 0;
  } else if (preset === "bottom_left" || preset === "bottom_center" || preset === "bottom_right") {
    fy = 1;
  }

  return [fx, fy];
}

function anchorPresetToCoords(rect: LayoutRect, preset: string): [number, number] {
  var factors = anchorPresetFactors(preset);
  return [rect.left + rect.width * factors[0], rect.top + rect.height * factors[1]];
}

function readKeyTimeSafe(prop: AeProperty, keyIndex: number, fallbackTime: number): number {
  if (typeof prop.keyTime === "function") {
    var kt = prop.keyTime(keyIndex);
    if (isFiniteNumber(kt)) {
      return kt;
    }
  }
  return fallbackTime;
}

function readKeyValueSafe(prop: AeProperty, keyIndex: number, keyTime: number): unknown {
  if (typeof prop.keyValue === "function") {
    try {
      return prop.keyValue(keyIndex);
    } catch (err) {
      void err;
    }
  }
  return readPropValueAtTime(prop, keyTime);
}

function writeKeyValueSafe(
  prop: AeProperty,
  keyIndex: number,
  keyTime: number,
  newValue: unknown,
): void {
  if (typeof prop.setValueAtKey === "function") {
    prop.setValueAtKey(keyIndex, newValue);
    return;
  }
  prop.setValueAtTime(keyTime, newValue);
}

function readNumberSafe(value: unknown, fallback: number): number {
  if (isFiniteNumber(value)) {
    return value;
  }
  return fallback;
}

function buildUpdatedVec(baseVal: unknown, nextX: number, nextY: number): number[] {
  if (isArray(baseVal) && baseVal.length >= 3) {
    var z = readNumberSafe(baseVal[2], 0);
    return [nextX, nextY, z];
  }
  return [nextX, nextY];
}

function shiftLayerPosition(
  layer: AeLayer,
  deltaAtTime: (t: number) => [number, number],
  evalTime: number,
): PositionShiftResult {
  var transform = getTransformGroup(layer);
  var posProp = transform.property("ADBE Position") as AeProperty | null;
  if (!posProp) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Layer '" + String(layer.name || "") + "' (#" + String(layer.index) + ") has no Position",
    );
  }

  var evalDelta = deltaAtTime(evalTime);
  var keyframesUpdated = 0;

  if (posProp.dimensionsSeparated === true) {
    var posXProp = transform.property("ADBE Position_0") as AeProperty | null;
    var posYProp = transform.property("ADBE Position_1") as AeProperty | null;
    if (!posXProp || !posYProp) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Layer '" +
          String(layer.name || "") +
          "' (#" +
          String(layer.index) +
          ") has separated Position dimensions but missing ADBE Position_0/Position_1",
      );
    }

    var xNumKeys = isFiniteNumber(posXProp.numKeys) ? posXProp.numKeys : 0;
    if (xNumKeys > 0) {
      for (var kx = 1; kx <= xNumKeys; kx += 1) {
        var tx = readKeyTimeSafe(posXProp, kx, evalTime);
        var vx = readNumberSafe(readKeyValueSafe(posXProp, kx, tx), 0);
        var dxAtTk = deltaAtTime(tx);
        writeKeyValueSafe(posXProp, kx, tx, vx + dxAtTk[0]);
        keyframesUpdated += 1;
      }
    } else {
      var staticX = readNumberSafe(posXProp.value, 0);
      posXProp.setValue(staticX + evalDelta[0]);
    }

    var yNumKeys = isFiniteNumber(posYProp.numKeys) ? posYProp.numKeys : 0;
    if (yNumKeys > 0) {
      for (var ky = 1; ky <= yNumKeys; ky += 1) {
        var ty = readKeyTimeSafe(posYProp, ky, evalTime);
        var vy = readNumberSafe(readKeyValueSafe(posYProp, ky, ty), 0);
        var dyAtTk = deltaAtTime(ty);
        writeKeyValueSafe(posYProp, ky, ty, vy + dyAtTk[1]);
        keyframesUpdated += 1;
      }
    } else {
      var staticY = readNumberSafe(posYProp.value, 0);
      posYProp.setValue(staticY + evalDelta[1]);
    }

    return {
      deltaPosition: evalDelta,
      keyframesUpdated: keyframesUpdated,
    };
  }

  var posNumKeys = isFiniteNumber(posProp.numKeys) ? posProp.numKeys : 0;
  if (posNumKeys > 0) {
    for (var k = 1; k <= posNumKeys; k += 1) {
      var tk = readKeyTimeSafe(posProp, k, evalTime);
      var kv = readKeyValueSafe(posProp, k, tk);
      var kv2 = readVec2FromValue(kv, 0, 0);
      var dAtTk = deltaAtTime(tk);
      writeKeyValueSafe(posProp, k, tk, buildUpdatedVec(kv, kv2[0] + dAtTk[0], kv2[1] + dAtTk[1]));
      keyframesUpdated += 1;
    }
  } else {
    var staticVal = posProp.value;
    var staticVec = readVec2FromValue(staticVal, 0, 0);
    posProp.setValue(
      buildUpdatedVec(staticVal, staticVec[0] + evalDelta[0], staticVec[1] + evalDelta[1]),
    );
  }

  return {
    deltaPosition: evalDelta,
    keyframesUpdated: keyframesUpdated,
  };
}

function transformLayerPositionAndScaleForResize(
  layer: AeLayer,
  anchorOldX: number,
  anchorOldY: number,
  anchorNewX: number,
  anchorNewY: number,
  scaleFactor: number,
  evalTime: number,
): PositionShiftResult {
  var transform = getTransformGroup(layer);
  var posProp = transform.property("ADBE Position") as AeProperty | null;
  if (!posProp) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Layer '" + String(layer.name || "") + "' (#" + String(layer.index) + ") has no Position",
    );
  }

  var oldPosAtEval = readPositionAtTime(transform, evalTime);
  var newEvalX = anchorNewX + (oldPosAtEval[0] - anchorOldX) * scaleFactor;
  var newEvalY = anchorNewY + (oldPosAtEval[1] - anchorOldY) * scaleFactor;
  var evalDelta: [number, number] = [newEvalX - oldPosAtEval[0], newEvalY - oldPosAtEval[1]];
  var keyframesUpdated = 0;

  if (posProp.dimensionsSeparated === true) {
    var posXProp = transform.property("ADBE Position_0") as AeProperty | null;
    var posYProp = transform.property("ADBE Position_1") as AeProperty | null;
    if (!posXProp || !posYProp) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Layer '" +
          String(layer.name || "") +
          "' (#" +
          String(layer.index) +
          ") has separated Position dimensions but missing ADBE Position_0/Position_1",
      );
    }

    var xNumKeys = isFiniteNumber(posXProp.numKeys) ? posXProp.numKeys : 0;
    if (xNumKeys > 0) {
      for (var kx = 1; kx <= xNumKeys; kx += 1) {
        var tx = readKeyTimeSafe(posXProp, kx, evalTime);
        var vx = readNumberSafe(readKeyValueSafe(posXProp, kx, tx), 0);
        writeKeyValueSafe(posXProp, kx, tx, anchorNewX + (vx - anchorOldX) * scaleFactor);
        keyframesUpdated += 1;
      }
    } else {
      var sxStatic = readNumberSafe(posXProp.value, 0);
      posXProp.setValue(anchorNewX + (sxStatic - anchorOldX) * scaleFactor);
    }

    var yNumKeys = isFiniteNumber(posYProp.numKeys) ? posYProp.numKeys : 0;
    if (yNumKeys > 0) {
      for (var ky = 1; ky <= yNumKeys; ky += 1) {
        var ty = readKeyTimeSafe(posYProp, ky, evalTime);
        var vy = readNumberSafe(readKeyValueSafe(posYProp, ky, ty), 0);
        writeKeyValueSafe(posYProp, ky, ty, anchorNewY + (vy - anchorOldY) * scaleFactor);
        keyframesUpdated += 1;
      }
    } else {
      var syStatic = readNumberSafe(posYProp.value, 0);
      posYProp.setValue(anchorNewY + (syStatic - anchorOldY) * scaleFactor);
    }
  } else {
    var posNumKeys = isFiniteNumber(posProp.numKeys) ? posProp.numKeys : 0;
    if (posNumKeys > 0) {
      for (var kp = 1; kp <= posNumKeys; kp += 1) {
        var tp = readKeyTimeSafe(posProp, kp, evalTime);
        var kv = readKeyValueSafe(posProp, kp, tp);
        var kv2 = readVec2FromValue(kv, 0, 0);
        var nx = anchorNewX + (kv2[0] - anchorOldX) * scaleFactor;
        var ny = anchorNewY + (kv2[1] - anchorOldY) * scaleFactor;
        writeKeyValueSafe(posProp, kp, tp, buildUpdatedVec(kv, nx, ny));
        keyframesUpdated += 1;
      }
    } else {
      var staticVal = posProp.value;
      var staticVec = readVec2FromValue(staticVal, 0, 0);
      var snx = anchorNewX + (staticVec[0] - anchorOldX) * scaleFactor;
      var sny = anchorNewY + (staticVec[1] - anchorOldY) * scaleFactor;
      posProp.setValue(buildUpdatedVec(staticVal, snx, sny));
    }
  }

  var scaleProp = transform.property("ADBE Scale") as AeProperty | null;
  if (scaleProp) {
    var scaleNumKeys = isFiniteNumber(scaleProp.numKeys) ? scaleProp.numKeys : 0;
    if (scaleNumKeys > 0) {
      for (var ks = 1; ks <= scaleNumKeys; ks += 1) {
        var ts = readKeyTimeSafe(scaleProp, ks, evalTime);
        var sv = readKeyValueSafe(scaleProp, ks, ts);
        var sv2 = readVec2FromValue(sv, 100, 100);
        writeKeyValueSafe(
          scaleProp,
          ks,
          ts,
          buildUpdatedVec(sv, sv2[0] * scaleFactor, sv2[1] * scaleFactor),
        );
        keyframesUpdated += 1;
      }
    } else {
      var staticScale = scaleProp.value;
      var staticScale2 = readVec2FromValue(staticScale, 100, 100);
      scaleProp.setValue(
        buildUpdatedVec(staticScale, staticScale2[0] * scaleFactor, staticScale2[1] * scaleFactor),
      );
    }
  }

  return {
    deltaPosition: evalDelta,
    keyframesUpdated: keyframesUpdated,
  };
}

function handleGetBounds(
  comp: AeCompItem,
  params: Record<string, unknown>,
  evalTime: number,
): Record<string, unknown> {
  var targetLayers = resolveTargetLayers(comp, params);
  var includeExtents = params.includeExtents !== false;
  var warnings: string[] = [];
  var bounds: Array<Record<string, unknown>> = [];

  for (var i = 0; i < targetLayers.length; i += 1) {
    var layer = targetLayers[i]!;
    var computed = computeLayerCompBounds(layer, evalTime, includeExtents, warnings);
    bounds.push({
      layerIndex: layer.index,
      layerName: String(layer.name || ""),
      time: evalTime,
      localRect: computed.localRect,
      compBounds: computed.compBounds,
    });
  }

  return {
    action: "get_bounds",
    compName: comp.name,
    compWidth: comp.width,
    compHeight: comp.height,
    time: evalTime,
    bounds: bounds,
    updatedLayers: [],
    warnings: warnings,
  };
}

function handleSetAnchor(
  comp: AeCompItem,
  params: Record<string, unknown>,
  evalTime: number,
  manageUndo: boolean,
): Record<string, unknown> {
  var targetLayers = resolveTargetLayers(comp, params);
  var includeExtents = params.includeExtents !== false;
  var preserveVisualPosition = params.preserveVisualPosition !== false;
  var preset = typeof params.anchorPreset === "string" ? params.anchorPreset : "center";

  var explicitAnchor: [number, number] | null = null;
  if (isArray(params.anchorPoint) && params.anchorPoint.length === 2) {
    if (isFiniteNumber(params.anchorPoint[0]) && isFiniteNumber(params.anchorPoint[1])) {
      explicitAnchor = [params.anchorPoint[0], params.anchorPoint[1]];
    }
  }

  // Review Focus #3: Pre-validate ALL target layers before opening undo group or mutating
  var anchorProps: AeProperty[] = [];
  var transforms: AePropertyGroup[] = [];
  for (var v = 0; v < targetLayers.length; v += 1) {
    var vLayer = targetLayers[v]!;
    var vTransform = getTransformGroup(vLayer);
    var vAnchor = vTransform.property("ADBE Anchor Point") as AeProperty | null;
    if (!vAnchor) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Layer '" +
          String(vLayer.name || "") +
          "' (#" +
          String(vLayer.index) +
          ") has no Anchor Point property",
      );
    }
    if (isFiniteNumber(vAnchor.numKeys) && vAnchor.numKeys > 0) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Cannot set_anchor on layer '" +
          String(vLayer.name || "") +
          "' (#" +
          String(vLayer.index) +
          ") because Anchor Point already has " +
          String(vAnchor.numKeys) +
          " keyframes",
      );
    }
    transforms.push(vTransform);
    anchorProps.push(vAnchor);
  }

  var warnings: string[] = [];
  var updatedLayers: Array<Record<string, unknown>> = [];

  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.layout");
  }
  try {
    for (var i = 0; i < targetLayers.length; i += 1) {
      var layer = targetLayers[i]!;
      var transform = transforms[i]!;
      var anchorProp = anchorProps[i]!;

      var newAnchor: [number, number];
      if (explicitAnchor) {
        newAnchor = [explicitAnchor[0], explicitAnchor[1]];
      } else {
        var localRect = readLocalRect(layer, evalTime, includeExtents, warnings);
        newAnchor = anchorPresetToCoords(localRect, preset);
      }

      var oldAnchorVal = anchorProp.value;
      var oldAnchor2 = readVec2FromValue(oldAnchorVal, 0, 0);
      var dax = newAnchor[0] - oldAnchor2[0];
      var day = newAnchor[1] - oldAnchor2[1];

      anchorProp.setValue(buildUpdatedVec(oldAnchorVal, newAnchor[0], newAnchor[1]));

      if (preserveVisualPosition) {
        var shiftRes = shiftLayerPosition(
          layer,
          (function (tGroup: AePropertyGroup, deltaAx: number, deltaAy: number) {
            return function (t: number): [number, number] {
              var sc = readScaleAtTime(tGroup, t);
              var rotDeg = readRotationAtTime(tGroup, t);
              var rad = (rotDeg * Math.PI) / 180;
              var cos = Math.cos(rad);
              var sin = Math.sin(rad);
              var sx = sc[0] / 100;
              var sy = sc[1] / 100;
              var dx = sx * cos * deltaAx - sy * sin * deltaAy;
              var dy = sx * sin * deltaAx + sy * cos * deltaAy;
              return [dx, dy];
            };
          })(transform, dax, day),
          evalTime,
        );
        updatedLayers.push({
          layerIndex: layer.index,
          layerName: String(layer.name || ""),
          anchorPoint: [newAnchor[0], newAnchor[1]],
          deltaPosition: shiftRes.deltaPosition,
          keyframesUpdated: shiftRes.keyframesUpdated,
        });
      } else {
        updatedLayers.push({
          layerIndex: layer.index,
          layerName: String(layer.name || ""),
          anchorPoint: [newAnchor[0], newAnchor[1]],
          deltaPosition: [0, 0],
          keyframesUpdated: 0,
        });
      }
    }
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }

  return {
    action: "set_anchor",
    compName: comp.name,
    compWidth: comp.width,
    compHeight: comp.height,
    time: evalTime,
    updatedLayers: updatedLayers,
    warnings: warnings,
  };
}

function resolveReferenceBox(
  comp: AeCompItem,
  reference: string,
  layerBoundsList: LayoutRect[],
): LayoutRect {
  if (reference === "safe_action") {
    return buildRect(comp.width * 0.05, comp.height * 0.05, comp.width * 0.9, comp.height * 0.9);
  }
  if (reference === "safe_title") {
    return buildRect(comp.width * 0.1, comp.height * 0.1, comp.width * 0.8, comp.height * 0.8);
  }
  if (reference === "selection" && layerBoundsList.length > 0) {
    var first = layerBoundsList[0]!;
    var minX = first.left;
    var maxX = first.right;
    var minY = first.top;
    var maxY = first.bottom;
    for (var i = 1; i < layerBoundsList.length; i += 1) {
      var b = layerBoundsList[i]!;
      if (b.left < minX) minX = b.left;
      if (b.right > maxX) maxX = b.right;
      if (b.top < minY) minY = b.top;
      if (b.bottom > maxY) maxY = b.bottom;
    }
    return buildRect(minX, minY, maxX - minX, maxY - minY);
  }
  return buildRect(0, 0, comp.width, comp.height);
}

function handleAlignLayers(
  comp: AeCompItem,
  params: Record<string, unknown>,
  evalTime: number,
  manageUndo: boolean,
): Record<string, unknown> {
  var align = typeof params.align === "string" ? params.align : "";
  if (
    align !== "left" &&
    align !== "center_x" &&
    align !== "right" &&
    align !== "top" &&
    align !== "center_y" &&
    align !== "bottom" &&
    align !== "center"
  ) {
    throw makeHostError("ERR_INVALID_PARAMS", "Invalid align target: " + align);
  }

  var targetLayers = resolveTargetLayers(comp, params);
  var includeExtents = params.includeExtents !== false;
  var reference = typeof params.reference === "string" ? params.reference : "comp";
  var marginPx = isFiniteNumber(params.marginPx) && params.marginPx >= 0 ? params.marginPx : 0;

  var warnings: string[] = [];
  var boundsList: LayoutRect[] = [];
  for (var i = 0; i < targetLayers.length; i += 1) {
    var computed = computeLayerCompBounds(targetLayers[i]!, evalTime, includeExtents, warnings);
    boundsList.push(computed.compBounds);
  }

  var refBox = resolveReferenceBox(comp, reference, boundsList);

  // Pre-compute and pre-validate parent matrix invertibility for ALL target layers before mutating
  var localDeltas: Array<[number, number]> = [];
  for (var j = 0; j < targetLayers.length; j += 1) {
    var b = boundsList[j]!;
    var compDx = 0;
    var compDy = 0;

    if (align === "left") {
      compDx = refBox.left + marginPx - b.left;
    } else if (align === "center_x") {
      compDx = refBox.centerX - b.centerX;
    } else if (align === "right") {
      compDx = refBox.right - marginPx - b.right;
    } else if (align === "top") {
      compDy = refBox.top + marginPx - b.top;
    } else if (align === "center_y") {
      compDy = refBox.centerY - b.centerY;
    } else if (align === "bottom") {
      compDy = refBox.bottom - marginPx - b.bottom;
    } else if (align === "center") {
      compDx = refBox.centerX - b.centerX;
      compDy = refBox.centerY - b.centerY;
    }

    localDeltas.push(convertCompDeltaToParentLocal(targetLayers[j]!, compDx, compDy, evalTime));
  }

  var updatedLayers: Array<Record<string, unknown>> = [];
  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.layout");
  }
  try {
    for (var m = 0; m < targetLayers.length; m += 1) {
      var layer = targetLayers[m]!;
      var lDelta = localDeltas[m]!;
      var isZeroAlign = Math.abs(lDelta[0]) < 1e-12 && Math.abs(lDelta[1]) < 1e-12;
      if (isZeroAlign) {
        updatedLayers.push({
          layerIndex: layer.index,
          layerName: String(layer.name || ""),
          deltaPosition: [0, 0],
          keyframesUpdated: 0,
        });
        continue;
      }
      var shiftRes = shiftLayerPosition(
        layer,
        (function (dx: number, dy: number) {
          return function (): [number, number] {
            return [dx, dy];
          };
        })(lDelta[0], lDelta[1]),
        evalTime,
      );
      updatedLayers.push({
        layerIndex: layer.index,
        layerName: String(layer.name || ""),
        deltaPosition: shiftRes.deltaPosition,
        keyframesUpdated: shiftRes.keyframesUpdated,
      });
    }
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }

  return {
    action: "align_layers",
    compName: comp.name,
    compWidth: comp.width,
    compHeight: comp.height,
    time: evalTime,
    updatedLayers: updatedLayers,
    warnings: warnings,
  };
}

function handleDistributeLayers(
  comp: AeCompItem,
  params: Record<string, unknown>,
  evalTime: number,
  manageUndo: boolean,
): Record<string, unknown> {
  var axis = typeof params.axis === "string" ? params.axis : "";
  if (axis !== "horizontal" && axis !== "vertical") {
    throw makeHostError("ERR_INVALID_PARAMS", "Invalid distribute axis: " + axis);
  }
  var mode = params.mode === "centers" ? "centers" : "gaps";
  var hasSpacing = isFiniteNumber(params.spacingPx);
  var spacingPx = hasSpacing ? (params.spacingPx as number) : 0;

  var targetLayers = resolveTargetLayers(comp, params);
  if (targetLayers.length < 2) {
    throw makeHostError("ERR_INVALID_PARAMS", "distribute_layers requires at least 2 layers");
  }
  if (!hasSpacing && targetLayers.length < 3) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "distribute_layers without spacingPx requires at least 3 layers",
    );
  }

  var includeExtents = params.includeExtents !== false;
  var warnings: string[] = [];

  var entries: Array<{ layer: AeLayer; bounds: LayoutRect; origOrder: number }> = [];
  for (var i = 0; i < targetLayers.length; i += 1) {
    var computed = computeLayerCompBounds(targetLayers[i]!, evalTime, includeExtents, warnings);
    entries.push({
      layer: targetLayers[i]!,
      bounds: computed.compBounds,
      origOrder: i,
    });
  }

  var isHorizontal = axis === "horizontal";
  entries.sort(function (a, b) {
    var ca = isHorizontal ? a.bounds.centerX : a.bounds.centerY;
    var cb = isHorizontal ? b.bounds.centerX : b.bounds.centerY;
    if (ca !== cb) {
      return ca - cb;
    }
    return a.origOrder - b.origOrder;
  });

  var n = entries.length;
  var compDeltas: Array<[number, number]> = [];
  for (var z = 0; z < n; z += 1) {
    compDeltas.push([0, 0]);
  }

  if (hasSpacing) {
    if (mode === "gaps") {
      var firstBounds = entries[0]!.bounds;
      var cursor = isHorizontal ? firstBounds.right : firstBounds.bottom;
      for (var g = 1; g < n; g += 1) {
        var bG = entries[g]!.bounds;
        var curStart = isHorizontal ? bG.left : bG.top;
        var curSize = isHorizontal ? bG.width : bG.height;
        var targetStart = cursor + spacingPx;
        var deltaG = targetStart - curStart;
        compDeltas[g] = isHorizontal ? [deltaG, 0] : [0, deltaG];
        cursor = targetStart + curSize;
      }
    } else {
      var firstCenter = isHorizontal ? entries[0]!.bounds.centerX : entries[0]!.bounds.centerY;
      for (var c = 1; c < n; c += 1) {
        var bC = entries[c]!.bounds;
        var curCenter = isHorizontal ? bC.centerX : bC.centerY;
        var targetCenter = firstCenter + c * spacingPx;
        var deltaC = targetCenter - curCenter;
        compDeltas[c] = isHorizontal ? [deltaC, 0] : [0, deltaC];
      }
    }
  } else if (mode === "gaps") {
    var firstB = entries[0]!.bounds;
    var lastB = entries[n - 1]!.bounds;
    var totalSpan = isHorizontal ? lastB.right - firstB.left : lastB.bottom - firstB.top;
    var sumSizes = 0;
    for (var s = 0; s < n; s += 1) {
      sumSizes += isHorizontal ? entries[s]!.bounds.width : entries[s]!.bounds.height;
    }
    var evenGap = (totalSpan - sumSizes) / (n - 1);
    var evenCursor = isHorizontal ? firstB.right : firstB.bottom;
    for (var e = 1; e < n - 1; e += 1) {
      var bE = entries[e]!.bounds;
      var startE = isHorizontal ? bE.left : bE.top;
      var sizeE = isHorizontal ? bE.width : bE.height;
      var targetE = evenCursor + evenGap;
      var deltaE = targetE - startE;
      compDeltas[e] = isHorizontal ? [deltaE, 0] : [0, deltaE];
      evenCursor = targetE + sizeE;
    }
  } else {
    var startCenter = isHorizontal ? entries[0]!.bounds.centerX : entries[0]!.bounds.centerY;
    var endCenter = isHorizontal ? entries[n - 1]!.bounds.centerX : entries[n - 1]!.bounds.centerY;
    var step = (endCenter - startCenter) / (n - 1);
    for (var k = 1; k < n - 1; k += 1) {
      var bK = entries[k]!.bounds;
      var centerK = isHorizontal ? bK.centerX : bK.centerY;
      var targetK = startCenter + k * step;
      var deltaK = targetK - centerK;
      compDeltas[k] = isHorizontal ? [deltaK, 0] : [0, deltaK];
    }
  }

  // Pre-validate parent matrix invertibility for all entries before mutating
  var localDeltas: Array<[number, number]> = [];
  for (var p = 0; p < n; p += 1) {
    var cd = compDeltas[p]!;
    localDeltas.push(convertCompDeltaToParentLocal(entries[p]!.layer, cd[0], cd[1], evalTime));
  }

  var updatedLayers: Array<Record<string, unknown>> = [];
  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.layout");
  }
  try {
    for (var m = 0; m < n; m += 1) {
      var layer = entries[m]!.layer;
      var ld = localDeltas[m]!;
      var isZeroDist = Math.abs(ld[0]) < 1e-12 && Math.abs(ld[1]) < 1e-12;
      if (isZeroDist) {
        updatedLayers.push({
          layerIndex: layer.index,
          layerName: String(layer.name || ""),
          deltaPosition: [0, 0],
          keyframesUpdated: 0,
        });
        continue;
      }
      var shiftRes = shiftLayerPosition(
        layer,
        (function (dx: number, dy: number) {
          return function (): [number, number] {
            return [dx, dy];
          };
        })(ld[0], ld[1]),
        evalTime,
      );
      updatedLayers.push({
        layerIndex: layer.index,
        layerName: String(layer.name || ""),
        deltaPosition: shiftRes.deltaPosition,
        keyframesUpdated: shiftRes.keyframesUpdated,
      });
    }
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }

  return {
    action: "distribute_layers",
    compName: comp.name,
    compWidth: comp.width,
    compHeight: comp.height,
    time: evalTime,
    updatedLayers: updatedLayers,
    warnings: warnings,
  };
}

function handleResizeComp(
  comp: AeCompItem,
  params: Record<string, unknown>,
  evalTime: number,
  manageUndo: boolean,
): Record<string, unknown> {
  var newW = params.width;
  var newH = params.height;
  if (
    typeof newW !== "number" ||
    !isFinite(newW) ||
    Math.floor(newW) !== newW ||
    newW <= 0 ||
    typeof newH !== "number" ||
    !isFinite(newH) ||
    Math.floor(newH) !== newH ||
    newH <= 0
  ) {
    throw makeHostError("ERR_INVALID_PARAMS", "resize_comp requires positive integer width/height");
  }

  var oldW = comp.width;
  var oldH = comp.height;
  var anchorPin = typeof params.anchorPin === "string" ? params.anchorPin : "center";
  var scaleLayers = typeof params.scaleLayers === "string" ? params.scaleLayers : "none";

  var factors = anchorPresetFactors(anchorPin);
  var anchorOldX = oldW * factors[0];
  var anchorOldY = oldH * factors[1];
  var anchorNewX = newW * factors[0];
  var anchorNewY = newH * factors[1];

  var scaleFactor = 1;
  if (scaleLayers === "fit") {
    scaleFactor = Math.min(newW / oldW, newH / oldH);
  } else if (scaleLayers === "fill") {
    scaleFactor = Math.max(newW / oldW, newH / oldH);
  }

  var warnings: string[] = [];
  var updatedLayers: Array<Record<string, unknown>> = [];

  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.layout");
  }
  try {
    comp.width = newW;
    comp.height = newH;

    var numLayers = isFiniteNumber(comp.numLayers) ? comp.numLayers : 0;
    for (var i = 1; i <= numLayers; i += 1) {
      var layer = comp.layer(i);
      if (!layer) {
        continue;
      }

      var hasParent = false;
      try {
        hasParent = layer.parent !== null && typeof layer.parent !== "undefined";
      } catch (pErr) {
        void pErr;
        hasParent = false;
      }
      if (hasParent) {
        continue;
      }

      if (layer.locked === true) {
        warnings.push(
          "Skipped locked layer '" +
            String(layer.name || "") +
            "' (#" +
            String(layer.index) +
            ") during resize_comp",
        );
        continue;
      }

      var layerTransform = layer.property("ADBE Transform Group") as AePropertyGroup | null;
      if (!layerTransform) {
        layerTransform = layer.property("Transform") as AePropertyGroup | null;
      }
      var layerPos = layerTransform
        ? (layerTransform.property("ADBE Position") as AeProperty | null)
        : null;
      if (!layerPos) {
        warnings.push(
          "Skipped layer '" +
            String(layer.name || "") +
            "' (#" +
            String(layer.index) +
            ") with no Position property during resize_comp",
        );
        continue;
      }

      var shiftRes: PositionShiftResult;
      if (scaleFactor === 1) {
        var shiftDx = anchorNewX - anchorOldX;
        var shiftDy = anchorNewY - anchorOldY;
        var isZeroShift = Math.abs(shiftDx) < 1e-12 && Math.abs(shiftDy) < 1e-12;
        if (isZeroShift) {
          shiftRes = { deltaPosition: [0, 0], keyframesUpdated: 0 };
        } else {
          shiftRes = shiftLayerPosition(
            layer,
            (function (dx: number, dy: number) {
              return function (): [number, number] {
                return [dx, dy];
              };
            })(shiftDx, shiftDy),
            evalTime,
          );
        }
      } else {
        shiftRes = transformLayerPositionAndScaleForResize(
          layer,
          anchorOldX,
          anchorOldY,
          anchorNewX,
          anchorNewY,
          scaleFactor,
          evalTime,
        );
      }

      updatedLayers.push({
        layerIndex: layer.index,
        layerName: String(layer.name || ""),
        deltaPosition: shiftRes.deltaPosition,
        keyframesUpdated: shiftRes.keyframesUpdated,
      });
    }
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }

  return {
    action: "resize_comp",
    compName: comp.name,
    compWidth: comp.width,
    compHeight: comp.height,
    time: evalTime,
    updatedLayers: updatedLayers,
    warnings: warnings,
  };
}

/**
 * Handles `ae.layout` actions (`get_bounds`, `set_anchor`, `align_layers`,
 * `distribute_layers`, `resize_comp`) with exact 2D affine math, separated
 * Position dimension support, and ES3-safe undo scoping.
 */
export function handleLayout(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);
  var action = typeof params.action === "string" ? params.action : "";
  var evalTime = resolveEvalTime(comp, params);

  if (action === "get_bounds") {
    return handleGetBounds(comp, params, evalTime);
  }

  var manageUndo = !(options && options.skipUndoGroup);

  if (action === "set_anchor") {
    return handleSetAnchor(comp, params, evalTime, manageUndo);
  }
  if (action === "align_layers") {
    return handleAlignLayers(comp, params, evalTime, manageUndo);
  }
  if (action === "distribute_layers") {
    return handleDistributeLayers(comp, params, evalTime, manageUndo);
  }
  if (action === "resize_comp") {
    return handleResizeComp(comp, params, evalTime, manageUndo);
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.layout action: " + action);
}
