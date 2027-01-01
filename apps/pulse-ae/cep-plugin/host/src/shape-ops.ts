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
import { type UndoGroupOptions } from "./pro-motion";

var UNSCRIPTED_GRADIENT_MSG =
  "ADBE Vector Grad Colors is unscriptable in After Effects ExtendScript; use ae_apply_effect with 'ADBE Ramp' or 'ADBE 4ColorGradient' instead.";

var DASH_CHILD_MATCH_NAMES = [
  "ADBE Vector Stroke Dash 1",
  "ADBE Vector Stroke Gap 1",
  "ADBE Vector Stroke Dash 2",
  "ADBE Vector Stroke Gap 2",
  "ADBE Vector Stroke Dash 3",
  "ADBE Vector Stroke Gap 3",
];

interface SavedLayerSelection {
  layer: AeLayer;
  selected: boolean;
}

interface LayerStyleCommandInfo {
  cmdId: number;
  groupMatchName: string;
}

function containsForbiddenGradientMatchName(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  var lower = value.toLowerCase();
  if (lower.indexOf("adbe vector grad colors") >= 0) {
    return true;
  }
  if (lower.indexOf("adbe vector graphic - g-fill") >= 0) {
    return true;
  }
  if (lower.indexOf("adbe vector graphic - g-stroke") >= 0) {
    return true;
  }
  return false;
}

function assertNoUnscriptableGradient(params: Record<string, unknown>): void {
  if (containsForbiddenGradientMatchName(params.rawMatchName)) {
    throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
  }

  if (params.stroke && typeof params.stroke === "object") {
    var topStroke = params.stroke as Record<string, unknown>;
    if (topStroke.strokeType === "gradient") {
      throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
    }
  }

  if (isArray(params.operators)) {
    for (var o = 0; o < params.operators.length; o += 1) {
      var topOp = params.operators[o];
      if (topOp && typeof topOp === "object") {
        var topOpObj = topOp as Record<string, unknown>;
        if (containsForbiddenGradientMatchName(topOpObj.name)) {
          throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
        }
        if (containsForbiddenGradientMatchName(topOpObj.type)) {
          throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
        }
      }
    }
  }

  if (isArray(params.groups)) {
    for (var g = 0; g < params.groups.length; g += 1) {
      var grp = params.groups[g];
      if (!grp || typeof grp !== "object") {
        continue;
      }
      var grpObj = grp as Record<string, unknown>;
      if (grpObj.fill && typeof grpObj.fill === "object") {
        var fillObj = grpObj.fill as Record<string, unknown>;
        if (fillObj.fillType === "gradient") {
          throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
        }
      }
      if (grpObj.stroke && typeof grpObj.stroke === "object") {
        var strokeObj = grpObj.stroke as Record<string, unknown>;
        if (strokeObj.strokeType === "gradient") {
          throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
        }
      }
      if (isArray(grpObj.operators)) {
        for (var j = 0; j < grpObj.operators.length; j += 1) {
          var grpOp = grpObj.operators[j];
          if (grpOp && typeof grpOp === "object") {
            var grpOpObj = grpOp as Record<string, unknown>;
            if (containsForbiddenGradientMatchName(grpOpObj.name)) {
              throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
            }
            if (containsForbiddenGradientMatchName(grpOpObj.type)) {
              throw makeHostError("ERR_INVALID_PARAMS", UNSCRIPTED_GRADIENT_MSG);
            }
          }
        }
      }
    }
  }
}

function setPropOnGroup(
  group: AePropertyGroup | null,
  matchName: string,
  value: unknown,
  evalTime?: number,
): void {
  if (!group) {
    return;
  }
  var prop = group.property(matchName);
  if (prop && prop.propertyType === PropertyType.PROPERTY) {
    var aeProp = prop as AeProperty;
    var hasKeys = typeof aeProp.numKeys === "number" && aeProp.numKeys > 0;
    var hasEvalTime = typeof evalTime === "number" && isFinite(evalTime);
    if (hasKeys && hasEvalTime) {
      aeProp.setValueAtTime(evalTime as number, value);
    } else {
      aeProp.setValue(value);
    }
  }
}

function mapLineCap(value: unknown): number | null {
  if (value === "butt") return 1;
  if (value === "round") return 2;
  if (value === "projecting") return 3;
  return null;
}

function mapLineJoin(value: unknown): number | null {
  if (value === "miter") return 1;
  if (value === "round") return 2;
  if (value === "bevel") return 3;
  return null;
}

function mapMergeMode(value: unknown): number | null {
  if (value === "merge") return 1;
  if (value === "add") return 2;
  if (value === "subtract") return 3;
  if (value === "intersect") return 4;
  if (value === "exclude_intersections") return 5;
  return null;
}

function mapPointsMode(value: unknown): number | null {
  if (value === "corner") return 1;
  if (value === "smooth") return 2;
  return null;
}

function mapLayerStyleInfo(styleName: string): LayerStyleCommandInfo | null {
  if (styleName === "drop_shadow") {
    return { cmdId: 9000, groupMatchName: "dropShadow/enabled" };
  }
  if (styleName === "inner_shadow") {
    return { cmdId: 9001, groupMatchName: "innerShadow/enabled" };
  }
  if (styleName === "outer_glow") {
    return { cmdId: 9002, groupMatchName: "outerGlow/enabled" };
  }
  if (styleName === "inner_glow") {
    return { cmdId: 9003, groupMatchName: "innerGlow/enabled" };
  }
  if (styleName === "bevel_emboss") {
    return { cmdId: 9004, groupMatchName: "bevelEmboss/enabled" };
  }
  if (styleName === "satin") {
    return { cmdId: 9005, groupMatchName: "chromeFX/enabled" };
  }
  if (styleName === "color_overlay") {
    return { cmdId: 9006, groupMatchName: "solidFill/enabled" };
  }
  if (styleName === "gradient_overlay") {
    return { cmdId: 9007, groupMatchName: "gradientFill/enabled" };
  }
  if (styleName === "stroke") {
    return { cmdId: 9008, groupMatchName: "frameFX/enabled" };
  }
  return null;
}

function copyVec2Array(raw: unknown): number[][] {
  var out: number[][] = [];
  if (!isArray(raw)) {
    return out;
  }
  for (var i = 0; i < raw.length; i += 1) {
    var pt = raw[i];
    if (isArray(pt) && pt.length >= 2) {
      out.push([Number(pt[0]), Number(pt[1])]);
    }
  }
  return out;
}

function applyStrokeStyle(
  strokeGroup: AePropertyGroup,
  spec: Record<string, unknown>,
  evalTime?: number,
): void {
  if (isArray(spec.color)) {
    setPropOnGroup(strokeGroup, "ADBE Vector Stroke Color", spec.color, evalTime);
  }
  if (typeof spec.width === "number") {
    setPropOnGroup(strokeGroup, "ADBE Vector Stroke Width", spec.width, evalTime);
  }
  if (typeof spec.opacity === "number") {
    setPropOnGroup(strokeGroup, "ADBE Vector Stroke Opacity", spec.opacity, evalTime);
  }
  var capVal = mapLineCap(spec.lineCap);
  if (capVal !== null) {
    setPropOnGroup(strokeGroup, "ADBE Vector Stroke Line Cap", capVal, evalTime);
  }
  var joinVal = mapLineJoin(spec.lineJoin);
  if (joinVal !== null) {
    setPropOnGroup(strokeGroup, "ADBE Vector Stroke Line Join", joinVal, evalTime);
  }
  if (typeof spec.miterLimit === "number") {
    setPropOnGroup(strokeGroup, "ADBE Vector Stroke Miter Limit", spec.miterLimit, evalTime);
  }

  var hasDashes = isArray(spec.dashes);
  var hasDashOffset = typeof spec.dashOffset === "number";
  if (hasDashes || hasDashOffset) {
    var dashesGroup = strokeGroup.property("ADBE Vector Stroke Dashes") as AePropertyGroup | null;
    if (dashesGroup) {
      if (hasDashes) {
        var existingCount =
          typeof dashesGroup.numProperties === "number" ? dashesGroup.numProperties : 0;
        for (var r = existingCount; r >= 1; r -= 1) {
          var existingChild = dashesGroup.property(r);
          if (existingChild && typeof existingChild.remove === "function") {
            existingChild.remove();
          }
        }
        var dashValues = spec.dashes as unknown[];
        var limit =
          dashValues.length < DASH_CHILD_MATCH_NAMES.length
            ? dashValues.length
            : DASH_CHILD_MATCH_NAMES.length;
        for (var d = 0; d < limit; d += 1) {
          var dashMatch = DASH_CHILD_MATCH_NAMES[d]!;
          var dashProp = dashesGroup.addProperty(dashMatch) as AeProperty;
          if (dashProp && typeof dashProp.setValue === "function") {
            dashProp.setValue(Number(dashValues[d]));
          }
        }
      }
      if (hasDashOffset) {
        var offsetProp = dashesGroup.property("ADBE Vector Stroke Offset") as AeProperty | null;
        if (!offsetProp) {
          offsetProp = dashesGroup.addProperty("ADBE Vector Stroke Offset") as AeProperty;
        }
        if (offsetProp) {
          var offsetHasKeys = typeof offsetProp.numKeys === "number" && offsetProp.numKeys > 0;
          var offsetHasTime = typeof evalTime === "number" && isFinite(evalTime);
          var canSetAtTime = typeof offsetProp.setValueAtTime === "function";
          if (offsetHasKeys && offsetHasTime && canSetAtTime) {
            offsetProp.setValueAtTime(evalTime as number, spec.dashOffset);
          } else if (typeof offsetProp.setValue === "function") {
            offsetProp.setValue(spec.dashOffset);
          }
        }
      }
    }
  }
}

function applyShapePrimitive(contents: AePropertyGroup, spec: Record<string, unknown>): void {
  var shapeType = typeof spec.type === "string" ? spec.type : "";
  var addedGroup: AePropertyGroup | null = null;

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
    addedGroup = rect;
  } else if (shapeType === "ellipse") {
    var ellipse = contents.addProperty("ADBE Vector Shape - Ellipse") as AePropertyGroup;
    if (isArray(spec.size)) {
      setPropOnGroup(ellipse, "ADBE Vector Ellipse Size", spec.size);
    }
    if (isArray(spec.position)) {
      setPropOnGroup(ellipse, "ADBE Vector Ellipse Position", spec.position);
    }
    addedGroup = ellipse;
  } else if (shapeType === "star" || shapeType === "polygon") {
    var star = contents.addProperty("ADBE Vector Shape - Star") as AePropertyGroup;
    var starTypeVal = shapeType === "star" ? 1 : 2;
    setPropOnGroup(star, "ADBE Vector Star Type", starTypeVal);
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
    addedGroup = star;
  } else if (shapeType === "path") {
    var pathGroup = contents.addProperty("ADBE Vector Shape - Group") as AePropertyGroup;
    var shapeObj = new Shape();
    shapeObj.vertices = copyVec2Array(spec.vertices);
    shapeObj.inTangents = copyVec2Array(spec.inTangents);
    shapeObj.outTangents = copyVec2Array(spec.outTangents);
    shapeObj.closed = spec.closed !== false;
    setPropOnGroup(pathGroup, "ADBE Vector Shape", shapeObj);
    addedGroup = pathGroup;
  } else {
    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported shape primitive type: " + shapeType);
  }

  if (addedGroup && typeof spec.name === "string" && spec.name.length > 0) {
    addedGroup.name = spec.name;
  }
}

function applyGroupTransform(vectorGroup: AePropertyGroup, tf: Record<string, unknown>): void {
  var tfGroup = vectorGroup.property("ADBE Vector Transform Group") as AePropertyGroup | null;
  if (!tfGroup) {
    return;
  }
  if (isArray(tf.anchorPoint)) {
    setPropOnGroup(tfGroup, "ADBE Vector Anchor", tf.anchorPoint);
  }
  if (isArray(tf.position)) {
    setPropOnGroup(tfGroup, "ADBE Vector Position", tf.position);
  }
  if (isArray(tf.scale)) {
    setPropOnGroup(tfGroup, "ADBE Vector Scale", tf.scale);
  }
  if (typeof tf.rotation === "number") {
    setPropOnGroup(tfGroup, "ADBE Vector Rotation", tf.rotation);
  }
  if (typeof tf.opacity === "number") {
    setPropOnGroup(tfGroup, "ADBE Vector Group Opacity", tf.opacity);
  }
  if (typeof tf.skew === "number") {
    setPropOnGroup(tfGroup, "ADBE Vector Skew", tf.skew);
  }
  if (typeof tf.skewAxis === "number") {
    setPropOnGroup(tfGroup, "ADBE Vector Skew Axis", tf.skewAxis);
  }
}

function applyOperatorToGroup(
  container: AePropertyGroup,
  spec: Record<string, unknown>,
  operatorsAdded: string[],
): void {
  var opType = typeof spec.type === "string" ? spec.type : "";
  var opGroup: AePropertyGroup | null = null;

  if (opType === "trim_paths") {
    opGroup = container.addProperty("ADBE Vector Filter - Trim") as AePropertyGroup;
    if (typeof spec.start === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Trim Start", spec.start);
    }
    if (typeof spec.end === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Trim End", spec.end);
    }
    if (typeof spec.offset === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Trim Offset", spec.offset);
    }
    if (spec.trimMultipleShapes === "simultaneously") {
      setPropOnGroup(opGroup, "ADBE Vector Trim Type", 1);
    } else if (spec.trimMultipleShapes === "individually") {
      setPropOnGroup(opGroup, "ADBE Vector Trim Type", 2);
    }
  } else if (opType === "repeater") {
    opGroup = container.addProperty("ADBE Vector Filter - Repeater") as AePropertyGroup;
    if (typeof spec.copies === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Repeater Copies", spec.copies);
    }
    if (typeof spec.offset === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Repeater Offset", spec.offset);
    }
    if (spec.composite === "below") {
      setPropOnGroup(opGroup, "ADBE Vector Repeater Order", 1);
    } else if (spec.composite === "above") {
      setPropOnGroup(opGroup, "ADBE Vector Repeater Order", 2);
    }
    var repTf = opGroup.property("ADBE Vector Repeater Transform") as AePropertyGroup | null;
    if (repTf) {
      if (spec.transform && typeof spec.transform === "object") {
        var rt = spec.transform as Record<string, unknown>;
        if (isArray(rt.anchorPoint)) {
          setPropOnGroup(repTf, "ADBE Vector Repeater Anchor", rt.anchorPoint);
        }
        if (isArray(rt.position)) {
          setPropOnGroup(repTf, "ADBE Vector Repeater Position", rt.position);
        }
        if (isArray(rt.scale)) {
          setPropOnGroup(repTf, "ADBE Vector Repeater Scale", rt.scale);
        }
        if (typeof rt.rotation === "number") {
          setPropOnGroup(repTf, "ADBE Vector Repeater Rotation", rt.rotation);
        }
      }
      if (typeof spec.startOpacity === "number") {
        setPropOnGroup(repTf, "ADBE Vector Repeater Opacity 1", spec.startOpacity);
      }
      if (typeof spec.endOpacity === "number") {
        setPropOnGroup(repTf, "ADBE Vector Repeater Opacity 2", spec.endOpacity);
      }
    }
  } else if (opType === "round_corners") {
    opGroup = container.addProperty("ADBE Vector Filter - RC") as AePropertyGroup;
    if (typeof spec.radius === "number") {
      setPropOnGroup(opGroup, "ADBE Vector RoundCorner Radius", spec.radius);
    }
  } else if (opType === "merge_paths") {
    opGroup = container.addProperty("ADBE Vector Filter - Merge") as AePropertyGroup;
    var mergeVal = mapMergeMode(spec.mergeMode);
    if (mergeVal !== null) {
      setPropOnGroup(opGroup, "ADBE Vector Merge Type", mergeVal);
    }
  } else if (opType === "offset_paths") {
    opGroup = container.addProperty("ADBE Vector Filter - Offset") as AePropertyGroup;
    if (typeof spec.amount === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Offset Amount", spec.amount);
    }
    var offJoin = mapLineJoin(spec.lineJoin);
    if (offJoin !== null) {
      setPropOnGroup(opGroup, "ADBE Vector Offset Line Join", offJoin);
    }
    if (typeof spec.miterLimit === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Offset Miter Limit", spec.miterLimit);
    }
    if (typeof spec.copies === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Offset Copies", spec.copies);
    }
    if (typeof spec.copyOffset === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Offset Copy Offset", spec.copyOffset);
    }
  } else if (opType === "wiggle_paths") {
    opGroup = container.addProperty("ADBE Vector Filter - Roughen") as AePropertyGroup;
    if (typeof spec.size === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Roughen Size", spec.size);
    }
    if (typeof spec.detail === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Roughen Detail", spec.detail);
    }
    var roughPts = mapPointsMode(spec.points);
    if (roughPts !== null) {
      setPropOnGroup(opGroup, "ADBE Vector Roughen Points", roughPts);
    }
    if (typeof spec.wigglesPerSecond === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Temporal Freq", spec.wigglesPerSecond);
    }
    if (typeof spec.correlation === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Correlation", spec.correlation);
    }
    if (typeof spec.temporalPhase === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Temporal Phase", spec.temporalPhase);
    }
    if (typeof spec.spatialPhase === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Spatial Phase", spec.spatialPhase);
    }
    if (typeof spec.randomSeed === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Random Seed", spec.randomSeed);
    }
  } else if (opType === "wiggle_transform") {
    opGroup = container.addProperty("ADBE Vector Filter - Wiggler") as AePropertyGroup;
    if (typeof spec.wigglesPerSecond === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Wiggler Freq", spec.wigglesPerSecond);
    }
    if (typeof spec.correlation === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Wiggler Correlation", spec.correlation);
    }
    if (typeof spec.temporalPhase === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Wiggler Temporal Phase", spec.temporalPhase);
    }
    if (typeof spec.spatialPhase === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Wiggler Spatial Phase", spec.spatialPhase);
    }
    if (typeof spec.randomSeed === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Wiggler Random Seed", spec.randomSeed);
    }
    var wigTf = opGroup.property("ADBE Vector Wiggler Transform") as AePropertyGroup | null;
    if (wigTf && spec.transform && typeof spec.transform === "object") {
      var wt = spec.transform as Record<string, unknown>;
      if (isArray(wt.anchorPoint)) {
        setPropOnGroup(wigTf, "ADBE Vector Wiggler Anchor", wt.anchorPoint);
      }
      if (isArray(wt.position)) {
        setPropOnGroup(wigTf, "ADBE Vector Wiggler Position", wt.position);
      }
      if (isArray(wt.scale)) {
        setPropOnGroup(wigTf, "ADBE Vector Wiggler Scale", wt.scale);
      }
      if (typeof wt.rotation === "number") {
        setPropOnGroup(wigTf, "ADBE Vector Wiggler Rotation", wt.rotation);
      }
    }
  } else if (opType === "pucker_bloat") {
    opGroup = container.addProperty("ADBE Vector Filter - PB") as AePropertyGroup;
    if (typeof spec.amount === "number") {
      setPropOnGroup(opGroup, "ADBE Vector PuckerBloat Amount", spec.amount);
    }
  } else if (opType === "twist") {
    opGroup = container.addProperty("ADBE Vector Filter - Twist") as AePropertyGroup;
    if (typeof spec.angle === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Twist Angle", spec.angle);
    }
    if (isArray(spec.center)) {
      setPropOnGroup(opGroup, "ADBE Vector Twist Center", spec.center);
    }
  } else if (opType === "zig_zag") {
    opGroup = container.addProperty("ADBE Vector Filter - Zigzag") as AePropertyGroup;
    if (typeof spec.size === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Zigzag Size", spec.size);
    }
    if (typeof spec.ridgesPerSegment === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Zigzag Detail", spec.ridgesPerSegment);
    } else if (typeof spec.detail === "number") {
      setPropOnGroup(opGroup, "ADBE Vector Zigzag Detail", spec.detail);
    }
    var zigPts = mapPointsMode(spec.points);
    if (zigPts !== null) {
      setPropOnGroup(opGroup, "ADBE Vector Zigzag Points", zigPts);
    }
  } else {
    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported shape operator type: " + opType);
  }

  var label = opType;
  if (opGroup && typeof spec.name === "string" && spec.name.length > 0) {
    opGroup.name = spec.name;
    label = spec.name;
  }
  operatorsAdded.push(label);
}

function requireRootVectors(layer: AeLayer): AePropertyGroup {
  var rootVectors = layer.property("ADBE Root Vectors Group") as AePropertyGroup | null;
  if (!rootVectors) {
    throw makeHostError("ERR_HOST_EXECUTION", "Target layer is not a ShapeLayer");
  }
  return rootVectors;
}

function resolveTargetVectorGroup(
  rootVectors: AePropertyGroup,
  params: Record<string, unknown>,
): AePropertyGroup | null {
  var hasGroupIndex = typeof params.groupIndex === "number" && isFinite(params.groupIndex);
  var hasGroupName = typeof params.groupName === "string" && params.groupName.length > 0;

  if (!hasGroupIndex && !hasGroupName) {
    return null;
  }

  if (hasGroupIndex) {
    var idx = params.groupIndex as number;
    var count = typeof rootVectors.numProperties === "number" ? rootVectors.numProperties : 0;
    if (idx < 1 || idx > count) {
      throw makeHostError("ERR_HOST_EXECUTION", "Vector group index out of range: " + String(idx));
    }
    var byIdx = rootVectors.property(idx) as AePropertyGroup | null;
    if (!byIdx) {
      throw makeHostError("ERR_HOST_EXECUTION", "Vector group not found at index " + String(idx));
    }
    return byIdx;
  }

  var targetName = params.groupName as string;
  var total = typeof rootVectors.numProperties === "number" ? rootVectors.numProperties : 0;
  for (var i = 1; i <= total; i += 1) {
    var child = rootVectors.property(i) as AePropertyGroup | null;
    if (child && child.name === targetName) {
      return child;
    }
  }
  throw makeHostError("ERR_HOST_EXECUTION", "Vector group not found: " + targetName);
}

function findStrokeInContainer(container: AePropertyGroup): AePropertyGroup | null {
  var direct = container.property("ADBE Vector Graphic - Stroke") as AePropertyGroup | null;
  if (direct) {
    return direct;
  }
  var count = typeof container.numProperties === "number" ? container.numProperties : 0;
  for (var i = 1; i <= count; i += 1) {
    var child = container.property(i) as AePropertyGroup | null;
    if (child && child.matchName === "ADBE Vector Graphic - Stroke") {
      return child;
    }
  }
  return null;
}

function saveCompSelection(comp: AeCompItem): SavedLayerSelection[] {
  var saved: SavedLayerSelection[] = [];
  var count = typeof comp.numLayers === "number" ? comp.numLayers : 0;
  for (var i = 1; i <= count; i += 1) {
    var layer = comp.layer(i);
    if (layer) {
      var isSel = false;
      try {
        isSel = Boolean(layer.selected);
      } catch (err) {
        void err;
      }
      saved.push({ layer: layer, selected: isSel });
    }
  }
  return saved;
}

function isolateLayerSelection(comp: AeCompItem, targetLayer: AeLayer): void {
  var count = typeof comp.numLayers === "number" ? comp.numLayers : 0;
  for (var i = 1; i <= count; i += 1) {
    var layer = comp.layer(i);
    if (layer) {
      try {
        layer.selected = false;
      } catch (err) {
        void err;
      }
    }
  }
  targetLayer.selected = true;
}

function restoreCompSelection(comp: AeCompItem, saved: SavedLayerSelection[]): void {
  var count = typeof comp.numLayers === "number" ? comp.numLayers : 0;
  for (var i = 1; i <= count; i += 1) {
    var layer = comp.layer(i);
    if (layer) {
      try {
        layer.selected = false;
      } catch (err) {
        void err;
      }
    }
  }
  for (var s = 0; s < saved.length; s += 1) {
    var entry = saved[s]!;
    try {
      entry.layer.selected = entry.selected;
    } catch (restoreErr) {
      void restoreErr;
    }
  }
}

function isLayerInSavedList(layer: AeLayer, saved: SavedLayerSelection[]): boolean {
  for (var i = 0; i < saved.length; i += 1) {
    if (saved[i]!.layer === layer) {
      return true;
    }
  }
  return false;
}

function findNewlyCreatedShapeLayer(
  comp: AeCompItem,
  saved: SavedLayerSelection[],
  targetLayer: AeLayer,
): AeLayer {
  try {
    if (comp.selectedLayers && comp.selectedLayers.length > 0) {
      for (var s = 0; s < comp.selectedLayers.length; s += 1) {
        var sel = comp.selectedLayers[s];
        if (sel && !isLayerInSavedList(sel, saved)) {
          if (detectLayerType(sel) === "shape") {
            return sel;
          }
        }
      }
    }
  } catch (err) {
    void err;
  }

  var firstNew: AeLayer | null = null;
  var count = typeof comp.numLayers === "number" ? comp.numLayers : 0;
  for (var i = 1; i <= count; i += 1) {
    var layer = comp.layer(i);
    if (layer && !isLayerInSavedList(layer, saved)) {
      if (detectLayerType(layer) === "shape") {
        return layer;
      }
      if (!firstNew) {
        firstNew = layer;
      }
    }
  }
  if (firstNew) {
    return firstNew;
  }
  var fallbackIdx = targetLayer.index > 1 ? targetLayer.index - 1 : 1;
  return comp.layer(fallbackIdx);
}

function findStyleParamProp(styleGroup: AePropertyGroup, paramKey: string): AeProperty | null {
  var direct = styleGroup.property(paramKey);
  if (direct && direct.propertyType === PropertyType.PROPERTY) {
    return direct as AeProperty;
  }
  var lower = paramKey.toLowerCase();
  var count = typeof styleGroup.numProperties === "number" ? styleGroup.numProperties : 0;
  for (var i = 1; i <= count; i += 1) {
    var child = styleGroup.property(i);
    if (!child || child.propertyType !== PropertyType.PROPERTY) {
      continue;
    }
    var nameLower = String(child.name || "").toLowerCase();
    var matchLower = String(child.matchName || "").toLowerCase();
    if (nameLower === lower || matchLower === lower) {
      return child as AeProperty;
    }
  }
  return null;
}

export function handleShapeOps(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  // Review Focus #1: refuse unscriptable gradient vector fills/strokes BEFORE any comp resolution, mutation, or undo group
  assertNoUnscriptableGradient(params);

  var action = typeof params.action === "string" ? params.action : "";
  if (action.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "ae.shape_ops requires an 'action' parameter");
  }

  var comp = resolveComp(params as CompSelector);
  var manageUndo = !(options && options.skipUndoGroup);

  if (action === "add_group") {
    if (!isArray(params.groups) || params.groups.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "groups must be a non-empty array for add_group");
    }
    var createLayer = params.createLayer === true;
    var existingLayer: AeLayer | null = null;
    if (!createLayer) {
      existingLayer = resolveLayer(comp, params as LayerSelector);
      requireRootVectors(existingLayer);
    }

    var groupsAdded: string[] = [];
    var groupOpsAdded: string[] = [];
    var targetShapeLayer: AeLayer;

    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.shape_ops");
    }
    try {
      if (createLayer) {
        targetShapeLayer = comp.layers.addShape();
        var createdName = "Shape Layer";
        if (typeof params.newLayerName === "string" && params.newLayerName.length > 0) {
          createdName = params.newLayerName;
        } else if (typeof params.layerName === "string" && params.layerName.length > 0) {
          createdName = params.layerName;
        }
        targetShapeLayer.name = createdName;

        if (params.originCompTopLeft === true) {
          var layerTf = targetShapeLayer.property("ADBE Transform Group") as AePropertyGroup | null;
          if (layerTf) {
            setPropOnGroup(layerTf, "ADBE Anchor Point", [0, 0]);
            setPropOnGroup(layerTf, "ADBE Position", [0, 0]);
          }
        }
      } else {
        targetShapeLayer = existingLayer!;
      }

      var rootVectors = requireRootVectors(targetShapeLayer);
      var rawGroups = params.groups as unknown[];

      for (var g = 0; g < rawGroups.length; g += 1) {
        var rawGrp = rawGroups[g];
        if (!rawGrp || typeof rawGrp !== "object") {
          throw makeHostError("ERR_INVALID_PARAMS", "Group entry must be an object");
        }
        var grpSpec = rawGrp as Record<string, unknown>;
        if (!isArray(grpSpec.shapes) || grpSpec.shapes.length === 0) {
          throw makeHostError("ERR_INVALID_PARAMS", "Each group must include at least one shape");
        }

        var vectorGroup = rootVectors.addProperty("ADBE Vector Group") as AePropertyGroup;
        if (typeof grpSpec.name === "string" && grpSpec.name.length > 0) {
          vectorGroup.name = grpSpec.name;
        }
        groupsAdded.push(String(vectorGroup.name || ""));

        var contents = vectorGroup.property("ADBE Vectors Group") as AePropertyGroup | null;
        if (!contents) {
          throw makeHostError("ERR_HOST_EXECUTION", "Vector group missing ADBE Vectors Group");
        }

        var shapesArr = grpSpec.shapes as unknown[];
        for (var s = 0; s < shapesArr.length; s += 1) {
          var rawShape = shapesArr[s];
          if (!rawShape || typeof rawShape !== "object") {
            throw makeHostError("ERR_INVALID_PARAMS", "Shape primitive entry must be an object");
          }
          applyShapePrimitive(contents, rawShape as Record<string, unknown>);
        }

        if (grpSpec.fill && typeof grpSpec.fill === "object") {
          var fillSpec = grpSpec.fill as Record<string, unknown>;
          var fillGroup = contents.addProperty("ADBE Vector Graphic - Fill") as AePropertyGroup;
          if (isArray(fillSpec.color)) {
            setPropOnGroup(fillGroup, "ADBE Vector Fill Color", fillSpec.color);
          }
          if (typeof fillSpec.opacity === "number") {
            setPropOnGroup(fillGroup, "ADBE Vector Fill Opacity", fillSpec.opacity);
          }
        }

        if (grpSpec.stroke && typeof grpSpec.stroke === "object") {
          var strokeGroup = contents.addProperty("ADBE Vector Graphic - Stroke") as AePropertyGroup;
          applyStrokeStyle(strokeGroup, grpSpec.stroke as Record<string, unknown>, comp.time);
        }

        if (isArray(grpSpec.operators)) {
          var grpOps = grpSpec.operators as unknown[];
          for (var opIdx = 0; opIdx < grpOps.length; opIdx += 1) {
            var rawOp = grpOps[opIdx];
            if (!rawOp || typeof rawOp !== "object") {
              throw makeHostError("ERR_INVALID_PARAMS", "Operator entry must be an object");
            }
            applyOperatorToGroup(contents, rawOp as Record<string, unknown>, groupOpsAdded);
          }
        }

        if (grpSpec.transform && typeof grpSpec.transform === "object") {
          applyGroupTransform(vectorGroup, grpSpec.transform as Record<string, unknown>);
        }
      }
    } finally {
      if (manageUndo) {
        app.endUndoGroup();
      }
    }

    return {
      action: action,
      compName: String(comp.name || ""),
      layer: summarizeLayer(targetShapeLayer),
      groupsAdded: groupsAdded,
      operatorsAdded: groupOpsAdded,
      appliedStyleParams: [],
      warnings: [],
    };
  }

  if (action === "add_operator") {
    if (!isArray(params.operators) || params.operators.length === 0) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "operators must be a non-empty array for add_operator",
      );
    }
    var opLayer = resolveLayer(comp, params as LayerSelector);
    var opRootVectors = requireRootVectors(opLayer);
    var selectedVecGroup = resolveTargetVectorGroup(opRootVectors, params);
    var opContainer: AePropertyGroup = opRootVectors;
    if (selectedVecGroup) {
      var vecContents = selectedVecGroup.property("ADBE Vectors Group") as AePropertyGroup | null;
      if (!vecContents) {
        throw makeHostError("ERR_HOST_EXECUTION", "Target vector group missing ADBE Vectors Group");
      }
      opContainer = vecContents;
    }

    var opsAdded: string[] = [];
    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.shape_ops");
    }
    try {
      var rawOps = params.operators as unknown[];
      for (var i = 0; i < rawOps.length; i += 1) {
        var opItem = rawOps[i];
        if (!opItem || typeof opItem !== "object") {
          throw makeHostError("ERR_INVALID_PARAMS", "Operator entry must be an object");
        }
        applyOperatorToGroup(opContainer, opItem as Record<string, unknown>, opsAdded);
      }
    } finally {
      if (manageUndo) {
        app.endUndoGroup();
      }
    }

    return {
      action: action,
      compName: String(comp.name || ""),
      layer: summarizeLayer(opLayer),
      groupsAdded: [],
      operatorsAdded: opsAdded,
      appliedStyleParams: [],
      warnings: [],
    };
  }

  if (action === "set_stroke_style") {
    if (!params.stroke || typeof params.stroke !== "object") {
      throw makeHostError("ERR_INVALID_PARAMS", "stroke object is required for set_stroke_style");
    }
    var strokeLayer = resolveLayer(comp, params as LayerSelector);
    var strokeRoot = requireRootVectors(strokeLayer);
    var explicitGroup = resolveTargetVectorGroup(strokeRoot, params);
    var targetStroke: AePropertyGroup | null = null;

    if (explicitGroup) {
      var explicitContents = explicitGroup.property("ADBE Vectors Group") as AePropertyGroup | null;
      if (explicitContents) {
        targetStroke = findStrokeInContainer(explicitContents);
      }
    } else {
      var rootCount = typeof strokeRoot.numProperties === "number" ? strokeRoot.numProperties : 0;
      for (var k = 1; k <= rootCount; k += 1) {
        var childGrp = strokeRoot.property(k) as AePropertyGroup | null;
        if (!childGrp) {
          continue;
        }
        if (childGrp.matchName === "ADBE Vector Graphic - Stroke") {
          targetStroke = childGrp;
          break;
        }
        var childContents = childGrp.property("ADBE Vectors Group") as AePropertyGroup | null;
        if (childContents) {
          var foundInChild = findStrokeInContainer(childContents);
          if (foundInChild) {
            targetStroke = foundInChild;
            break;
          }
        }
      }
    }

    if (!targetStroke) {
      throw makeHostError("ERR_HOST_EXECUTION", "No stroke found in target vector group");
    }

    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.shape_ops");
    }
    try {
      applyStrokeStyle(targetStroke, params.stroke as Record<string, unknown>, comp.time);
    } finally {
      if (manageUndo) {
        app.endUndoGroup();
      }
    }

    return {
      action: action,
      compName: String(comp.name || ""),
      layer: summarizeLayer(strokeLayer),
      groupsAdded: [],
      operatorsAdded: [],
      appliedStyleParams: [],
      warnings: [],
    };
  }

  if (action === "create_from_text" || action === "create_from_vector") {
    var srcLayer = resolveLayer(comp, params as LayerSelector);
    var srcType = detectLayerType(srcLayer);

    // Review Focus #2: reject incompatible layer types BEFORE touching selection or opening undo group
    if (action === "create_from_text" && srcType !== "text") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "create_from_text requires a TextLayer; target layer is '" + srcType + "'",
      );
    }
    if (action === "create_from_vector" && srcType !== "av") {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "create_from_vector requires a vector AV footage layer; target layer is '" + srcType + "'",
      );
    }

    var cmdId = action === "create_from_text" ? 3781 : 3973;
    var savedSelection = saveCompSelection(comp);
    var createdLayer: AeLayer;

    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.shape_ops");
    }
    try {
      if (typeof comp.openInViewer === "function") {
        comp.openInViewer();
      }
      isolateLayerSelection(comp, srcLayer);
      var beforeCount = typeof comp.numLayers === "number" ? comp.numLayers : 0;
      app.executeCommand(cmdId);
      var afterCount = typeof comp.numLayers === "number" ? comp.numLayers : 0;
      if (afterCount <= beforeCount) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "After Effects command " +
            String(cmdId) +
            " (" +
            action +
            ") did not create a new shape layer",
        );
      }
      createdLayer = findNewlyCreatedShapeLayer(comp, savedSelection, srcLayer);
    } finally {
      restoreCompSelection(comp, savedSelection);
      if (manageUndo) {
        app.endUndoGroup();
      }
    }

    return {
      action: action,
      compName: String(comp.name || ""),
      layer: summarizeLayer(createdLayer),
      groupsAdded: [],
      operatorsAdded: [],
      appliedStyleParams: [],
      warnings: [],
    };
  }

  if (action === "apply_layer_style") {
    var styleName = typeof params.layerStyle === "string" ? params.layerStyle : "";
    var styleInfo = mapLayerStyleInfo(styleName);
    if (!styleInfo) {
      throw makeHostError("ERR_INVALID_PARAMS", "Unsupported layerStyle: " + styleName);
    }

    var styleLayer = resolveLayer(comp, params as LayerSelector);
    var warnings: string[] = [];

    if (styleLayer.threeDLayer === true) {
      warnings.push(
        "Layer Styles on a 3D layer break 3D intersections and render order in After Effects.",
      );
    }
    if (
      typeof TrackMatteType !== "undefined" &&
      TrackMatteType &&
      typeof styleLayer.trackMatteType === "number" &&
      styleLayer.trackMatteType !== TrackMatteType.NO_TRACK_MATTE
    ) {
      warnings.push(
        "Layer Styles on a Track Matte layer can alter matte compositing order in After Effects.",
      );
    }

    var styleSavedSelection = saveCompSelection(comp);
    var appliedStyleParams: string[] = [];

    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.shape_ops");
    }
    try {
      if (typeof comp.openInViewer === "function") {
        comp.openInViewer();
      }
      isolateLayerSelection(comp, styleLayer);
      app.executeCommand(styleInfo.cmdId);

      if (params.styleParams && typeof params.styleParams === "object") {
        var styleParamMap = params.styleParams as Record<string, unknown>;
        var layerStylesGroup = styleLayer.property("ADBE Layer Styles") as AePropertyGroup | null;
        if (!layerStylesGroup) {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "Target layer does not expose ADBE Layer Styles",
          );
        }
        var targetStyleGroup = layerStylesGroup.property(
          styleInfo.groupMatchName,
        ) as AePropertyGroup | null;
        if (!targetStyleGroup) {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "Applied layer style group not found: " + styleInfo.groupMatchName,
          );
        }
        for (var paramKey in styleParamMap) {
          if (!Object.prototype.hasOwnProperty.call(styleParamMap, paramKey)) {
            continue;
          }
          var styleProp = findStyleParamProp(targetStyleGroup, paramKey);
          if (!styleProp) {
            throw makeHostError(
              "ERR_INVALID_PARAMS",
              "Layer style parameter not found on '" + styleName + "': " + paramKey,
            );
          }
          var paramVal = styleParamMap[paramKey];
          if (typeof styleProp.numKeys === "number" && styleProp.numKeys > 0) {
            styleProp.setValueAtTime(comp.time, paramVal);
          } else {
            styleProp.setValue(paramVal);
          }
          appliedStyleParams.push(paramKey);
        }
      }
    } finally {
      restoreCompSelection(comp, styleSavedSelection);
      if (manageUndo) {
        app.endUndoGroup();
      }
    }

    return {
      action: action,
      compName: String(comp.name || ""),
      layer: summarizeLayer(styleLayer),
      groupsAdded: [],
      operatorsAdded: [],
      appliedLayerStyle: styleName,
      appliedStyleParams: appliedStyleParams,
      warnings: warnings,
    };
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.shape_ops action: " + action);
}
