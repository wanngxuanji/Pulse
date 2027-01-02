/* eslint-disable no-var */
import {
  detectLayerType,
  isArray,
  isCompItem,
  makeHostError,
  requireProject,
  resolveComp,
  resolveLayer,
  summarizeComp,
  summarizeLayer,
  type CompSelector,
  type LayerSelector,
} from "./introspect";
import {
  applyTextStyleToDocument,
  clampEaseInfluence,
  resetNeutralTextDocument,
  type UndoGroupOptions,
} from "./pro-motion";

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
  var rawInfluence = typeof easeSpec.influence === "number" ? easeSpec.influence : 33.33;
  var influence = clampEaseInfluence(rawInfluence);
  var out: AeKeyframeEaseInstance[] = [];
  for (var i = 0; i < dimensions; i += 1) {
    out.push(new KeyframeEase(speed, influence));
  }
  return out;
}

function defaultEaseArray(
  dimensions: number,
  influenceOverride?: number,
): AeKeyframeEaseInstance[] {
  var rawInf = typeof influenceOverride === "number" ? influenceOverride : 33.33;
  var inf = clampEaseInfluence(rawInf);
  var out: AeKeyframeEaseInstance[] = [];
  for (var i = 0; i < dimensions; i += 1) {
    out.push(new KeyframeEase(0, inf));
  }
  return out;
}

function mapLightType(value: string): number | null {
  if (typeof LightType === "undefined" || !LightType) {
    return null;
  }
  if (value === "parallel") return LightType.PARALLEL;
  if (value === "spot") return LightType.SPOT;
  if (value === "point") return LightType.POINT;
  if (value === "ambient") return LightType.AMBIENT;
  return null;
}

function setPropOnGroup(group: AePropertyGroup | null, matchName: string, value: unknown): void {
  if (!group) {
    return;
  }
  var prop = group.property(matchName);
  if (prop && prop.propertyType === PropertyType.PROPERTY) {
    (prop as AeProperty).setValue(value);
  }
}

function buildShapeLayerContents(layer: AeLayer, spec: Record<string, unknown>): void {
  var rootVectors = layer.property("ADBE Root Vectors Group") as AePropertyGroup | null;
  if (!rootVectors) {
    throw makeHostError("ERR_HOST_EXECUTION", "Shape layer missing ADBE Root Vectors Group");
  }
  var vectorGroup = rootVectors.addProperty("ADBE Vector Group") as AePropertyGroup;
  var contents = vectorGroup.property("ADBE Vectors Group") as AePropertyGroup | null;
  if (!contents) {
    throw makeHostError("ERR_HOST_EXECUTION", "Vector group missing ADBE Vectors Group");
  }

  var shapeType = typeof spec.type === "string" ? spec.type : "rect";
  if (shapeType === "rect") {
    var rect = contents.addProperty("ADBE Vector Shape - Rect") as AePropertyGroup;
    if (isArray(spec.size)) {
      setPropOnGroup(rect, "ADBE Vector Rect Size", spec.size);
    }
    if (isArray(spec.position)) {
      setPropOnGroup(rect, "ADBE Vector Rect Position", spec.position);
    }
    if (typeof spec.roundness === "number") {
      setPropOnGroup(rect, "ADBE Vector Rect Roundness", spec.roundness);
    }
  } else if (shapeType === "ellipse") {
    var ellipse = contents.addProperty("ADBE Vector Shape - Ellipse") as AePropertyGroup;
    if (isArray(spec.size)) {
      setPropOnGroup(ellipse, "ADBE Vector Ellipse Size", spec.size);
    }
    if (isArray(spec.position)) {
      setPropOnGroup(ellipse, "ADBE Vector Ellipse Position", spec.position);
    }
  } else if (shapeType === "star" || shapeType === "polygon") {
    var star = contents.addProperty("ADBE Vector Shape - Star") as AePropertyGroup;
    setPropOnGroup(star, "ADBE Vector Star Type", shapeType === "star" ? 1 : 2);
    if (typeof spec.points === "number") {
      setPropOnGroup(star, "ADBE Vector Star Points", spec.points);
    }
    if (isArray(spec.position)) {
      setPropOnGroup(star, "ADBE Vector Star Position", spec.position);
    }
    if (typeof spec.outerRadius === "number") {
      setPropOnGroup(star, "ADBE Vector Star Outer Radius", spec.outerRadius);
    }
    if (shapeType === "star" && typeof spec.innerRadius === "number") {
      setPropOnGroup(star, "ADBE Vector Star Inner Radius", spec.innerRadius);
    }
  } else if (shapeType === "path") {
    var pathGroup = contents.addProperty("ADBE Vector Shape - Group") as AePropertyGroup;
    var shapeObj = new Shape();
    var verts: number[][] = [];
    var inTans: number[][] = [];
    var outTans: number[][] = [];
    if (isArray(spec.vertices)) {
      for (var i = 0; i < spec.vertices.length; i += 1) {
        var pt = spec.vertices[i];
        if (isArray(pt) && pt.length >= 2) {
          verts.push([Number(pt[0]), Number(pt[1])]);
        }
      }
    }
    if (isArray(spec.inTangents)) {
      for (var ti = 0; ti < spec.inTangents.length; ti += 1) {
        var inPt = spec.inTangents[ti];
        if (isArray(inPt) && inPt.length >= 2) {
          inTans.push([Number(inPt[0]), Number(inPt[1])]);
        }
      }
    }
    if (isArray(spec.outTangents)) {
      for (var to = 0; to < spec.outTangents.length; to += 1) {
        var outPt = spec.outTangents[to];
        if (isArray(outPt) && outPt.length >= 2) {
          outTans.push([Number(outPt[0]), Number(outPt[1])]);
        }
      }
    }
    shapeObj.vertices = verts;
    shapeObj.inTangents = inTans;
    shapeObj.outTangents = outTans;
    shapeObj.closed = spec.closed !== false;
    setPropOnGroup(pathGroup, "ADBE Vector Shape", shapeObj);
  } else {
    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported shapeSpec type: " + shapeType);
  }

  if (isArray(spec.fillColor) || typeof spec.fillOpacity === "number") {
    var fill = contents.addProperty("ADBE Vector Graphic - Fill") as AePropertyGroup;
    if (isArray(spec.fillColor)) {
      setPropOnGroup(fill, "ADBE Vector Fill Color", spec.fillColor);
    }
    if (typeof spec.fillOpacity === "number") {
      setPropOnGroup(fill, "ADBE Vector Fill Opacity", spec.fillOpacity);
    }
  }

  if (
    isArray(spec.strokeColor) ||
    typeof spec.strokeWidth === "number" ||
    typeof spec.strokeOpacity === "number"
  ) {
    var stroke = contents.addProperty("ADBE Vector Graphic - Stroke") as AePropertyGroup;
    if (isArray(spec.strokeColor)) {
      setPropOnGroup(stroke, "ADBE Vector Stroke Color", spec.strokeColor);
    }
    if (typeof spec.strokeWidth === "number") {
      setPropOnGroup(stroke, "ADBE Vector Stroke Width", spec.strokeWidth);
    }
    if (typeof spec.strokeOpacity === "number") {
      setPropOnGroup(stroke, "ADBE Vector Stroke Opacity", spec.strokeOpacity);
    }
  }
}

function findOrImportFootage(project: AeProject, footagePath: string): AeItem {
  var targetLower = footagePath.toLowerCase();
  for (var i = 1; i <= project.numItems; i += 1) {
    var item = project.item(i);
    if (item && item.file && typeof item.file.fsName === "string") {
      if (item.file.fsName.toLowerCase() === targetLower) {
        return item;
      }
    }
  }

  var fileObj = new File(footagePath);
  if (fileObj.exists === false) {
    throw makeHostError("ERR_HOST_EXECUTION", "Footage file not found: " + footagePath);
  }
  if (typeof project.importFile !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "Project does not support importFile()");
  }
  var importOpts = new ImportOptions(fileObj);
  return project.importFile(importOpts);
}

function findExistingEffect(
  effectsParade: AePropertyGroup,
  params: Record<string, unknown>,
): AePropertyGroup {
  if (typeof params.effectIndex === "number") {
    if (params.effectIndex < 1 || params.effectIndex > effectsParade.numProperties) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Effect index out of range: " + String(params.effectIndex),
      );
    }
    var byIdx = effectsParade.property(params.effectIndex) as AePropertyGroup | null;
    if (!byIdx) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Effect not found at index " + String(params.effectIndex),
      );
    }
    return byIdx;
  }

  var targetMatch =
    typeof params.matchName === "string" && params.matchName.length > 0
      ? params.matchName.toLowerCase()
      : "";
  var targetDisplay =
    typeof params.displayName === "string" && params.displayName.length > 0
      ? params.displayName.toLowerCase()
      : "";

  for (var i = 1; i <= effectsParade.numProperties; i += 1) {
    var eff = effectsParade.property(i) as AePropertyGroup | null;
    if (!eff) {
      continue;
    }
    var mn = String(eff.matchName || "").toLowerCase();
    var dn = String(eff.name || "").toLowerCase();
    var matchedByMatchName = targetMatch.length > 0 && mn === targetMatch;
    var matchedByDisplay =
      targetDisplay.length > 0 && (dn === targetDisplay || mn === targetDisplay);
    if (matchedByMatchName || matchedByDisplay) {
      return eff;
    }
  }
  throw makeHostError("ERR_HOST_EXECUTION", "Target effect not found on layer");
}

function findEffectParam(effect: AePropertyGroup, paramKey: string): AeProperty | null {
  var direct = effect.property(paramKey);
  if (direct && direct.propertyType === PropertyType.PROPERTY) {
    return direct as AeProperty;
  }
  var lower = paramKey.toLowerCase();
  var count = typeof effect.numProperties === "number" ? effect.numProperties : 0;
  for (var i = 1; i <= count; i += 1) {
    var child = effect.property(i);
    if (!child || child.propertyType !== PropertyType.PROPERTY) {
      continue;
    }
    if (
      String(child.name || "").toLowerCase() === lower ||
      String(child.matchName || "").toLowerCase() === lower
    ) {
      return child as AeProperty;
    }
  }
  return null;
}

function hasGaussianBlurRepeatEdgeOverride(paramMap: Record<string, unknown> | undefined): boolean {
  if (!paramMap) {
    return false;
  }
  for (var key in paramMap) {
    if (!Object.prototype.hasOwnProperty.call(paramMap, key)) {
      continue;
    }
    var lower = key.toLowerCase();
    if (lower === "repeat edge pixels" || lower === "adbe gaussian blur 2-0003") {
      return true;
    }
  }
  return false;
}

function isGaussianBlurMatchOrName(matchName: string, effect: AePropertyGroup): boolean {
  var m = String(matchName || "").toLowerCase();
  var em = String(effect.matchName || "").toLowerCase();
  var en = String(effect.name || "").toLowerCase();
  return (
    m === "adbe gaussian blur 2" ||
    m === "gaussian blur" ||
    em === "adbe gaussian blur 2" ||
    en === "gaussian blur"
  );
}

function applyEffectParams(
  effect: AePropertyGroup,
  comp: AeCompItem,
  paramMap: Record<string, unknown>,
): string[] {
  var applied: string[] = [];
  for (var key in paramMap) {
    if (!Object.prototype.hasOwnProperty.call(paramMap, key)) {
      continue;
    }
    var targetProp = findEffectParam(effect, key);
    if (!targetProp) {
      throw makeHostError("ERR_INVALID_PARAMS", "Effect parameter not found: " + key);
    }
    var val = paramMap[key];
    try {
      if (targetProp.numKeys > 0) {
        targetProp.setValueAtTime(comp.time, val);
      } else {
        targetProp.setValue(val);
      }
    } catch (err) {
      var msg =
        err && typeof err === "object" && "message" in err
          ? String((err as Error).message)
          : String(err);
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Failed to set effect parameter '" + key + "': " + msg,
      );
    }
    applied.push(key);
  }
  return applied;
}

function buildSpringOrBounceExpression(
  mode: string,
  springConfig: Record<string, unknown> | undefined,
): string {
  var k =
    springConfig && typeof springConfig.stiffness === "number" && springConfig.stiffness > 0
      ? springConfig.stiffness
      : 180;
  var c =
    springConfig && typeof springConfig.damping === "number" && springConfig.damping > 0
      ? springConfig.damping
      : 14;
  var m =
    springConfig && typeof springConfig.mass === "number" && springConfig.mass > 0
      ? springConfig.mass
      : 1;

  var wave = mode === "bounce" ? "Math.abs(Math.sin(wd * t))" : "Math.sin(wd * t)";

  return [
    "// Pulse deterministic " +
      mode +
      " (stiffness=" +
      String(k) +
      ", damping=" +
      String(c) +
      ", mass=" +
      String(m) +
      ")",
    "var k = " + String(k) + ";",
    "var c = " + String(c) + ";",
    "var m = " + String(m) + ";",
    "var n = 0;",
    "if (numKeys > 0) {",
    "  n = nearestKey(time).index;",
    "  if (key(n).time > time) { n--; }",
    "}",
    "if (n === 0) {",
    "  value;",
    "} else {",
    "  var t = time - key(n).time;",
    "  var v = velocityAtTime(key(n).time - thisComp.frameDuration / 10);",
    "  var decay = c / (2 * m);",
    "  var w0 = Math.sqrt(k / m);",
    "  var wd = Math.sqrt(Math.max(0.0001, w0 * w0 - decay * decay));",
    "  value + v * (" + wave + " / Math.exp(decay * t) / wd);",
    "}",
  ].join("\n");
}

export function handleCreateComp(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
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

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var comp = project.items.addComp(name, width, height, pixelAspect, duration, frameRate);
    if (openInViewer && typeof comp.openInViewer === "function") {
      comp.openInViewer();
    }
    return {
      comp: summarizeComp(comp),
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handleAddLayer(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.add_layer";
  var project = requireProject();
  var comp = resolveComp(params as CompSelector);
  var kind = typeof params.kind === "string" ? params.kind : "";
  var name = typeof params.name === "string" ? params.name : "";
  if (name.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Layer name is required");
  }
  var duration = typeof params.duration === "number" ? params.duration : comp.duration;
  var pixelAspect =
    typeof comp.pixelAspect === "number" && comp.pixelAspect > 0 ? comp.pixelAspect : 1;

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var layer: AeLayer;
    if (kind === "solid") {
      var color = isArray(params.color) ? (params.color as number[]) : [0.5, 0.5, 0.5];
      layer = comp.layers.addSolid(color, name, comp.width, comp.height, pixelAspect, duration);
    } else if (kind === "text") {
      var textVal = typeof params.text === "string" ? params.text : name;
      if (isArray(params.boxSize) && params.boxSize.length >= 2) {
        if (typeof comp.layers.addBoxText !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support addBoxText()");
        }
        layer = comp.layers.addBoxText([Number(params.boxSize[0]), Number(params.boxSize[1])]);
      } else {
        layer = comp.layers.addText(textVal);
      }
      layer.name = name;

      var textProps = layer.property("ADBE Text Properties") as AePropertyGroup | null;
      var srcTextProp = textProps
        ? (textProps.property("ADBE Text Document") as AeProperty | null)
        : null;
      if (srcTextProp && srcTextProp.value && typeof srcTextProp.value === "object") {
        var doc = srcTextProp.value as AeTextDocument;
        resetNeutralTextDocument(doc, textVal);
        if (params.textStyle && typeof params.textStyle === "object") {
          applyTextStyleToDocument(doc, params.textStyle as Record<string, unknown>);
        }
        srcTextProp.setValue(doc);
      }
    } else if (kind === "shape") {
      layer = comp.layers.addShape();
      layer.name = name;
      if (params.shapeSpec && typeof params.shapeSpec === "object") {
        buildShapeLayerContents(layer, params.shapeSpec as Record<string, unknown>);
      }
    } else if (kind === "null") {
      layer = comp.layers.addNull(duration);
      layer.name = name;
    } else if (kind === "adjustment") {
      layer = comp.layers.addSolid([1, 1, 1], name, comp.width, comp.height, pixelAspect, duration);
      layer.adjustmentLayer = true;
    } else if (kind === "camera") {
      if (typeof comp.layers.addCamera !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support addCamera()");
      }
      layer = comp.layers.addCamera(name, [comp.width / 2, comp.height / 2]);
      if (typeof params.focalLength === "number" && params.focalLength > 0) {
        var camOpts = layer.property("ADBE Camera Options Group") as AePropertyGroup | null;
        if (camOpts) {
          var zoomProp = camOpts.property("ADBE Camera Zoom") as AeProperty | null;
          if (zoomProp) {
            zoomProp.setValue((params.focalLength / 36) * comp.width);
          }
        }
      }
    } else if (kind === "light") {
      if (typeof comp.layers.addLight !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support addLight()");
      }
      layer = comp.layers.addLight(name, [comp.width / 2, comp.height / 2]);
      if (typeof params.lightType === "string") {
        var lt = mapLightType(params.lightType);
        if (lt !== null) {
          layer.lightType = lt;
        }
      }
      if (isArray(params.color)) {
        var lightOpts = layer.property("ADBE Light Options Group") as AePropertyGroup | null;
        setPropOnGroup(lightOpts, "ADBE Light Color", params.color);
      }
    } else if (kind === "precomp") {
      if (typeof params.sourceCompId !== "number") {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "sourceCompId is required when kind is 'precomp'",
        );
      }
      var sourceComp: AeCompItem | null = null;
      for (var cIdx = 1; cIdx <= project.numItems; cIdx += 1) {
        var candidate = project.item(cIdx);
        if (isCompItem(candidate) && candidate.id === params.sourceCompId) {
          sourceComp = candidate;
          break;
        }
      }
      if (!sourceComp) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "Source composition not found with id " + String(params.sourceCompId),
        );
      }
      if (typeof comp.layers.add !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support layers.add()");
      }
      layer = comp.layers.add(sourceComp, duration);
      layer.name = name;
    } else if (kind === "footage") {
      if (typeof params.footagePath !== "string" || params.footagePath.length === 0) {
        throw makeHostError("ERR_INVALID_PARAMS", "footagePath is required when kind is 'footage'");
      }
      var footageItem = findOrImportFootage(project, params.footagePath);
      if (typeof comp.layers.add !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support layers.add()");
      }
      layer = comp.layers.add(footageItem, duration);
      layer.name = name;
    } else {
      throw makeHostError("ERR_INVALID_PARAMS", "Unsupported layer kind: " + kind);
    }

    if (typeof params.threeD === "boolean" && kind !== "camera" && kind !== "light") {
      layer.threeDLayer = params.threeD;
    }
    var transformGroup = layer.property("ADBE Transform Group") as AePropertyGroup | null;
    if (isArray(params.anchorPoint)) {
      setPropOnGroup(transformGroup, "ADBE Anchor Point", params.anchorPoint);
    }
    if (isArray(params.position)) {
      setPropOnGroup(transformGroup, "ADBE Position", params.position);
    }
    if (typeof params.inPoint === "number") {
      layer.inPoint = params.inPoint;
    }
    if (typeof params.outPoint === "number") {
      layer.outPoint = params.outPoint;
    }

    return {
      compName: comp.name,
      layer: summarizeLayer(layer),
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handleApplyEffect(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.apply_effect";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);
  var action = typeof params.action === "string" ? params.action : "add";

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var effectsParade = layer.property("ADBE Effect Parade") as AePropertyGroup | null;
    if (!effectsParade) {
      throw makeHostError("ERR_HOST_EXECUTION", "Target layer does not support effects");
    }

    if (action === "add") {
      var presetPath = typeof params.presetPath === "string" ? params.presetPath : "";
      if (presetPath.length > 0) {
        if (typeof layer.applyPreset !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support applyPreset()");
        }
        var presetFile = new File(presetPath);
        if (presetFile.exists === false) {
          throw makeHostError("ERR_HOST_EXECUTION", "Preset file (.ffx) not found: " + presetPath);
        }
        var beforeCount =
          typeof effectsParade.numProperties === "number" ? effectsParade.numProperties : 0;
        layer.applyPreset(presetFile);
        var afterCount =
          typeof effectsParade.numProperties === "number" ? effectsParade.numProperties : 0;
        var presetEffect =
          afterCount > beforeCount
            ? (effectsParade.property(afterCount) as AePropertyGroup | null)
            : null;
        var presetParamsApplied: string[] = [];
        if (presetEffect && params.params && typeof params.params === "object") {
          try {
            presetParamsApplied = applyEffectParams(
              presetEffect,
              comp,
              params.params as Record<string, unknown>,
            );
          } catch (presetParamErr) {
            try {
              if (typeof presetEffect.remove === "function") {
                presetEffect.remove();
              }
            } catch (rmErr) {
              void rmErr;
            }
            throw presetParamErr;
          }
        }
        var presetResult: Record<string, unknown> = {
          compName: comp.name,
          layerIndex: layer.index,
          effectName: presetEffect
            ? String(presetEffect.name || presetFile.name)
            : String(presetFile.name || "Preset"),
          effectMatchName: presetEffect
            ? String(presetEffect.matchName || "ADBE Preset")
            : "ADBE Preset",
          effectIndex: presetEffect ? presetEffect.propertyIndex : Math.max(1, afterCount),
          action: "add",
        };
        if (presetParamsApplied.length > 0) {
          presetResult.paramsApplied = presetParamsApplied;
        }
        return presetResult;
      }

      var targetMatchName = resolveEffectMatchName(params);
      if (
        typeof effectsParade.canAddProperty === "function" &&
        !effectsParade.canAddProperty(targetMatchName)
      ) {
        throw makeHostError("ERR_HOST_EXECUTION", "Cannot add effect: " + targetMatchName);
      }
      var applied = effectsParade.addProperty(targetMatchName) as AePropertyGroup;
      var appliedParams: string[] = [];
      var paramMapObj =
        params.params && typeof params.params === "object"
          ? (params.params as Record<string, unknown>)
          : undefined;
      if (paramMapObj) {
        try {
          appliedParams = applyEffectParams(applied, comp, paramMapObj);
        } catch (paramErr) {
          try {
            if (typeof applied.remove === "function") {
              applied.remove();
            }
          } catch (rollbackErr) {
            void rollbackErr;
          }
          throw paramErr;
        }
      }
      var layerType = detectLayerType(layer);
      if (
        (layerType === "text" || layerType === "shape") &&
        isGaussianBlurMatchOrName(targetMatchName, applied) &&
        !hasGaussianBlurRepeatEdgeOverride(paramMapObj)
      ) {
        try {
          var repeatEdgeProp = applied.property("ADBE Gaussian Blur 2-0003") as AeProperty | null;
          if (!repeatEdgeProp || repeatEdgeProp.propertyType !== PropertyType.PROPERTY) {
            repeatEdgeProp = applied.property("Repeat Edge Pixels") as AeProperty | null;
          }
          if (repeatEdgeProp && repeatEdgeProp.propertyType === PropertyType.PROPERTY) {
            repeatEdgeProp.setValue(0);
          }
        } catch (edgeErr) {
          void edgeErr;
        }
      }

      var addResult: Record<string, unknown> = {
        compName: comp.name,
        layerIndex: layer.index,
        effectName: String(applied.name || targetMatchName),
        effectMatchName: String(applied.matchName || targetMatchName),
        effectIndex: applied.propertyIndex,
        action: "add",
      };
      if (appliedParams.length > 0) {
        addResult.paramsApplied = appliedParams;
      }
      return addResult;
    }

    var existing = findExistingEffect(effectsParade, params);
    var effName = String(existing.name || existing.matchName || "Effect");
    var effMatchName = String(existing.matchName || effName);
    var effIndex = existing.propertyIndex;

    if (action === "set") {
      if (!params.params || typeof params.params !== "object") {
        throw makeHostError("ERR_INVALID_PARAMS", "params object is required when action is 'set'");
      }
      var setApplied = applyEffectParams(existing, comp, params.params as Record<string, unknown>);
      if (setApplied.length === 0) {
        throw makeHostError("ERR_INVALID_PARAMS", "params must contain at least one parameter");
      }
      return {
        compName: comp.name,
        layerIndex: layer.index,
        effectName: effName,
        effectMatchName: effMatchName,
        effectIndex: effIndex,
        action: "set",
        paramsApplied: setApplied,
      };
    }

    if (action === "enable") {
      existing.enabled = true;
      return {
        compName: comp.name,
        layerIndex: layer.index,
        effectName: effName,
        effectMatchName: effMatchName,
        effectIndex: effIndex,
        action: "enable",
      };
    }

    if (action === "disable") {
      existing.enabled = false;
      return {
        compName: comp.name,
        layerIndex: layer.index,
        effectName: effName,
        effectMatchName: effMatchName,
        effectIndex: effIndex,
        action: "disable",
      };
    }

    if (action === "remove") {
      if (typeof existing.remove !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Target effect does not support remove()");
      }
      existing.remove();
      return {
        compName: comp.name,
        layerIndex: layer.index,
        effectName: effName,
        effectMatchName: effMatchName,
        effectIndex: effIndex,
        action: "remove",
        removed: true,
      };
    }

    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported apply_effect action: " + action);
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

function lookupLayerPropertyWithFallback(layer: AeLayer, segment: string): AePropertyBase | null {
  var direct: AePropertyBase | null = null;
  try {
    direct = layer.property(segment);
  } catch (err) {
    if (
      segment !== "ADBE Audio Levels" &&
      segment !== "Audio Levels" &&
      segment !== "ADBE Time Remap" &&
      segment !== "Time Remap"
    ) {
      throw err;
    }
  }
  if (direct) {
    return direct;
  }
  if (segment === "ADBE Audio Levels" || segment === "Audio Levels") {
    try {
      if (layer.audioLevels) {
        return layer.audioLevels;
      }
    } catch (audioErr) {
      void audioErr;
    }
    try {
      var audioGroup = layer.property("ADBE Audio Group") as AePropertyGroup | null;
      if (audioGroup && typeof audioGroup.property === "function") {
        var levels = audioGroup.property("ADBE Audio Levels");
        if (levels) {
          return levels;
        }
      }
    } catch (groupErr) {
      void groupErr;
    }
  }
  if (segment === "ADBE Time Remap" || segment === "Time Remap") {
    try {
      if (layer.timeRemap) {
        return layer.timeRemap;
      }
    } catch (remapErr) {
      void remapErr;
    }
  }
  return null;
}

function readNodeLabel(node: AePropertyBase | AeLayer): string {
  try {
    if (typeof node.name === "string" && node.name.length > 0) {
      return node.name;
    }
  } catch (err) {
    void err;
  }
  return "node";
}

function describeParentChildren(parent: AePropertyBase | AeLayer): string {
  var group = parent as AePropertyGroup;
  var count = 0;
  try {
    if (typeof group.numProperties === "number" && isFinite(group.numProperties)) {
      count = group.numProperties;
    }
  } catch (err) {
    void err;
    return "";
  }
  if (count <= 0 || typeof group.property !== "function") {
    return "";
  }
  var limit = count < 30 ? count : 30;
  var entries: string[] = [];
  for (var j = 1; j <= limit; j += 1) {
    try {
      var child = group.property(j);
      if (!child) {
        continue;
      }
      var displayName = "";
      var matchName = "";
      if (typeof child.name === "string" && child.name.length > 0) {
        displayName = child.name;
      }
      if (typeof child.matchName === "string" && child.matchName.length > 0) {
        matchName = child.matchName;
      }
      if (displayName.length > 0 && matchName.length > 0) {
        entries.push("'" + displayName + "' = " + matchName);
      } else if (displayName.length > 0) {
        entries.push("'" + displayName + "'");
      } else if (matchName.length > 0) {
        entries.push(matchName);
      }
    } catch (childErr) {
      void childErr;
    }
  }
  if (entries.length === 0) {
    return "";
  }
  return " Available children: " + entries.join(", ");
}

function resolvePropertyPath(
  layer: AeLayer,
  pathRaw: unknown,
): { node: AePropertyBase | null; normalizedPath: Array<string | number> } {
  if (!isArray(pathRaw) || pathRaw.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "propertyPath must be a non-empty array");
  }

  var current: AePropertyBase | AeLayer | null = layer;
  var normalizedPath: Array<string | number> = [];
  for (var i = 0; i < pathRaw.length; i += 1) {
    var segment = pathRaw[i];
    if (typeof segment === "string" && segment.length > 0) {
      normalizedPath.push(segment);
      if (!current) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property segment not found: " + segment);
      }
      var nextStr: AePropertyBase | null;
      if (i === 0) {
        nextStr = lookupLayerPropertyWithFallback(layer, segment);
      } else {
        nextStr = current.property(segment);
      }
      if (!nextStr) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          'Property segment "' +
            segment +
            '" not found on "' +
            readNodeLabel(current) +
            '".' +
            describeParentChildren(current),
        );
      }
      current = nextStr;
    } else if (
      typeof segment === "number" &&
      isFinite(segment) &&
      segment >= 1 &&
      Math.floor(segment) === segment
    ) {
      normalizedPath.push(segment);
      if (!current) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property index not found: " + String(segment));
      }
      var nextIdx = current.property(segment);
      if (!nextIdx) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          'Property index "' +
            String(segment) +
            '" not found on "' +
            readNodeLabel(current) +
            '".' +
            describeParentChildren(current),
        );
      }
      current = nextIdx;
    } else {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "propertyPath segment must be a non-empty string or 1-based positive integer",
      );
    }
  }

  return {
    node: current as AePropertyBase | null,
    normalizedPath: normalizedPath,
  };
}

export function handleSetProperty(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.set_property";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);
  var resolved = resolvePropertyPath(layer, params.propertyPath);
  var current = resolved.node;
  var normalizedPath = resolved.normalizedPath;

  if (!current || (current as AePropertyBase).propertyType !== PropertyType.PROPERTY) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Target path does not resolve to a writable property",
    );
  }
  var prop = current as AeProperty;
  var interp = typeof params.interp === "string" ? params.interp : "";

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var valueSet = false;
    var keyframesSet = 0;
    var keyframesRemoved = 0;
    var expressionSet = false;

    if (params.replaceKeyframes === true) {
      if (typeof prop.removeKey === "function" && prop.numKeys > 0) {
        for (var rk = prop.numKeys; rk >= 1; rk -= 1) {
          prop.removeKey(rk);
          keyframesRemoved += 1;
        }
      }
    }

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
          if (keyIndex >= 1 && typeof prop.keyInTemporalEase === "function") {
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
          var inEase: AeKeyframeEaseInstance[];
          if (hasEaseIn) {
            inEase = buildEaseArray(kf.easeIn as Record<string, unknown>, dims);
          } else if (existingIn) {
            inEase = existingIn;
          } else {
            inEase = defaultEaseArray(dims);
          }
          var outEase: AeKeyframeEaseInstance[];
          if (hasEaseOut) {
            outEase = buildEaseArray(kf.easeOut as Record<string, unknown>, dims);
          } else if (keyIndex >= 1 && typeof prop.keyOutTemporalEase === "function") {
            try {
              var queriedOut = prop.keyOutTemporalEase(keyIndex);
              if (isArray(queriedOut) && queriedOut.length > 0) {
                outEase = queriedOut;
              } else {
                outEase = defaultEaseArray(dims);
              }
            } catch (outErr) {
              void outErr;
              outEase = defaultEaseArray(dims);
            }
          } else {
            outEase = defaultEaseArray(dims);
          }
          prop.setTemporalEaseAtKey(keyIndex, inEase, outEase);
        } else if (
          interp === "hold" &&
          typeof prop.setInterpolationTypeAtKey === "function" &&
          typeof KeyframeInterpolationType !== "undefined"
        ) {
          prop.setInterpolationTypeAtKey(
            keyIndex,
            KeyframeInterpolationType.HOLD,
            KeyframeInterpolationType.HOLD,
          );
        } else if (
          interp === "linear" &&
          typeof prop.setInterpolationTypeAtKey === "function" &&
          typeof KeyframeInterpolationType !== "undefined"
        ) {
          prop.setInterpolationTypeAtKey(
            keyIndex,
            KeyframeInterpolationType.LINEAR,
            KeyframeInterpolationType.LINEAR,
          );
        } else if (interp === "bezier") {
          var bezierDims = fallbackDims;
          if (keyIndex >= 1 && typeof prop.keyInTemporalEase === "function") {
            try {
              var q = prop.keyInTemporalEase(keyIndex);
              if (isArray(q) && q.length > 0) {
                bezierDims = q.length;
              }
            } catch (err) {
              void err;
            }
          }
          prop.setTemporalEaseAtKey(
            keyIndex,
            defaultEaseArray(bezierDims, 66.67),
            defaultEaseArray(bezierDims, 66.67),
          );
        }
        keyframesSet += 1;
      }
    }

    var hasExplicitExpr =
      Object.prototype.hasOwnProperty.call(params, "expression") && params.expression !== undefined;
    if (hasExplicitExpr) {
      if (prop.canSetExpression === false) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property does not support expressions");
      }
      if (params.expression === null || params.expression === "") {
        prop.expression = "";
        prop.expressionEnabled = false;
      } else if (typeof params.expression === "string") {
        prop.expression = params.expression;
        prop.expressionEnabled = true;
        try {
          void prop.value;
        } catch (evalErr) {
          void evalErr;
        }
      } else {
        throw makeHostError("ERR_INVALID_PARAMS", "expression must be a string or null");
      }
      expressionSet = true;
    } else if (interp === "spring" || interp === "bounce") {
      if (prop.canSetExpression === false) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property does not support expressions");
      }
      var springCfg =
        params.springConfig && typeof params.springConfig === "object"
          ? (params.springConfig as Record<string, unknown>)
          : undefined;
      prop.expression = buildSpringOrBounceExpression(interp, springCfg);
      prop.expressionEnabled = true;
      try {
        void prop.value;
      } catch (springEvalErr) {
        void springEvalErr;
      }
      expressionSet = true;
    }

    var exprError: string | null =
      typeof prop.expressionError === "string" && prop.expressionError.length > 0
        ? prop.expressionError
        : null;

    var appliedSummary: Record<string, unknown> = {
      valueSet: valueSet,
      keyframesSet: keyframesSet,
      expressionSet: expressionSet,
    };
    if (params.replaceKeyframes === true) {
      appliedSummary.keyframesRemoved = keyframesRemoved;
    }

    return {
      compName: comp.name,
      layerIndex: layer.index,
      propertyPath: normalizedPath,
      applied: appliedSummary,
      expressionError: exprError,
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handleUndoLast(): Record<string, unknown> {
  app.executeCommand(16);
  return {
    undone: true,
    message: "Executed Undo command (16)",
  };
}
