/* eslint-disable no-var */
import { detectLayerType, isArray, isCompItem, resolveComp, type CompSelector } from "./introspect";
import { computeLayerCompBounds, type LayoutRect } from "./layout";

export var MAX_TEXT_DOC_READS = 10;

var MAX_PARENT_DEPTH = 32;
var MAX_OVERLAP_TEXT_LAYERS = 40;
var SMALL_TEXT_RATIO = 0.022;
var MIN_READ_TIME_SEC = 0.8;
var READ_PACE_CPS = 15;
var BBOX_CLIP_TOLERANCE_PX = 1;
var BBOX_OVERLAP_RATIO_THRESHOLD = 0.25;
var UPSCALE_PERCENT_THRESHOLD = 110;
var DEAD_AIR_MIN_COMP_DURATION = 3.0;
var DEAD_AIR_GRID_STEP_SEC = 0.5;
var DEAD_AIR_MIN_HOLD_SEC = 2.0;
var CUT_WINDOW_HALF_SEC = 0.25;
var VECTOR_EXT_RE = /\.(ai|eps|pdf|svg)$/i;

interface TextDocSnapshot {
  text: string;
  fontSize: number;
}

interface MotionInterval {
  start: number;
  end: number;
}

interface EnabledTextEntry {
  layer: AeLayer;
  transform: AePropertyGroup | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && isFinite(value);
}

function clampNumber(value: number, lo: number, hi: number): number {
  if (value < lo) {
    return lo;
  }
  if (value > hi) {
    return hi;
  }
  return value;
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isVisualLayerType(layer: AeLayer, layerType: string): boolean {
  if (layerType === "camera") {
    return false;
  }
  if (layerType === "light") {
    return false;
  }
  if (layerType === "null") {
    return false;
  }
  if (layerType === "adjustment") {
    return false;
  }
  if (layerType === "av") {
    var hasVideoFlag = readLayerBoolSafe(layer, "hasVideo");
    if (hasVideoFlag === false) {
      return false;
    }
  }
  return true;
}

function getTransformGroup(layer: AeLayer): AePropertyGroup | null {
  try {
    var group = layer.property("ADBE Transform Group") as AePropertyGroup | null;
    if (group) {
      return group;
    }
    return layer.property("Transform") as AePropertyGroup | null;
  } catch (err) {
    void err;
    return null;
  }
}

function isTextDocumentProperty(prop: AeProperty): boolean {
  try {
    if (prop.matchName === "ADBE Text Document") {
      return true;
    }
    if (typeof PropertyValueType !== "undefined" && PropertyValueType) {
      if (prop.propertyValueType === PropertyValueType.TEXT_DOCUMENT) {
        return true;
      }
    }
  } catch (err) {
    void err;
  }
  return false;
}

function readPropValueAtTimeSafe(prop: AeProperty, time: number): unknown {
  // AE 27.0 Crash Guard: NEVER call valueAtTime or bulk-read on ADBE Text Document
  if (isTextDocumentProperty(prop)) {
    return undefined;
  }
  if (typeof prop.valueAtTime === "function") {
    try {
      return prop.valueAtTime(time, false);
    } catch (err) {
      void err;
    }
  }
  try {
    return prop.value;
  } catch (valErr) {
    void valErr;
    return undefined;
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
        if (isFiniteNumber(sx) && isFiniteNumber(sy)) {
          return [sx, sy];
        }
      }
      return null;
    }
    var val = posProp.value;
    if (isArray(val) && val.length >= 2) {
      var px = val[0];
      var py = val[1];
      if (isFiniteNumber(px) && isFiniteNumber(py)) {
        return [px, py];
      }
    }
  } catch (err) {
    void err;
  }
  return null;
}

function readScaleAtTimeSafe(transform: AePropertyGroup | null, time: number): [number, number] {
  if (!transform) {
    return [100, 100];
  }
  try {
    var scaleProp = transform.property("ADBE Scale") as AeProperty | null;
    if (!scaleProp) {
      return [100, 100];
    }
    var val = readPropValueAtTimeSafe(scaleProp, time);
    if (isArray(val) && val.length >= 2) {
      var sx = isFiniteNumber(val[0]) ? val[0] : 100;
      var sy = isFiniteNumber(val[1]) ? val[1] : 100;
      return [sx, sy];
    }
  } catch (err) {
    void err;
  }
  return [100, 100];
}

function readEffectiveScaleYFactor(layer: AeLayer, time: number): number {
  var factor = 1;
  var visited: Record<string, boolean> = {};
  var current: AeLayer | null = layer;
  var depth = 0;

  while (current && depth < MAX_PARENT_DEPTH) {
    if (isFiniteNumber(current.index)) {
      var idxKey = String(current.index);
      if (Object.prototype.hasOwnProperty.call(visited, idxKey)) {
        break;
      }
      visited[idxKey] = true;
    }
    var tr = getTransformGroup(current);
    var sc = readScaleAtTimeSafe(tr, time);
    factor = factor * (Math.abs(sc[1]) / 100);
    depth += 1;
    try {
      current = current.parent;
    } catch (err) {
      void err;
      current = null;
    }
  }

  return factor;
}

function readOpacityAtTimeSafe(transform: AePropertyGroup | null, time: number): number {
  if (!transform) {
    return 100;
  }
  try {
    var opacityProp = transform.property("ADBE Opacity") as AeProperty | null;
    if (!opacityProp) {
      return 100;
    }
    var val = readPropValueAtTimeSafe(opacityProp, time);
    if (isFiniteNumber(val)) {
      return val;
    }
  } catch (err) {
    void err;
  }
  return 100;
}

function readLayerBoolSafe(
  layer: AeLayer,
  key: "solo" | "shy" | "locked" | "motionBlur" | "collapseTransformation" | "hasVideo",
): boolean | undefined {
  try {
    var val = layer[key];
    if (typeof val === "boolean") {
      return val;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

function isVectorOrPrecompLayer(layer: AeLayer, layerType: string): boolean {
  if (layerType === "shape") {
    return true;
  }
  if (layerType !== "av") {
    return false;
  }
  try {
    var src = layer.source;
    if (!src) {
      return false;
    }
    if (isCompItem(src as AeItem)) {
      return true;
    }
    var fileName = "";
    if (src.file && typeof src.file.name === "string") {
      fileName = src.file.name;
    } else if (
      src.mainSource &&
      src.mainSource.file &&
      typeof src.mainSource.file.name === "string"
    ) {
      fileName = src.mainSource.file.name;
    } else if (typeof src.name === "string") {
      fileName = src.name;
    }
    if (fileName.length > 0 && VECTOR_EXT_RE.test(fileName)) {
      return true;
    }
  } catch (err) {
    void err;
  }
  return false;
}

function readMaxAbsScaleXY(
  transform: AePropertyGroup | null,
  layer: AeLayer,
  compDuration: number,
  midT: number,
): [number, number] {
  var maxX = 0;
  var maxY = 0;
  if (!transform) {
    return [100, 100];
  }

  var considerVec = function (val: unknown): void {
    if (isArray(val) && val.length >= 2) {
      var ax = isFiniteNumber(val[0]) ? Math.abs(val[0]) : 0;
      var ay = isFiniteNumber(val[1]) ? Math.abs(val[1]) : 0;
      if (ax > maxX) {
        maxX = ax;
      }
      if (ay > maxY) {
        maxY = ay;
      }
    }
  };

  try {
    var scaleProp = transform.property("ADBE Scale") as AeProperty | null;
    if (!scaleProp) {
      return [100, 100];
    }

    considerVec(readPropValueAtTimeSafe(scaleProp, midT));

    var numKeys = isFiniteNumber(scaleProp.numKeys) ? scaleProp.numKeys : 0;
    if (numKeys > 0) {
      for (var k = 1; k <= numKeys; k += 1) {
        var kv: unknown = undefined;
        if (typeof scaleProp.keyValue === "function") {
          try {
            kv = scaleProp.keyValue(k);
          } catch (kvErr) {
            void kvErr;
          }
        }
        if (typeof kv === "undefined" && typeof scaleProp.keyTime === "function") {
          try {
            var kt = scaleProp.keyTime(k);
            if (isFiniteNumber(kt)) {
              kv = readPropValueAtTimeSafe(scaleProp, kt);
            }
          } catch (ktErr) {
            void ktErr;
          }
        }
        considerVec(kv);
      }
    }

    if (scaleProp.expressionEnabled === true) {
      var tIn = clampNumber(layer.inPoint, 0, compDuration);
      var tOut = clampNumber(layer.outPoint, 0, compDuration);
      considerVec(readPropValueAtTimeSafe(scaleProp, tIn));
      considerVec(readPropValueAtTimeSafe(scaleProp, tOut));
    }
  } catch (err) {
    void err;
  }

  return [maxX, maxY];
}

function isPropertyAnimated(prop: AeProperty | null): boolean {
  if (!prop) {
    return false;
  }
  try {
    if (isFiniteNumber(prop.numKeys) && prop.numKeys >= 2) {
      return true;
    }
    if (prop.expressionEnabled === true) {
      return true;
    }
  } catch (err) {
    void err;
  }
  return false;
}

function hasAnimatedSpatialTransform(transform: AePropertyGroup | null): boolean {
  if (!transform) {
    return false;
  }
  try {
    var posProp = transform.property("ADBE Position") as AeProperty | null;
    if (posProp) {
      if (posProp.dimensionsSeparated === true) {
        var px = transform.property("ADBE Position_0") as AeProperty | null;
        var py = transform.property("ADBE Position_1") as AeProperty | null;
        var pz = transform.property("ADBE Position_2") as AeProperty | null;
        if (isPropertyAnimated(px) || isPropertyAnimated(py) || isPropertyAnimated(pz)) {
          return true;
        }
      } else if (isPropertyAnimated(posProp)) {
        return true;
      }
    }

    var scaleProp = transform.property("ADBE Scale") as AeProperty | null;
    if (isPropertyAnimated(scaleProp)) {
      return true;
    }

    var rotNames = [
      "ADBE Rotate Z",
      "ADBE Rotation",
      "Rotation",
      "ADBE Rotate X",
      "ADBE Rotate Y",
      "ADBE Orientation",
    ];
    for (var i = 0; i < rotNames.length; i += 1) {
      var rotProp = transform.property(rotNames[i]!) as AeProperty | null;
      if (isPropertyAnimated(rotProp)) {
        return true;
      }
    }
  } catch (err) {
    void err;
  }
  return false;
}

function valuesAreEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") {
    if (!isFinite(a) || !isFinite(b)) {
      return false;
    }
    return Math.abs(a - b) <= 1e-6;
  }
  if (isArray(a) && isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (var i = 0; i < a.length; i += 1) {
      if (!valuesAreEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a === b;
  }
  return false;
}

function pushMotionInterval(
  intervals: MotionInterval[],
  startSec: number,
  endSec: number,
  compDuration: number,
): void {
  var s = clampNumber(startSec, 0, compDuration);
  var e = clampNumber(endSec, 0, compDuration);
  if (e < s) {
    var tmp = s;
    s = e;
    e = tmp;
  }
  intervals.push({ start: s, end: e });
}

function collectPropertyMotionIntervals(
  prop: AeProperty,
  layer: AeLayer,
  intervals: MotionInterval[],
  compDuration: number,
): void {
  if (isTextDocumentProperty(prop)) {
    return;
  }
  try {
    if (prop.expressionEnabled === true) {
      pushMotionInterval(intervals, layer.inPoint, layer.outPoint, compDuration);
      return;
    }

    var numKeys = isFiniteNumber(prop.numKeys) ? prop.numKeys : 0;
    if (numKeys < 2) {
      return;
    }

    if (typeof prop.keyTime !== "function") {
      pushMotionInterval(intervals, layer.inPoint, layer.outPoint, compDuration);
      return;
    }

    var hasKeyValue = typeof prop.keyValue === "function";
    for (var k = 1; k < numKeys; k += 1) {
      var tA = prop.keyTime(k);
      var tB = prop.keyTime(k + 1);
      if (!isFiniteNumber(tA) || !isFiniteNumber(tB)) {
        continue;
      }
      if (hasKeyValue) {
        var vA: unknown = undefined;
        var vB: unknown = undefined;
        var readOk = true;
        try {
          vA = prop.keyValue!(k);
          vB = prop.keyValue!(k + 1);
        } catch (kvErr) {
          void kvErr;
          readOk = false;
        }
        if (readOk && typeof vA !== "undefined" && typeof vB !== "undefined") {
          if (valuesAreEqual(vA, vB)) {
            continue;
          }
        }
      }
      pushMotionInterval(intervals, tA, tB, compDuration);
    }
  } catch (err) {
    void err;
  }
}

function inspectGroupForMotionIssues(
  group: AePropertyGroup,
  layer: AeLayer,
  findings: Array<Record<string, unknown>>,
  checkLinear: boolean,
  motionIntervals: MotionInterval[],
  compDuration: number,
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

        collectPropertyMotionIntervals(prop, layer, motionIntervals, compDuration);
      } catch (propErr) {
        void propErr;
      }
    } else {
      inspectGroupForMotionIssues(
        child as AePropertyGroup,
        layer,
        findings,
        false,
        motionIntervals,
        compDuration,
      );
    }
  }
}

function readTextDocumentOnce(layer: AeLayer): TextDocSnapshot | null {
  try {
    var textGroup = layer.property("ADBE Text Properties") as AePropertyGroup | null;
    if (!textGroup) {
      return null;
    }
    var sourceTextProp = textGroup.property("ADBE Text Document") as AeProperty | null;
    if (!sourceTextProp) {
      return null;
    }
    // Single-shot read outside any time/property loop (AE 27.0 TextDocument crash guard)
    var rawDoc = sourceTextProp.value as AeTextDocument | null | undefined;
    if (!rawDoc || typeof rawDoc !== "object") {
      return null;
    }
    var textVal = typeof rawDoc.text === "string" ? rawDoc.text : "";
    var fontSizeVal = isFiniteNumber(rawDoc.fontSize) ? rawDoc.fontSize : -1;
    return {
      text: textVal,
      fontSize: fontSizeVal,
    };
  } catch (err) {
    void err;
    return null;
  }
}

function countReadableChars(rawText: string): number {
  var collapsed = rawText.replace(/\s+/g, " ");
  var trimmed = collapsed.replace(/^\s+/, "").replace(/\s+$/, "");
  return trimmed.length;
}

function isRectClippedByComp(bounds: LayoutRect, compWidth: number, compHeight: number): boolean {
  if (bounds.left < -BBOX_CLIP_TOLERANCE_PX) {
    return true;
  }
  if (bounds.top < -BBOX_CLIP_TOLERANCE_PX) {
    return true;
  }
  if (bounds.right > compWidth + BBOX_CLIP_TOLERANCE_PX) {
    return true;
  }
  if (bounds.bottom > compHeight + BBOX_CLIP_TOLERANCE_PX) {
    return true;
  }
  return false;
}

function isLayerVisibleAtBoundary(
  layer: AeLayer,
  transform: AePropertyGroup | null,
  t: number,
  compDuration: number,
  isLastFrame: boolean,
): boolean {
  if (layer.outPoint <= layer.inPoint) {
    return false;
  }
  var startsBeforeT = layer.inPoint <= t + 1e-6;
  if (!startsBeforeT) {
    return false;
  }
  var endsAfterT = layer.outPoint > t;
  if (isLastFrame && !endsAfterT) {
    if (layer.outPoint >= compDuration - 1e-4) {
      endsAfterT = true;
    }
  }
  if (!endsAfterT) {
    return false;
  }
  var opacity = readOpacityAtTimeSafe(transform, t);
  return opacity > 0;
}

function cellHasMotion(intervals: MotionInterval[], cellStart: number, cellEnd: number): boolean {
  for (var i = 0; i < intervals.length; i += 1) {
    var iv = intervals[i]!;
    if (iv.end > iv.start + 1e-6) {
      if (iv.end > cellStart + 1e-6 && iv.start < cellEnd - 1e-6) {
        return true;
      }
    } else {
      if (iv.start >= cellStart - 1e-6 && iv.start <= cellEnd + 1e-6) {
        return true;
      }
    }
  }
  return false;
}

export function runDeterministicMotionReview(
  compSelector: CompSelector,
): Array<Record<string, unknown>> {
  var findings: Array<Record<string, unknown>> = [];
  var comp: AeCompItem;
  try {
    comp = resolveComp(compSelector);
  } catch (err) {
    void err;
    return findings;
  }

  var compWidth = isFiniteNumber(comp.width) ? comp.width : 0;
  var compHeight = isFiniteNumber(comp.height) ? comp.height : 0;
  var compDuration = isFiniteNumber(comp.duration) ? comp.duration : 0;
  var safeFps = isFiniteNumber(comp.frameRate) && comp.frameRate > 0 ? comp.frameRate : 30;
  var compBlur = false;
  try {
    compBlur = Boolean(comp.motionBlur);
  } catch (blurErr) {
    void blurErr;
    compBlur = false;
  }

  var shortSide = Math.min(compWidth, compHeight);
  var minTextPx = shortSide * SMALL_TEXT_RATIO;

  var startCounts: Record<string, number> = {};
  var startFirstLayer: Record<string, AeLayer> = {};
  var enabledTextLayers: EnabledTextEntry[] = [];
  var motionIntervals: MotionInterval[] = [];
  var dummyWarnings: string[] = [];

  var textDocReadCount = 0;
  var visibleEnabledCount = 0;
  var firstFrameVisibleCount = 0;
  var lastFrameVisibleCount = 0;

  var tFirst = 0;
  var tLast = Math.max(0, compDuration - 1 / safeFps);

  for (var i = 1; i <= comp.numLayers; i += 1) {
    var layer = comp.layer(i);
    if (!layer) {
      continue;
    }

    var layerNameStr = String(layer.name || "");

    // Check #6: layer_flag_left_on (inspect ALL layers including disabled layers)
    if (readLayerBoolSafe(layer, "solo") === true) {
      findings.push({
        code: "layer_flag_left_on",
        severity: "warning",
        layerIndex: layer.index,
        layerName: layerNameStr,
        message: "Layer has Solo enabled, which hides all non-solo layers on render",
      });
    }
    if (readLayerBoolSafe(layer, "shy") === true) {
      findings.push({
        code: "layer_flag_left_on",
        severity: "info",
        layerIndex: layer.index,
        layerName: layerNameStr,
        message: "Layer has Shy switch enabled",
      });
    }
    if (readLayerBoolSafe(layer, "locked") === true) {
      findings.push({
        code: "layer_flag_left_on",
        severity: "info",
        layerIndex: layer.index,
        layerName: layerNameStr,
        message: "Layer is locked",
      });
    }

    if (!layer.enabled) {
      continue;
    }

    // Legacy Check #1: zero_duration_layer
    if (layer.outPoint <= layer.inPoint) {
      findings.push({
        code: "zero_duration_layer",
        severity: "warning",
        layerIndex: layer.index,
        layerName: layerNameStr,
        message: "Layer has zero or negative duration (outPoint <= inPoint)",
      });
    }

    // Legacy Check #5 accumulator: unison_start_times
    var startKey = String(Math.round(layer.inPoint * 1000) / 1000);
    startCounts[startKey] = (startCounts[startKey] || 0) + 1;
    if (!startFirstLayer[startKey]) {
      startFirstLayer[startKey] = layer;
    }

    var layerType = detectLayerType(layer);
    var isVisual = isVisualLayerType(layer, layerType);
    var transform = getTransformGroup(layer);
    var isFlaggedOffScreen = false;
    var midT = clampNumber((layer.inPoint + layer.outPoint) / 2, 0, compDuration);

    if (isVisual) {
      visibleEnabledCount += 1;

      // Check #13 counters: empty_boundary_frame
      if (compDuration > 0) {
        if (isLayerVisibleAtBoundary(layer, transform, tFirst, compDuration, false)) {
          firstFrameVisibleCount += 1;
        }
        if (isLayerVisibleAtBoundary(layer, transform, tLast, compDuration, true)) {
          lastFrameVisibleCount += 1;
        }
      }
    }

    // Check #14 cut transition windows for dead_air_hold
    if (compDuration >= DEAD_AIR_MIN_COMP_DURATION) {
      if (layer.inPoint > 1e-4 && layer.inPoint < compDuration - 1e-4) {
        pushMotionInterval(
          motionIntervals,
          layer.inPoint - CUT_WINDOW_HALF_SEC,
          layer.inPoint + CUT_WINDOW_HALF_SEC,
          compDuration,
        );
      }
      if (layer.outPoint > 1e-4 && layer.outPoint < compDuration - 1e-4) {
        pushMotionInterval(
          motionIntervals,
          layer.outPoint - CUT_WINDOW_HALF_SEC,
          layer.outPoint + CUT_WINDOW_HALF_SEC,
          compDuration,
        );
      }
    }

    if (transform) {
      // Legacy Check #2: off_screen_bounds (skip parented layers and cameras/lights)
      var hasParent = false;
      try {
        hasParent = Boolean(layer.parent);
      } catch (parentErr) {
        void parentErr;
        hasParent = false;
      }
      if (!hasParent && layerType !== "camera" && layerType !== "light") {
        var posXY = readLayerPositionXY(transform);
        if (posXY) {
          var isPosOutside =
            posXY[0] < 0 || posXY[0] > compWidth || posXY[1] < 0 || posXY[1] > compHeight;
          if (isPosOutside) {
            isFlaggedOffScreen = true;
            findings.push({
              code: "off_screen_bounds",
              severity: "warning",
              layerIndex: layer.index,
              layerName: layerNameStr,
              message:
                "Layer position [" +
                String(posXY[0]) +
                ", " +
                String(posXY[1]) +
                "] is outside comp bounds (" +
                String(compWidth) +
                "x" +
                String(compHeight) +
                ")",
            });
          }
        }
      }

      // Legacy Checks #3 & #4 + Check #14 motion interval collection on Transform
      inspectGroupForMotionIssues(transform, layer, findings, true, motionIntervals, compDuration);
    }

    var effects = layer.property("ADBE Effect Parade") as AePropertyGroup | null;
    if (effects) {
      // Legacy Check #4 + Check #14 motion interval collection on Effects
      inspectGroupForMotionIssues(effects, layer, findings, false, motionIntervals, compDuration);
    }

    // Check #7: motion_blur_mismatch
    if (isVisual) {
      var layerBlur = readLayerBoolSafe(layer, "motionBlur");
      if (!compBlur && layerBlur === true) {
        findings.push({
          code: "motion_blur_mismatch",
          severity: "warning",
          layerIndex: layer.index,
          layerName: layerNameStr,
          message:
            "Layer has Motion Blur enabled, but the composition master Motion Blur switch is off",
        });
      } else if (compBlur && layerBlur === false && hasAnimatedSpatialTransform(transform)) {
        findings.push({
          code: "motion_blur_mismatch",
          severity: "warning",
          layerIndex: layer.index,
          layerName: layerNameStr,
          message:
            "Animated layer has Motion Blur disabled while composition Motion Blur is enabled",
        });
      }
    }

    // Check #8: upscaled_vector_no_collapse
    if (isVectorOrPrecompLayer(layer, layerType)) {
      var collapseVal = readLayerBoolSafe(layer, "collapseTransformation");
      if (collapseVal === false) {
        var maxScale = readMaxAbsScaleXY(transform, layer, compDuration, midT);
        if (maxScale[0] > UPSCALE_PERCENT_THRESHOLD || maxScale[1] > UPSCALE_PERCENT_THRESHOLD) {
          findings.push({
            code: "upscaled_vector_no_collapse",
            severity: "warning",
            layerIndex: layer.index,
            layerName: layerNameStr,
            message:
              "Vector/precomp layer is scaled to [" +
              String(roundTo2(maxScale[0])) +
              "%, " +
              String(roundTo2(maxScale[1])) +
              "%] with collapseTransformation disabled; enable collapseTransformation: true to avoid rasterization blur",
          });
        }
      }
    }

    // Shared 2D affine comp-space bounds at midT for foreground text/shape layers
    var midCompBounds: LayoutRect | null = null;
    if (layerType === "text" || layerType === "shape") {
      try {
        midCompBounds = computeLayerCompBounds(layer, midT, false, dummyWarnings).compBounds;
      } catch (boundsErr) {
        void boundsErr;
        midCompBounds = null;
      }
    }

    // Checks #9 (small_text) & #10 (insufficient_read_time) with AE 27.0 TextDocument crash guard
    if (layerType === "text") {
      if (enabledTextLayers.length < MAX_OVERLAP_TEXT_LAYERS) {
        enabledTextLayers.push({ layer: layer, transform: transform });
      }

      var emittedSmallText = false;
      if (midCompBounds && midCompBounds.height > 0 && midCompBounds.height < minTextPx) {
        emittedSmallText = true;
        findings.push({
          code: "small_text",
          severity: "warning",
          layerIndex: layer.index,
          layerName: layerNameStr,
          message:
            "Text visual height (" +
            String(roundTo2(midCompBounds.height)) +
            "px) is below minimum readable threshold (" +
            String(roundTo2(minTextPx)) +
            "px)",
        });
      }

      // Single-shot TextDocument read outside any time loop, strictly capped at MAX_TEXT_DOC_READS
      var docSnapshot: TextDocSnapshot | null = null;
      if (textDocReadCount < MAX_TEXT_DOC_READS) {
        textDocReadCount += 1;
        docSnapshot = readTextDocumentOnce(layer);
      }

      if (docSnapshot) {
        if (!emittedSmallText && docSnapshot.fontSize > 0) {
          var effScaleY = readEffectiveScaleYFactor(layer, midT);
          var effectiveFontPx = docSnapshot.fontSize * effScaleY;
          if (effectiveFontPx > 0 && effectiveFontPx < minTextPx) {
            emittedSmallText = true;
            findings.push({
              code: "small_text",
              severity: "warning",
              layerIndex: layer.index,
              layerName: layerNameStr,
              message:
                "Effective font size (" +
                String(roundTo2(effectiveFontPx)) +
                "px) is below minimum readable threshold (" +
                String(roundTo2(minTextPx)) +
                "px)",
            });
          }
        }

        // Check #10: insufficient_read_time (reuses the SAME single-shot docSnapshot)
        var charCount = countReadableChars(docSnapshot.text);
        var visStart = Math.max(layer.inPoint, 0);
        var visEnd = Math.min(layer.outPoint, compDuration);
        var visDur = visEnd - visStart;
        if (charCount > 0 && visDur > 0) {
          var requiredSec = Math.max(MIN_READ_TIME_SEC, charCount / READ_PACE_CPS);
          if (visDur < requiredSec) {
            findings.push({
              code: "insufficient_read_time",
              severity: "warning",
              layerIndex: layer.index,
              layerName: layerNameStr,
              message:
                "Text has " +
                String(charCount) +
                " chars visible for " +
                String(roundTo2(visDur)) +
                "s (recommended >= " +
                String(roundTo2(requiredSec)) +
                "s at ~15 cps)",
            });
          }
        }
      }
    }

    // Check #11: bbox_clipping (foreground text/shape layers not already flagged off_screen_bounds)
    var isForeground = layerType === "text" || layerType === "shape";
    var hasVisibleSpan =
      layer.outPoint > layer.inPoint &&
      Math.min(layer.outPoint, compDuration) > Math.max(layer.inPoint, 0);
    if (
      isForeground &&
      hasVisibleSpan &&
      !isFlaggedOffScreen &&
      midCompBounds &&
      midCompBounds.width > 0 &&
      midCompBounds.height > 0 &&
      readOpacityAtTimeSafe(transform, midT) > 0
    ) {
      if (isRectClippedByComp(midCompBounds, compWidth, compHeight)) {
        findings.push({
          code: "bbox_clipping",
          severity: "warning",
          layerIndex: layer.index,
          layerName: layerNameStr,
          message:
            "Layer comp bounds [" +
            String(roundTo2(midCompBounds.left)) +
            ", " +
            String(roundTo2(midCompBounds.top)) +
            ", " +
            String(roundTo2(midCompBounds.right)) +
            ", " +
            String(roundTo2(midCompBounds.bottom)) +
            "] clip outside comp (" +
            String(compWidth) +
            "x" +
            String(compHeight) +
            ")",
        });
      }
    }
  }

  // Legacy Check #5 emit: unison_start_times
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

  // Check #12: bbox_overlap (text-vs-text pairs at shared midpoint using shared computeLayerCompBounds)
  for (var aIdx = 0; aIdx < enabledTextLayers.length; aIdx += 1) {
    var entryA = enabledTextLayers[aIdx]!;
    for (var bIdx = aIdx + 1; bIdx < enabledTextLayers.length; bIdx += 1) {
      var entryB = enabledTextLayers[bIdx]!;
      var ovStart = Math.max(Math.max(entryA.layer.inPoint, entryB.layer.inPoint), 0);
      var ovEnd = Math.min(Math.min(entryA.layer.outPoint, entryB.layer.outPoint), compDuration);
      if (ovEnd <= ovStart) {
        continue;
      }
      var ovMidT = (ovStart + ovEnd) / 2;
      if (readOpacityAtTimeSafe(entryA.transform, ovMidT) <= 0) {
        continue;
      }
      if (readOpacityAtTimeSafe(entryB.transform, ovMidT) <= 0) {
        continue;
      }

      var boundsA: LayoutRect | null = null;
      var boundsB: LayoutRect | null = null;
      try {
        boundsA = computeLayerCompBounds(entryA.layer, ovMidT, false, dummyWarnings).compBounds;
        boundsB = computeLayerCompBounds(entryB.layer, ovMidT, false, dummyWarnings).compBounds;
      } catch (ovErr) {
        void ovErr;
        continue;
      }

      var areaA = boundsA.width * boundsA.height;
      var areaB = boundsB.width * boundsB.height;
      if (areaA <= 0 || areaB <= 0) {
        continue;
      }

      var ixLeft = Math.max(boundsA.left, boundsB.left);
      var ixTop = Math.max(boundsA.top, boundsB.top);
      var ixRight = Math.min(boundsA.right, boundsB.right);
      var ixBottom = Math.min(boundsA.bottom, boundsB.bottom);
      var ixW = ixRight - ixLeft;
      var ixH = ixBottom - ixTop;
      if (ixW <= 0 || ixH <= 0) {
        continue;
      }

      var ixArea = ixW * ixH;
      var minArea = Math.min(areaA, areaB);
      var overlapRatio = ixArea / minArea;
      if (overlapRatio > BBOX_OVERLAP_RATIO_THRESHOLD) {
        var nameA = String(entryA.layer.name || "");
        var nameB = String(entryB.layer.name || "");
        findings.push({
          code: "bbox_overlap",
          severity: "warning",
          layerIndex: entryA.layer.index,
          layerName: nameA,
          message:
            "Text layers '" +
            nameA +
            "' (#" +
            String(entryA.layer.index) +
            ") and '" +
            nameB +
            "' (#" +
            String(entryB.layer.index) +
            ") overlap by " +
            String(Math.round(overlapRatio * 100)) +
            "% at t=" +
            String(roundTo2(ovMidT)) +
            "s",
        });
      }
    }
  }

  // Check #13 emit: empty_boundary_frame
  if (compDuration > 0 && comp.numLayers > 0) {
    if (firstFrameVisibleCount === 0) {
      findings.push({
        code: "empty_boundary_frame",
        severity: "warning",
        message: "First frame (t=0s) has no visible enabled layers",
      });
    }
    if (tLast > tFirst && lastFrameVisibleCount === 0) {
      findings.push({
        code: "empty_boundary_frame",
        severity: "warning",
        message: "Last frame (t=" + String(roundTo2(tLast)) + "s) has no visible enabled layers",
      });
    }
  }

  // Check #14 emit: dead_air_hold
  if (compDuration >= DEAD_AIR_MIN_COMP_DURATION && visibleEnabledCount > 0) {
    var holdStart = -1;
    var holdEnd = -1;
    var stepIndex = 0;
    while (stepIndex * DEAD_AIR_GRID_STEP_SEC < compDuration - 1e-6) {
      var cellStart = stepIndex * DEAD_AIR_GRID_STEP_SEC;
      var cellEnd = Math.min(compDuration, cellStart + DEAD_AIR_GRID_STEP_SEC);
      var activeCell = cellHasMotion(motionIntervals, cellStart, cellEnd);
      if (!activeCell) {
        if (holdStart < 0) {
          holdStart = cellStart;
        }
        holdEnd = cellEnd;
      } else {
        if (holdStart >= 0) {
          var holdDur = holdEnd - holdStart;
          if (holdDur >= DEAD_AIR_MIN_HOLD_SEC - 1e-6) {
            findings.push({
              code: "dead_air_hold",
              severity: "info",
              message:
                "Static hold of " +
                String(roundTo2(holdDur)) +
                "s with no motion events [" +
                String(roundTo2(holdStart)) +
                "s.." +
                String(roundTo2(holdEnd)) +
                "s]",
            });
          }
          holdStart = -1;
          holdEnd = -1;
        }
      }
      stepIndex += 1;
    }

    if (holdStart >= 0) {
      var tailHoldDur = holdEnd - holdStart;
      if (tailHoldDur >= DEAD_AIR_MIN_HOLD_SEC - 1e-6) {
        findings.push({
          code: "dead_air_hold",
          severity: "info",
          message:
            "Static hold of " +
            String(roundTo2(tailHoldDur)) +
            "s with no motion events [" +
            String(roundTo2(holdStart)) +
            "s.." +
            String(roundTo2(holdEnd)) +
            "s]",
        });
      }
    }
  }

  return findings;
}
