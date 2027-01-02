/* eslint-disable no-var */
import {
  detectLayerType,
  isArray,
  makeHostError,
  resolveComp,
  resolveLayer,
  summarizeLayer,
  type CompSelector,
  type LayerSelector,
} from "./introspect";
import { jsonStringify } from "./json-es3";
import { clampEaseInfluence, type UndoGroupOptions } from "./pro-motion";

function hasRendererName(available: string[] | undefined, target: string): boolean {
  if (!available) {
    return false;
  }
  for (var i = 0; i < available.length; i += 1) {
    if (available[i] === target) {
      return true;
    }
  }
  return false;
}

function resolveCompRendererMatchName(
  renderer: string,
  availableRenderers: string[] | undefined,
): string | null {
  if (renderer === "classic_3d") {
    return "ADBE Advanced 3d";
  }
  if (renderer === "cinema_4d") {
    return "ADBE Ernst";
  }
  if (renderer === "advanced_3d") {
    if (availableRenderers && availableRenderers.length > 0) {
      if (hasRendererName(availableRenderers, "ADBE Calder")) {
        return "ADBE Calder";
      }
      if (hasRendererName(availableRenderers, "ADBE Picasso")) {
        return "ADBE Picasso";
      }
    }
    return "ADBE Calder";
  }
  return null;
}

function mapLightTypeEnum(value: string): number | null {
  if (typeof LightType === "undefined" || !LightType) {
    return null;
  }
  if (value === "parallel") {
    return LightType.PARALLEL;
  }
  if (value === "spot") {
    return LightType.SPOT;
  }
  if (value === "point") {
    return LightType.POINT;
  }
  if (value === "ambient") {
    return LightType.AMBIENT;
  }
  return null;
}

function reverseLightTypeEnum(value: unknown): string {
  if (typeof value === "number" && typeof LightType !== "undefined" && LightType) {
    if (value === LightType.PARALLEL) {
      return "parallel";
    }
    if (value === LightType.SPOT) {
      return "spot";
    }
    if (value === LightType.POINT) {
      return "point";
    }
    if (value === LightType.AMBIENT) {
      return "ambient";
    }
  }
  return "spot";
}

function mapLightFalloffValue(value: string): number | null {
  if (value === "none") {
    return 1;
  }
  if (value === "smooth") {
    return 2;
  }
  if (value === "inverse_square_clamped") {
    return 3;
  }
  return null;
}

function readCompRendererSafe(comp: AeCompItem): string | undefined {
  try {
    if (typeof comp.renderer === "string" && comp.renderer.length > 0) {
      return comp.renderer;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

function readCompAvailableRenderersSafe(comp: AeCompItem): string[] | undefined {
  try {
    var raw = comp.renderers;
    if (isArray(raw)) {
      var out: string[] = [];
      for (var i = 0; i < raw.length; i += 1) {
        if (typeof raw[i] === "string" && (raw[i] as string).length > 0) {
          out.push(raw[i] as string);
        }
      }
      return out;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

function isLayer3dSafe(layer: AeLayer): boolean {
  try {
    return layer.threeDLayer === true;
  } catch (err) {
    void err;
    return false;
  }
}

function isOneNodeCamera(layer: AeLayer, explicitCameraType: unknown): boolean {
  if (explicitCameraType === "one_node") {
    return true;
  }
  if (explicitCameraType === "two_node") {
    return false;
  }
  if (typeof AutoOrientType !== "undefined" && AutoOrientType) {
    try {
      return layer.autoOrient === AutoOrientType.NO_AUTO_ORIENT;
    } catch (err) {
      void err;
    }
  }
  return false;
}

function setPropOnGroup(group: AePropertyGroup | null, matchName: string, value: unknown): boolean {
  if (!group) {
    return false;
  }
  var prop = group.property(matchName);
  if (prop && prop.propertyType === PropertyType.PROPERTY) {
    (prop as AeProperty).setValue(value);
    return true;
  }
  return false;
}

function getPropOnGroup(group: AePropertyGroup | null, matchName: string): AeProperty | null {
  if (!group) {
    return null;
  }
  var prop = group.property(matchName);
  if (prop && prop.propertyType === PropertyType.PROPERTY) {
    return prop as AeProperty;
  }
  return null;
}

function toVec3(raw: unknown): number[] | null {
  if (!isArray(raw) || raw.length < 3) {
    return null;
  }
  var x = Number(raw[0]);
  var y = Number(raw[1]);
  var z = Number(raw[2]);
  if (!isFinite(x) || !isFinite(y) || !isFinite(z)) {
    return null;
  }
  return [x, y, z];
}

function readVec3AtTime(prop: AeProperty | null, time: number, fallback: number[]): number[] {
  if (!prop) {
    return [fallback[0]!, fallback[1]!, fallback[2]!];
  }
  var raw: unknown = null;
  try {
    if (typeof prop.valueAtTime === "function") {
      raw = prop.valueAtTime(time, false);
    } else {
      raw = prop.value;
    }
  } catch (err) {
    void err;
    try {
      raw = prop.value;
    } catch (err2) {
      void err2;
      raw = null;
    }
  }
  if (isArray(raw) && raw.length >= 2) {
    var x = Number(raw[0]);
    var y = Number(raw[1]);
    var z = raw.length >= 3 ? Number(raw[2]) : 0;
    if (isFinite(x) && isFinite(y) && isFinite(z)) {
      return [x, y, z];
    }
  }
  return [fallback[0]!, fallback[1]!, fallback[2]!];
}

function resolveOptionalTargetLayer(
  comp: AeCompItem,
  layerIndex: unknown,
  layerName: unknown,
  label: string,
): AeLayer | null {
  var hasIndex = typeof layerIndex === "number";
  var hasName = typeof layerName === "string" && layerName.length > 0;
  if (!hasIndex && !hasName) {
    return null;
  }
  if (hasIndex) {
    var idx = layerIndex as number;
    if (idx < 1 || idx > comp.numLayers) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        label + " layer index out of range: " + String(idx),
      );
    }
    return comp.layer(idx);
  }
  var targetName = layerName as string;
  for (var i = 1; i <= comp.numLayers; i += 1) {
    var candidate = comp.layer(i);
    if (candidate && candidate.name === targetName) {
      return candidate;
    }
  }
  throw makeHostError("ERR_HOST_EXECUTION", label + " layer not found: " + targetName);
}

function easeDimensionCount(prop: AeProperty, keyIndex: number): number {
  if (keyIndex >= 1 && typeof prop.keyInTemporalEase === "function") {
    try {
      var queried = prop.keyInTemporalEase(keyIndex);
      if (isArray(queried) && queried.length > 0) {
        return queried.length;
      }
    } catch (err) {
      void err;
    }
  }
  if (typeof PropertyValueType !== "undefined" && PropertyValueType) {
    if (prop.propertyValueType === PropertyValueType.TwoD) {
      return 2;
    }
    if (prop.propertyValueType === PropertyValueType.ThreeD) {
      return 3;
    }
  }
  return 1;
}

function buildEaseArray(dims: number, influence: number): AeKeyframeEaseInstance[] {
  var clamped = clampEaseInfluence(influence);
  var out: AeKeyframeEaseInstance[] = [];
  for (var i = 0; i < dims; i += 1) {
    out.push(new KeyframeEase(0, clamped));
  }
  return out;
}

function applyTemporalEaseAtKey(prop: AeProperty, keyIndex: number, easeMode: string): void {
  if (keyIndex < 1) {
    return;
  }
  if (easeMode === "linear") {
    if (
      typeof prop.setInterpolationTypeAtKey === "function" &&
      typeof KeyframeInterpolationType !== "undefined" &&
      KeyframeInterpolationType
    ) {
      prop.setInterpolationTypeAtKey(
        keyIndex,
        KeyframeInterpolationType.LINEAR,
        KeyframeInterpolationType.LINEAR,
      );
    }
    return;
  }

  if (
    typeof prop.setInterpolationTypeAtKey === "function" &&
    typeof KeyframeInterpolationType !== "undefined" &&
    KeyframeInterpolationType
  ) {
    prop.setInterpolationTypeAtKey(
      keyIndex,
      KeyframeInterpolationType.BEZIER,
      KeyframeInterpolationType.BEZIER,
    );
  }

  var inInfluence = 66.67;
  var outInfluence = 66.67;
  if (easeMode === "ease_out") {
    inInfluence = 66.67;
    outInfluence = 0.1;
  } else if (easeMode === "ease_in") {
    inInfluence = 0.1;
    outInfluence = 66.67;
  }

  if (typeof prop.setTemporalEaseAtKey === "function") {
    var dims = easeDimensionCount(prop, keyIndex);
    prop.setTemporalEaseAtKey(
      keyIndex,
      buildEaseArray(dims, inInfluence),
      buildEaseArray(dims, outInfluence),
    );
  }
}

function clearSpatialAutoBezierAndTangentsAtKey(prop: AeProperty, k: number): void {
  if (k < 1) {
    return;
  }
  if (typeof prop.setSpatialAutoBezierAtKey === "function") {
    prop.setSpatialAutoBezierAtKey(k, false);
  }
  if (typeof prop.setSpatialContinuousAtKey === "function") {
    prop.setSpatialContinuousAtKey(k, false);
  }
  if (typeof prop.setSpatialTangentsAtKey === "function") {
    var isTwoDSpatial = false;
    if (typeof PropertyValueType !== "undefined" && PropertyValueType) {
      isTwoDSpatial = prop.propertyValueType === PropertyValueType.TwoD_SPATIAL;
    }
    var zeroTan = isTwoDSpatial ? [0, 0] : [0, 0, 0];
    prop.setSpatialTangentsAtKey(k, zeroTan, zeroTan);
  }
}

function disableSpatialBezierAtTime(prop: AeProperty, time: number): void {
  var k = prop.nearestKeyIndex(time);
  clearSpatialAutoBezierAndTangentsAtKey(prop, k);
}

function setSpatialKeyLinearTangents(
  prop: AeProperty,
  time: number,
  value: number[],
  easeMode: string,
): void {
  prop.setValueAtTime(time, value);
  var k = prop.nearestKeyIndex(time);
  if (k >= 1) {
    clearSpatialAutoBezierAndTangentsAtKey(prop, k);
    applyTemporalEaseAtKey(prop, k, easeMode);
  }
}

function setScalarKey(prop: AeProperty, time: number, value: number, easeMode: string): void {
  prop.setValueAtTime(time, value);
  var k = prop.nearestKeyIndex(time);
  if (k >= 1) {
    applyTemporalEaseAtKey(prop, k, easeMode);
  }
}

function handleInspectScene(comp: AeCompItem): Record<string, unknown> {
  var cameras: Array<Record<string, unknown>> = [];
  var lights: Array<Record<string, unknown>> = [];
  var threeDLayers: Array<Record<string, unknown>> = [];

  for (var i = 1; i <= comp.numLayers; i += 1) {
    var layer = comp.layer(i);
    if (!layer) {
      continue;
    }
    var layerType = detectLayerType(layer);
    if (layerType === "camera") {
      cameras.push(summarizeLayer(layer));
    } else if (layerType === "light") {
      lights.push(summarizeLayer(layer));
    }
    if (isLayer3dSafe(layer)) {
      threeDLayers.push(summarizeLayer(layer));
    }
  }

  var result: Record<string, unknown> = {
    action: "inspect_scene",
    compName: comp.name,
    cameras: cameras,
    lights: lights,
    threeDLayers: threeDLayers,
    rigLayers: [],
    appliedFields: [],
    warnings: [],
  };

  var renderer = readCompRendererSafe(comp);
  if (typeof renderer === "string") {
    result.renderer = renderer;
  }
  var available = readCompAvailableRenderersSafe(comp);
  if (available) {
    result.availableRenderers = available;
  }
  return result;
}

function handleSetCompRenderer(
  comp: AeCompItem,
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var rawRenderer = typeof params.renderer === "string" ? params.renderer : "";
  var available = readCompAvailableRenderersSafe(comp);
  var targetRenderer = resolveCompRendererMatchName(rawRenderer, available);
  if (!targetRenderer) {
    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported 3D renderer: " + rawRenderer);
  }

  if (available && available.length > 0) {
    if (!hasRendererName(available, targetRenderer)) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Requested 3D renderer '" +
          targetRenderer +
          "' is not supported by this After Effects installation. Supported renderers: " +
          available.join(", "),
      );
    }
  }

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.scene_3d");
  }
  try {
    comp.renderer = targetRenderer;
    var res: Record<string, unknown> = {
      action: "set_comp_renderer",
      compName: comp.name,
      renderer: readCompRendererSafe(comp) || targetRenderer,
      rigLayers: [],
      appliedFields: ["renderer"],
      warnings: [],
    };
    if (available) {
      res.availableRenderers = available;
    }
    return res;
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

function hasExplicitLayerSelector(params: Record<string, unknown>): boolean {
  var hasIdx = typeof params.layerIndex === "number";
  var hasName = typeof params.layerName === "string" && params.layerName.length > 0;
  return hasIdx || hasName;
}

function handleSetupCamera(
  comp: AeCompItem,
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var lensCount = 0;
  if (typeof params.zoom === "number") {
    lensCount += 1;
  }
  if (typeof params.focalLength === "number") {
    lensCount += 1;
  }
  if (typeof params.fovDegrees === "number") {
    lensCount += 1;
  }
  if (lensCount > 1) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "Provide at most one of zoom, focalLength, or fovDegrees",
    );
  }

  var shouldCreate = params.createLayer === true || !hasExplicitLayerSelector(params);
  var existingCam: AeLayer | null = null;
  if (!shouldCreate) {
    existingCam = resolveLayer(comp, params as LayerSelector);
    if (detectLayerType(existingCam) !== "camera") {
      throw makeHostError("ERR_HOST_EXECUTION", "Target layer is not a CameraLayer");
    }
  } else {
    if (typeof comp.layers.addCamera !== "function") {
      throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support addCamera()");
    }
  }

  var focusTarget = resolveOptionalTargetLayer(
    comp,
    params.focusOnLayerIndex,
    params.focusOnLayerName,
    "focusOn",
  );
  var lookAtTarget = resolveOptionalTargetLayer(
    comp,
    params.lookAtLayerIndex,
    params.lookAtLayerName,
    "lookAt",
  );

  var appliedFields: string[] = [];
  var warnings: string[] = [];

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.scene_3d");
  }
  try {
    var cam: AeLayer;
    if (shouldCreate) {
      var camName =
        typeof params.newLayerName === "string" && params.newLayerName.length > 0
          ? params.newLayerName
          : "Camera 1";
      cam = comp.layers.addCamera!(camName, [comp.width / 2, comp.height / 2]);
      appliedFields.push("createLayer");
    } else {
      cam = existingCam!;
    }

    if (typeof params.cameraType === "string") {
      if (typeof AutoOrientType !== "undefined" && AutoOrientType) {
        if (params.cameraType === "one_node") {
          cam.autoOrient = AutoOrientType.NO_AUTO_ORIENT;
          appliedFields.push("cameraType");
        } else if (params.cameraType === "two_node") {
          cam.autoOrient = AutoOrientType.CAMERA_OR_POINT_OF_INTEREST;
          appliedFields.push("cameraType");
        }
      }
    }

    var oneNode = isOneNodeCamera(cam, params.cameraType);
    var camOpts = cam.property("ADBE Camera Options Group") as AePropertyGroup | null;
    var transform = cam.property("ADBE Transform Group") as AePropertyGroup | null;

    var filmSizeMm =
      typeof params.filmSizeMm === "number" && params.filmSizeMm > 0 ? params.filmSizeMm : 36;
    if (typeof params.zoom === "number") {
      setPropOnGroup(camOpts, "ADBE Camera Zoom", params.zoom);
      appliedFields.push("zoom");
    } else if (typeof params.focalLength === "number") {
      var computedZoom = (params.focalLength / filmSizeMm) * comp.width;
      setPropOnGroup(camOpts, "ADBE Camera Zoom", computedZoom);
      appliedFields.push("focalLength");
    } else if (typeof params.fovDegrees === "number") {
      var fovZoom = comp.width / 2 / Math.tan((params.fovDegrees * Math.PI) / 360);
      setPropOnGroup(camOpts, "ADBE Camera Zoom", fovZoom);
      appliedFields.push("fovDegrees");
    }

    var dofApplied = false;
    if (typeof params.depthOfField === "boolean") {
      setPropOnGroup(camOpts, "ADBE Camera Depth of Field", params.depthOfField ? 1 : 0);
      appliedFields.push("depthOfField");
      dofApplied = true;
    }
    if (typeof params.focusDistance === "number") {
      setPropOnGroup(camOpts, "ADBE Camera Focus Distance", params.focusDistance);
      appliedFields.push("focusDistance");
    }
    if (typeof params.aperture === "number") {
      setPropOnGroup(camOpts, "ADBE Camera Aperture", params.aperture);
      appliedFields.push("aperture");
    }
    if (typeof params.blurLevel === "number") {
      setPropOnGroup(camOpts, "ADBE Camera Blur Level", params.blurLevel);
      appliedFields.push("blurLevel");
    }

    if (focusTarget) {
      if (params.depthOfField !== false) {
        setPropOnGroup(camOpts, "ADBE Camera Depth of Field", 1);
        if (!dofApplied) {
          appliedFields.push("depthOfField");
        }
      }
      var focusProp = getPropOnGroup(camOpts, "ADBE Camera Focus Distance");
      if (focusProp) {
        var quotedFocusName = jsonStringify(focusTarget.name);
        focusProp.expression =
          "var _t = thisComp.layer(" +
          quotedFocusName +
          ");\nlength(toWorld([0, 0, 0]), _t.toWorld(_t.anchorPoint));";
        focusProp.expressionEnabled = true;
        appliedFields.push("focusOnLayer");
      }
    }

    var posVec = toVec3(params.position);
    if (posVec) {
      setPropOnGroup(transform, "ADBE Position", posVec);
      appliedFields.push("position");
    }

    var poiVec = toVec3(params.pointOfInterest);
    if (poiVec) {
      if (oneNode) {
        warnings.push(
          "Skipped pointOfInterest because target camera is a one_node camera (pointOfInterest applies only to two_node cameras).",
        );
      } else {
        setPropOnGroup(transform, "ADBE Anchor Point", poiVec);
        appliedFields.push("pointOfInterest");
      }
    }

    if (lookAtTarget) {
      var quotedLookAtName = jsonStringify(lookAtTarget.name);
      if (oneNode) {
        var orientProp = getPropOnGroup(transform, "ADBE Orientation");
        if (orientProp) {
          orientProp.expression =
            "var _t = thisComp.layer(" +
            quotedLookAtName +
            ");\nlookAt(toWorld([0, 0, 0]), _t.toWorld(_t.anchorPoint));";
          orientProp.expressionEnabled = true;
          appliedFields.push("lookAtLayer");
        }
      } else {
        var poiProp = getPropOnGroup(transform, "ADBE Anchor Point");
        if (poiProp) {
          poiProp.expression =
            "var _t = thisComp.layer(" + quotedLookAtName + ");\n_t.toWorld(_t.anchorPoint);";
          poiProp.expressionEnabled = true;
          appliedFields.push("lookAtLayer");
        }
      }
    }

    return {
      action: "setup_camera",
      compName: comp.name,
      layer: summarizeLayer(cam),
      rigLayers: [],
      appliedFields: appliedFields,
      warnings: warnings,
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

function euclideanDistance3d(a: number[], b: number[]): number {
  var dx = b[0]! - a[0]!;
  var dy = b[1]! - a[1]!;
  var dz = b[2]! - a[2]!;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function readLayerPosition3dAtTime(comp: AeCompItem, layer: AeLayer, time: number): number[] {
  var tf = layer.property("ADBE Transform Group") as AePropertyGroup | null;
  var pos = getPropOnGroup(tf, "ADBE Position");
  return readVec3AtTime(pos, time, [comp.width / 2, comp.height / 2, 0]);
}

function handleCameraMove(
  comp: AeCompItem,
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var moveType = typeof params.moveType === "string" ? params.moveType : "";
  var validMove =
    moveType === "dolly" ||
    moveType === "truck" ||
    moveType === "pedestal" ||
    moveType === "orbit" ||
    moveType === "rack_focus" ||
    moveType === "waypoints";
  if (!validMove) {
    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported camera_move moveType: " + moveType);
  }

  var shouldCreate = params.createLayer === true;
  var existingCam: AeLayer | null = null;
  if (!shouldCreate) {
    existingCam = resolveLayer(comp, params as LayerSelector);
    if (detectLayerType(existingCam) !== "camera") {
      throw makeHostError("ERR_HOST_EXECUTION", "Target layer is not a CameraLayer");
    }
  } else {
    if (typeof comp.layers.addCamera !== "function") {
      throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support addCamera()");
    }
  }

  var fromLayer: AeLayer | null = null;
  var toLayer: AeLayer | null = null;
  if (moveType === "rack_focus") {
    var hasFromDist = typeof params.fromFocusDistance === "number";
    var hasToDist = typeof params.toFocusDistance === "number";
    if (!hasFromDist) {
      fromLayer = resolveOptionalTargetLayer(
        comp,
        params.fromLayerIndex,
        params.fromLayerName,
        "from",
      );
      if (!fromLayer) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "rack_focus requires fromFocusDistance, fromLayerIndex, or fromLayerName",
        );
      }
    }
    if (!hasToDist) {
      toLayer = resolveOptionalTargetLayer(comp, params.toLayerIndex, params.toLayerName, "to");
      if (!toLayer) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "rack_focus requires toFocusDistance, toLayerIndex, or toLayerName",
        );
      }
    }
  }

  if (moveType === "waypoints") {
    if (!isArray(params.waypoints) || params.waypoints.length < 2) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "waypoints moveType requires at least 2 waypoint entries",
      );
    }
  }

  var t0 = typeof params.startTime === "number" ? params.startTime : comp.time;
  var duration = typeof params.duration === "number" && params.duration > 0 ? params.duration : 2;
  var t1 = t0 + duration;
  var easeMode = typeof params.ease === "string" ? params.ease : "ease_in_out";
  var lockPoi = params.lockPointOfInterest === true;

  var appliedFields: string[] = [];
  var warnings: string[] = [];
  var rigLayerObjs: AeLayer[] = [];
  var keyframesSet = 0;

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.scene_3d");
  }
  try {
    var cam: AeLayer;
    if (shouldCreate) {
      var camName =
        typeof params.newLayerName === "string" && params.newLayerName.length > 0
          ? params.newLayerName
          : "Camera 1";
      cam = comp.layers.addCamera!(camName, [comp.width / 2, comp.height / 2]);
      appliedFields.push("createLayer");
    } else {
      cam = existingCam!;
    }

    var transform = cam.property("ADBE Transform Group") as AePropertyGroup | null;
    var camOpts = cam.property("ADBE Camera Options Group") as AePropertyGroup | null;
    var posProp = getPropOnGroup(transform, "ADBE Position");
    var poiProp = getPropOnGroup(transform, "ADBE Anchor Point");
    var oneNode = isOneNodeCamera(cam, undefined);

    if (moveType === "dolly" || moveType === "truck" || moveType === "pedestal") {
      if (!posProp) {
        throw makeHostError("ERR_HOST_EXECUTION", "Camera layer missing ADBE Position property");
      }
      var startPos = readVec3AtTime(posProp, t0, [comp.width / 2, comp.height / 2, -1500]);
      var dist = typeof params.distance === "number" ? params.distance : 300;
      var dx = moveType === "truck" ? dist : 0;
      var dy = moveType === "pedestal" ? dist : 0;
      var dz = moveType === "dolly" ? dist : 0;
      var endPos = [startPos[0]! + dx, startPos[1]! + dy, startPos[2]! + dz];

      setSpatialKeyLinearTangents(posProp, t0, startPos, easeMode);
      setSpatialKeyLinearTangents(posProp, t1, endPos, easeMode);
      disableSpatialBezierAtTime(posProp, t0);
      disableSpatialBezierAtTime(posProp, t1);
      keyframesSet += 2;

      var canMovePoi = !lockPoi && !oneNode && poiProp !== null && !poiProp.expressionEnabled;
      if (canMovePoi && poiProp) {
        var startPoi = readVec3AtTime(poiProp, t0, [comp.width / 2, comp.height / 2, 0]);
        var endPoi = [startPoi[0]! + dx, startPoi[1]! + dy, startPoi[2]! + dz];
        setSpatialKeyLinearTangents(poiProp, t0, startPoi, easeMode);
        setSpatialKeyLinearTangents(poiProp, t1, endPoi, easeMode);
        disableSpatialBezierAtTime(poiProp, t0);
        disableSpatialBezierAtTime(poiProp, t1);
        keyframesSet += 2;
      }
      appliedFields.push(moveType);
    } else if (moveType === "orbit") {
      var orbitCenter = toVec3(params.orbitCenter);
      if (!orbitCenter) {
        orbitCenter = [comp.width / 2, comp.height / 2, 0];
      }
      var yawNull = comp.layers.addNull(comp.duration);
      yawNull.name = cam.name + "_Orbit_Yaw";
      yawNull.threeDLayer = true;
      var yawTf = yawNull.property("ADBE Transform Group") as AePropertyGroup | null;
      setPropOnGroup(yawTf, "ADBE Position", orbitCenter);

      var pitchNull = comp.layers.addNull(comp.duration);
      pitchNull.name = cam.name + "_Orbit_Pitch";
      pitchNull.threeDLayer = true;
      var pitchTf = pitchNull.property("ADBE Transform Group") as AePropertyGroup | null;
      setPropOnGroup(pitchTf, "ADBE Position", orbitCenter);

      pitchNull.parent = yawNull;
      cam.parent = pitchNull;

      var yawDeg = typeof params.yawDegrees === "number" ? params.yawDegrees : 45;
      var yawRotProp = getPropOnGroup(yawTf, "ADBE Rotate Y");
      if (yawRotProp) {
        setScalarKey(yawRotProp, t0, 0, easeMode);
        setScalarKey(yawRotProp, t1, yawDeg, easeMode);
        keyframesSet += 2;
      }

      if (typeof params.pitchDegrees === "number" && params.pitchDegrees !== 0) {
        var pitchRotProp = getPropOnGroup(pitchTf, "ADBE Rotate X");
        if (pitchRotProp) {
          setScalarKey(pitchRotProp, t0, 0, easeMode);
          setScalarKey(pitchRotProp, t1, params.pitchDegrees, easeMode);
          keyframesSet += 2;
          appliedFields.push("pitchDegrees");
        }
      }

      rigLayerObjs.push(yawNull);
      rigLayerObjs.push(pitchNull);
      appliedFields.push("orbit");
      appliedFields.push("yawDegrees");
    } else if (moveType === "rack_focus") {
      setPropOnGroup(camOpts, "ADBE Camera Depth of Field", 1);
      appliedFields.push("depthOfField");
      if (typeof params.aperture === "number") {
        setPropOnGroup(camOpts, "ADBE Camera Aperture", params.aperture);
        appliedFields.push("aperture");
      }
      if (typeof params.blurLevel === "number") {
        setPropOnGroup(camOpts, "ADBE Camera Blur Level", params.blurLevel);
        appliedFields.push("blurLevel");
      }

      var fromDist: number;
      if (typeof params.fromFocusDistance === "number") {
        fromDist = params.fromFocusDistance;
      } else {
        var camPos0 = readVec3AtTime(posProp, t0, [comp.width / 2, comp.height / 2, -1500]);
        var fromPos0 = readLayerPosition3dAtTime(comp, fromLayer!, t0);
        fromDist = euclideanDistance3d(camPos0, fromPos0);
        if (fromDist <= 0) {
          fromDist = 1;
        }
      }

      var toDist: number;
      if (typeof params.toFocusDistance === "number") {
        toDist = params.toFocusDistance;
      } else {
        var camPos1 = readVec3AtTime(posProp, t1, [comp.width / 2, comp.height / 2, -1500]);
        var toPos1 = readLayerPosition3dAtTime(comp, toLayer!, t1);
        toDist = euclideanDistance3d(camPos1, toPos1);
        if (toDist <= 0) {
          toDist = 1;
        }
      }

      var focusDistProp = getPropOnGroup(camOpts, "ADBE Camera Focus Distance");
      if (!focusDistProp) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "Camera layer missing ADBE Camera Focus Distance property",
        );
      }
      setScalarKey(focusDistProp, t0, fromDist, easeMode);
      setScalarKey(focusDistProp, t1, toDist, easeMode);
      keyframesSet += 2;
      appliedFields.push("rack_focus");
    } else if (moveType === "waypoints") {
      if (!posProp) {
        throw makeHostError("ERR_HOST_EXECUTION", "Camera layer missing ADBE Position property");
      }
      var rawWaypoints = params.waypoints as Array<Record<string, unknown>>;
      var sortedWaypoints: Array<Record<string, unknown>> = [];
      for (var w = 0; w < rawWaypoints.length; w += 1) {
        var entry = rawWaypoints[w];
        if (entry && typeof entry === "object") {
          sortedWaypoints.push(entry);
        }
      }
      sortedWaypoints.sort(function (a, b) {
        return Number(a.time) - Number(b.time);
      });

      var zoomProp = getPropOnGroup(camOpts, "ADBE Camera Zoom");
      var wpFocusProp = getPropOnGroup(camOpts, "ADBE Camera Focus Distance");
      var posTimes: number[] = [];
      var poiTimes: number[] = [];

      for (var wi = 0; wi < sortedWaypoints.length; wi += 1) {
        var wp = sortedWaypoints[wi]!;
        var wpTime = Number(wp.time);
        var wpPos = toVec3(wp.position);
        if (wpPos) {
          setSpatialKeyLinearTangents(posProp, wpTime, wpPos, easeMode);
          posTimes.push(wpTime);
          keyframesSet += 1;
        }
        var wpPoi = toVec3(wp.pointOfInterest);
        if (wpPoi) {
          if (oneNode) {
            warnings.push(
              "Skipped waypoint pointOfInterest at t=" +
                String(wpTime) +
                " because target camera is a one_node camera.",
            );
          } else if (poiProp) {
            setSpatialKeyLinearTangents(poiProp, wpTime, wpPoi, easeMode);
            poiTimes.push(wpTime);
            keyframesSet += 1;
          }
        }
        if (typeof wp.zoom === "number" && zoomProp) {
          setScalarKey(zoomProp, wpTime, wp.zoom, easeMode);
          keyframesSet += 1;
        }
        if (typeof wp.focusDistance === "number" && wpFocusProp) {
          setScalarKey(wpFocusProp, wpTime, wp.focusDistance, easeMode);
          keyframesSet += 1;
        }
      }

      // Final pass ensures AE never re-enables spatial auto-bezier on adjacent keys during insertion
      for (var pt = 0; pt < posTimes.length; pt += 1) {
        disableSpatialBezierAtTime(posProp, posTimes[pt]!);
      }
      if (poiProp) {
        for (var pit = 0; pit < poiTimes.length; pit += 1) {
          disableSpatialBezierAtTime(poiProp, poiTimes[pit]!);
        }
      }
      appliedFields.push("waypoints");
    }

    if (params.handheld && typeof params.handheld === "object") {
      var hh = params.handheld as Record<string, unknown>;
      var freq = typeof hh.frequency === "number" && hh.frequency > 0 ? hh.frequency : 1.2;
      var amp = typeof hh.amplitude === "number" && hh.amplitude >= 0 ? hh.amplitude : 8;
      var rotAmp =
        typeof hh.rotationAmplitude === "number" && hh.rotationAmplitude >= 0
          ? hh.rotationAmplitude
          : 0.4;

      var shakeNull = comp.layers.addNull(comp.duration);
      shakeNull.name = cam.name + "_Handheld_Rig";
      shakeNull.threeDLayer = true;
      var shakeTf = shakeNull.property("ADBE Transform Group") as AePropertyGroup | null;
      var camPosForRig = readVec3AtTime(posProp, t0, [comp.width / 2, comp.height / 2, -1500]);

      var prevParent = cam.parent;
      shakeNull.parent = prevParent;
      setPropOnGroup(shakeTf, "ADBE Position", camPosForRig);
      cam.parent = shakeNull;

      var shakePosProp = getPropOnGroup(shakeTf, "ADBE Position");
      if (shakePosProp) {
        shakePosProp.expression = "wiggle(" + String(freq) + ", " + String(amp) + ");";
        shakePosProp.expressionEnabled = true;
      }
      if (rotAmp > 0) {
        var shakeRotZProp = getPropOnGroup(shakeTf, "ADBE Rotate Z");
        if (shakeRotZProp) {
          shakeRotZProp.expression = "wiggle(" + String(freq) + ", " + String(rotAmp) + ");";
          shakeRotZProp.expressionEnabled = true;
        }
      }
      rigLayerObjs.push(shakeNull);
      appliedFields.push("handheld");
    }

    var rigSummaries: Array<Record<string, unknown>> = [];
    for (var r = 0; r < rigLayerObjs.length; r += 1) {
      rigSummaries.push(summarizeLayer(rigLayerObjs[r]!));
    }

    return {
      action: "camera_move",
      compName: comp.name,
      layer: summarizeLayer(cam),
      rigLayers: rigSummaries,
      keyframesSet: keyframesSet,
      appliedFields: appliedFields,
      warnings: warnings,
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

function handleSetupLight(
  comp: AeCompItem,
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var shouldCreate = params.createLayer === true || !hasExplicitLayerSelector(params);
  var existingLight: AeLayer | null = null;
  if (!shouldCreate) {
    existingLight = resolveLayer(comp, params as LayerSelector);
    if (detectLayerType(existingLight) !== "light") {
      throw makeHostError("ERR_HOST_EXECUTION", "Target layer is not a LightLayer");
    }
  } else {
    if (typeof comp.layers.addLight !== "function") {
      throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support addLight()");
    }
  }

  var appliedFields: string[] = [];
  var warnings: string[] = [];

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: ae.scene_3d");
  }
  try {
    var light: AeLayer;
    if (shouldCreate) {
      var lightName =
        typeof params.newLayerName === "string" && params.newLayerName.length > 0
          ? params.newLayerName
          : "Light 1";
      light = comp.layers.addLight!(lightName, [comp.width / 2, comp.height / 2]);
      appliedFields.push("createLayer");
    } else {
      light = existingLight!;
    }

    if (typeof params.lightType === "string") {
      var mappedLightType = mapLightTypeEnum(params.lightType);
      if (mappedLightType !== null) {
        light.lightType = mappedLightType;
        appliedFields.push("lightType");
      }
    }

    var effectiveType =
      typeof params.lightType === "string"
        ? params.lightType
        : reverseLightTypeEnum(light.lightType);

    var transform = light.property("ADBE Transform Group") as AePropertyGroup | null;
    var lightOpts = light.property("ADBE Light Options Group") as AePropertyGroup | null;

    var posVec = toVec3(params.position);
    if (posVec) {
      setPropOnGroup(transform, "ADBE Position", posVec);
      appliedFields.push("position");
    }

    var poiVec = toVec3(params.pointOfInterest);
    if (poiVec) {
      if (effectiveType === "point" || effectiveType === "ambient") {
        warnings.push(
          "Skipped pointOfInterest because '" +
            effectiveType +
            "' lights do not support Point of Interest.",
        );
      } else {
        setPropOnGroup(transform, "ADBE Anchor Point", poiVec);
        appliedFields.push("pointOfInterest");
      }
    }

    if (isArray(params.color) && params.color.length >= 3) {
      setPropOnGroup(lightOpts, "ADBE Light Color", [
        Number(params.color[0]),
        Number(params.color[1]),
        Number(params.color[2]),
      ]);
      appliedFields.push("color");
    }

    if (typeof params.intensity === "number") {
      setPropOnGroup(lightOpts, "ADBE Light Intensity", params.intensity);
      appliedFields.push("intensity");
    }

    if (effectiveType === "ambient") {
      var skippedAmbient: string[] = [];
      if (typeof params.castsShadows === "boolean") {
        skippedAmbient.push("castsShadows");
      }
      if (typeof params.shadowDarkness === "number") {
        skippedAmbient.push("shadowDarkness");
      }
      if (typeof params.shadowDiffusion === "number") {
        skippedAmbient.push("shadowDiffusion");
      }
      if (typeof params.coneAngle === "number") {
        skippedAmbient.push("coneAngle");
      }
      if (typeof params.coneFeather === "number") {
        skippedAmbient.push("coneFeather");
      }
      if (typeof params.falloff === "string") {
        skippedAmbient.push("falloff");
      }
      if (typeof params.radius === "number") {
        skippedAmbient.push("radius");
      }
      if (typeof params.falloffDistance === "number") {
        skippedAmbient.push("falloffDistance");
      }
      if (skippedAmbient.length > 0) {
        warnings.push(
          "Skipped unsupported options on ambient light: " +
            skippedAmbient.join(", ") +
            " (ambient lights only support intensity and color).",
        );
      }
    } else {
      if (typeof params.castsShadows === "boolean") {
        setPropOnGroup(lightOpts, "ADBE Casts Shadows", params.castsShadows ? 1 : 0);
        appliedFields.push("castsShadows");
      }
      if (typeof params.shadowDarkness === "number") {
        setPropOnGroup(lightOpts, "ADBE Light Shadow Darkness", params.shadowDarkness);
        appliedFields.push("shadowDarkness");
      }
      if (typeof params.shadowDiffusion === "number") {
        setPropOnGroup(lightOpts, "ADBE Light Shadow Diffusion", params.shadowDiffusion);
        appliedFields.push("shadowDiffusion");
      }

      if (effectiveType === "spot") {
        if (typeof params.coneAngle === "number") {
          setPropOnGroup(lightOpts, "ADBE Light Cone Angle", params.coneAngle);
          appliedFields.push("coneAngle");
        }
        if (typeof params.coneFeather === "number") {
          setPropOnGroup(lightOpts, "ADBE Light Cone Feather", params.coneFeather);
          appliedFields.push("coneFeather");
        }
      } else {
        var skippedCone: string[] = [];
        if (typeof params.coneAngle === "number") {
          skippedCone.push("coneAngle");
        }
        if (typeof params.coneFeather === "number") {
          skippedCone.push("coneFeather");
        }
        if (skippedCone.length > 0) {
          warnings.push(
            "Skipped spot-only cone options on '" +
              effectiveType +
              "' light: " +
              skippedCone.join(", ") +
              ".",
          );
        }
      }

      if (effectiveType === "parallel") {
        var skippedFalloff: string[] = [];
        if (typeof params.falloff === "string") {
          skippedFalloff.push("falloff");
        }
        if (typeof params.radius === "number") {
          skippedFalloff.push("radius");
        }
        if (typeof params.falloffDistance === "number") {
          skippedFalloff.push("falloffDistance");
        }
        if (skippedFalloff.length > 0) {
          warnings.push(
            "Skipped unsupported falloff options on 'parallel' light: " +
              skippedFalloff.join(", ") +
              " (parallel lights do not support distance falloff).",
          );
        }
      } else {
        if (typeof params.falloff === "string") {
          var falloffVal = mapLightFalloffValue(params.falloff);
          if (falloffVal !== null) {
            setPropOnGroup(lightOpts, "ADBE Light falloffType", falloffVal);
            appliedFields.push("falloff");
          }
        }
        if (typeof params.radius === "number") {
          setPropOnGroup(lightOpts, "ADBE Light falloffStart", params.radius);
          appliedFields.push("radius");
        }
        if (typeof params.falloffDistance === "number") {
          setPropOnGroup(lightOpts, "ADBE Light falloffDistance", params.falloffDistance);
          appliedFields.push("falloffDistance");
        }
      }
    }

    return {
      action: "setup_light",
      compName: comp.name,
      layer: summarizeLayer(light),
      rigLayers: [],
      appliedFields: appliedFields,
      warnings: warnings,
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handleScene3d(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);
  var action = typeof params.action === "string" ? params.action : "";

  if (action === "inspect_scene") {
    return handleInspectScene(comp);
  }
  if (action === "set_comp_renderer") {
    return handleSetCompRenderer(comp, params, options);
  }
  if (action === "setup_camera") {
    return handleSetupCamera(comp, params, options);
  }
  if (action === "camera_move") {
    return handleCameraMove(comp, params, options);
  }
  if (action === "setup_light") {
    return handleSetupLight(comp, params, options);
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.scene_3d action: " + action);
}
