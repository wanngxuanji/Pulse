/* eslint-disable no-var */
import {
  isArray,
  makeHostError,
  resolveComp,
  resolveLayer,
  summarizeComp,
  summarizeLayer,
  type CompSelector,
  type LayerSelector,
} from "./introspect";

export interface UndoGroupOptions {
  skipUndoGroup?: boolean;
}

function mapJustification(value: string): number | null {
  if (typeof ParagraphJustification === "undefined" || !ParagraphJustification) {
    return null;
  }
  if (value === "left") return ParagraphJustification.LEFT_JUSTIFY;
  if (value === "center") return ParagraphJustification.CENTER_JUSTIFY;
  if (value === "right") return ParagraphJustification.RIGHT_JUSTIFY;
  if (value === "full_left") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_LEFT;
  if (value === "full_center") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_CENTER;
  if (value === "full_right") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_RIGHT;
  if (value === "full_all") return ParagraphJustification.FULL_JUSTIFY_LASTLINE_FULL;
  return null;
}

function mapBlendMode(value: string): number | null {
  if (typeof BlendingMode === "undefined" || !BlendingMode) {
    return null;
  }
  if (value === "normal") return BlendingMode.NORMAL;
  if (value === "dissolve") return BlendingMode.DISSOLVE;
  if (value === "darken") return BlendingMode.DARKEN;
  if (value === "multiply") return BlendingMode.MULTIPLY;
  if (value === "color_burn") return BlendingMode.COLOR_BURN;
  if (value === "linear_burn") return BlendingMode.LINEAR_BURN;
  if (value === "lighten") return BlendingMode.LIGHTEN;
  if (value === "screen") return BlendingMode.SCREEN;
  if (value === "color_dodge") return BlendingMode.COLOR_DODGE;
  if (value === "linear_dodge") return BlendingMode.LINEAR_DODGE;
  if (value === "add") return BlendingMode.ADD;
  if (value === "overlay") return BlendingMode.OVERLAY;
  if (value === "soft_light") return BlendingMode.SOFT_LIGHT;
  if (value === "hard_light") return BlendingMode.HARD_LIGHT;
  if (value === "vivid_light") return BlendingMode.VIVID_LIGHT;
  if (value === "linear_light") return BlendingMode.LINEAR_LIGHT;
  if (value === "difference") return BlendingMode.DIFFERENCE;
  if (value === "exclusion") return BlendingMode.EXCLUSION;
  if (value === "hue") return BlendingMode.HUE;
  if (value === "saturation") return BlendingMode.SATURATION;
  if (value === "color") return BlendingMode.COLOR;
  if (value === "luminosity") return BlendingMode.LUMINOSITY;
  return null;
}

function mapMaskMode(value: string): number | null {
  if (typeof MaskMode === "undefined" || !MaskMode) {
    return null;
  }
  if (value === "add") return MaskMode.ADD;
  if (value === "subtract") return MaskMode.SUBTRACT;
  if (value === "intersect") return MaskMode.INTERSECT;
  if (value === "lighten") return MaskMode.LIGHTEN;
  if (value === "darken") return MaskMode.DARKEN;
  if (value === "difference") return MaskMode.DIFFERENCE;
  if (value === "none") return MaskMode.NONE;
  return null;
}

function mapTrackMatteType(value: string): number | null {
  if (typeof TrackMatteType === "undefined" || !TrackMatteType) {
    return null;
  }
  if (value === "none") return TrackMatteType.NO_TRACK_MATTE;
  if (value === "alpha") return TrackMatteType.ALPHA;
  if (value === "alpha_inverted") return TrackMatteType.ALPHA_INVERTED;
  if (value === "luma") return TrackMatteType.LUMA;
  if (value === "luma_inverted") return TrackMatteType.LUMA_INVERTED;
  return null;
}

function mapBasedOnEnum(value: string): number {
  if (value === "characters") return 1;
  if (value === "characters_excluding_spaces") return 2;
  if (value === "words") return 3;
  if (value === "lines") return 4;
  return 3;
}

function mapSelectorRangeMode(value: unknown): number | null {
  if (typeof value === "number" && isFinite(value)) {
    var rounded = Math.floor(value);
    if (rounded >= 1 && rounded <= 6 && rounded === value) {
      return rounded;
    }
    return null;
  }
  if (typeof value !== "string") {
    return null;
  }
  var lower = value.toLowerCase();
  if (lower === "add") return 1;
  if (lower === "subtract") return 2;
  if (lower === "intersect") return 3;
  if (lower === "min") return 4;
  if (lower === "max") return 5;
  if (lower === "difference") return 6;
  return null;
}

export function clampEaseInfluence(value: number): number {
  if (typeof value !== "number" || !isFinite(value)) {
    return 33.33;
  }
  if (value < 0.1) {
    return 0.1;
  }
  if (value > 100) {
    return 100;
  }
  return value;
}

function buildPropertyEaseArray(
  prop: AeProperty,
  keyIndex: number,
  speed: number,
  influence: number,
): AeKeyframeEaseInstance[] {
  var dims = 1;
  if (keyIndex >= 1 && typeof prop.keyInTemporalEase === "function") {
    try {
      var queried = prop.keyInTemporalEase(keyIndex);
      if (isArray(queried) && queried.length > 0) {
        dims = queried.length;
      }
    } catch (err) {
      void err;
    }
  }
  var clamped = clampEaseInfluence(influence);
  var out: AeKeyframeEaseInstance[] = [];
  for (var i = 0; i < dims; i += 1) {
    out.push(new KeyframeEase(speed, clamped));
  }
  return out;
}

function setPropDirectOrAdvanced(
  selector: AePropertyGroup,
  matchName: string,
  value: unknown,
): boolean {
  var direct = selector.property(matchName);
  if (direct && direct.propertyType === PropertyType.PROPERTY) {
    (direct as AeProperty).setValue(value);
    return true;
  }
  var adv = selector.property("ADBE Text Range Advanced") as AePropertyGroup | null;
  if (adv) {
    var nested = adv.property(matchName);
    if (nested && nested.propertyType === PropertyType.PROPERTY) {
      (nested as AeProperty).setValue(value);
      return true;
    }
  }
  return false;
}

function countTextUnitsForBasedOn(textProps: AePropertyGroup | null, basedOn: string): number {
  var rawText = "";
  try {
    var docProp = textProps
      ? (textProps.property("ADBE Text Document") as AeProperty | null)
      : null;
    if (docProp && docProp.value && typeof docProp.value === "object") {
      var docObj = docProp.value as AeTextDocument;
      if (typeof docObj.text === "string") {
        rawText = docObj.text;
      }
    }
  } catch (err) {
    void err;
  }
  if (rawText.length === 0) {
    return 100;
  }
  var count = 0;
  if (basedOn === "characters") {
    count = rawText.length;
  } else if (basedOn === "characters_excluding_spaces") {
    count = rawText.replace(/\s+/g, "").length;
  } else if (basedOn === "lines") {
    count = rawText.split(/\r\n|\r|\n/).length;
  } else {
    var tokens = rawText.split(/\s+/);
    for (var i = 0; i < tokens.length; i += 1) {
      var tok = tokens[i];
      if (typeof tok === "string" && tok.length > 0) {
        count += 1;
      }
    }
  }
  if (count <= 0) {
    return 100;
  }
  return count;
}

function setFontCapsOptionSafe(doc: AeTextDocument, mode: "normal" | "all" | "small"): void {
  try {
    if (typeof FontCapsOption !== "undefined" && FontCapsOption) {
      if (mode === "all") {
        doc.fontCapsOption = FontCapsOption.FONT_ALL_CAPS;
      } else if (mode === "small") {
        doc.fontCapsOption = FontCapsOption.FONT_SMALL_CAPS;
      } else {
        doc.fontCapsOption = FontCapsOption.FONT_NORMAL_CAPS;
      }
    }
  } catch (err) {
    void err;
  }
}

/**
 * Resets sticky After Effects Character/Paragraph panel defaults on a newly created
 * TextDocument so prior user styles never leak into generated text layers.
 */
export function resetNeutralTextDocument(doc: AeTextDocument, textValue: string): void {
  doc.text = textValue;
  doc.applyFill = true;
  doc.tracking = 0;
  doc.horizontalScale = 1;
  doc.verticalScale = 1;
  doc.baselineShift = 0;
  doc.autoLeading = true;
  doc.fauxBold = false;
  doc.fauxItalic = false;
  setFontCapsOptionSafe(doc, "normal");
  var leftJust = mapJustification("left");
  if (leftJust !== null) {
    doc.justification = leftJust;
  }
  // Never write strokeWidth/strokeColor when disabling stroke: writing them re-enables applyStroke in AE
  doc.applyStroke = false;
}

/**
 * Applies text content and typography properties to an AE TextDocument.
 * Explicitly sets `autoLeading = false` BEFORE `leading` and enables
 * `applyStroke = true` BEFORE assigning stroke color/width when stroke fields are supplied.
 */
export function applyTextStyleToDocument(
  doc: AeTextDocument,
  style: Record<string, unknown>,
): string[] {
  var applied: string[] = [];

  if (typeof style.text === "string") {
    doc.text = style.text;
    applied.push("text");
  }
  if (typeof style.font === "string" && style.font.length > 0) {
    doc.font = style.font;
    applied.push("font");
  }
  if (typeof style.fontSize === "number" && isFinite(style.fontSize) && style.fontSize > 0) {
    doc.fontSize = style.fontSize;
    applied.push("fontSize");
  }
  if (typeof style.applyFill === "boolean") {
    doc.applyFill = style.applyFill;
    applied.push("applyFill");
  }
  if (isArray(style.fillColor)) {
    if (typeof style.applyFill !== "boolean") {
      doc.applyFill = true;
    }
    doc.fillColor = style.fillColor as number[];
    applied.push("fillColor");
  }

  var hasStrokeColor = isArray(style.strokeColor);
  var hasStrokeWidth =
    typeof style.strokeWidth === "number" && isFinite(style.strokeWidth) && style.strokeWidth >= 0;
  if (style.applyStroke === false) {
    // Skip strokeColor/strokeWidth when disabling stroke so AE never auto-re-enables applyStroke
    doc.applyStroke = false;
    applied.push("applyStroke");
  } else {
    if (style.applyStroke === true || hasStrokeColor || hasStrokeWidth) {
      doc.applyStroke = true;
      applied.push("applyStroke");
    }
    if (hasStrokeColor) {
      doc.strokeColor = style.strokeColor as number[];
      applied.push("strokeColor");
    }
    if (hasStrokeWidth) {
      doc.strokeWidth = style.strokeWidth as number;
      applied.push("strokeWidth");
    }
  }
  if (typeof style.strokeOverFill === "boolean") {
    doc.strokeOverFill = style.strokeOverFill;
    applied.push("strokeOverFill");
  }

  if (typeof style.leading === "number" && isFinite(style.leading) && style.leading > 0) {
    doc.autoLeading = false;
    applied.push("autoLeading");
    doc.leading = style.leading;
    applied.push("leading");
  } else if (typeof style.autoLeading === "boolean") {
    doc.autoLeading = style.autoLeading;
    applied.push("autoLeading");
  }

  if (typeof style.tracking === "number" && isFinite(style.tracking)) {
    doc.tracking = style.tracking;
    applied.push("tracking");
  }
  if (typeof style.justification === "string") {
    var just = mapJustification(style.justification);
    if (just === null) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Unsupported justification: " + style.justification,
      );
    }
    doc.justification = just;
    applied.push("justification");
  }
  if (typeof style.allCaps === "boolean" || typeof style.smallCaps === "boolean") {
    if (style.allCaps === true) {
      setFontCapsOptionSafe(doc, "all");
    } else if (style.smallCaps === true) {
      setFontCapsOptionSafe(doc, "small");
    } else {
      setFontCapsOptionSafe(doc, "normal");
    }
    if (typeof style.allCaps === "boolean") {
      applied.push("allCaps");
    }
    if (typeof style.smallCaps === "boolean") {
      applied.push("smallCaps");
    }
  }
  if (typeof style.fauxBold === "boolean") {
    doc.fauxBold = style.fauxBold;
    applied.push("fauxBold");
  }
  if (typeof style.fauxItalic === "boolean") {
    doc.fauxItalic = style.fauxItalic;
    applied.push("fauxItalic");
  }
  if (typeof style.baselineShift === "number" && isFinite(style.baselineShift)) {
    doc.baselineShift = style.baselineShift;
    applied.push("baselineShift");
  }

  return applied;
}

function setPropIfPresent(group: AePropertyGroup | null, matchName: string, value: unknown): void {
  if (!group) {
    return;
  }
  var p = group.property(matchName);
  if (p && p.propertyType === PropertyType.PROPERTY) {
    (p as AeProperty).setValue(value);
  }
}

function buildMaskShapeObject(shapeSpec: Record<string, unknown>, comp: AeCompItem): AeShapeObject {
  var shapeType = typeof shapeSpec.type === "string" ? shapeSpec.type : "rect";
  var shape = new Shape();

  if (shapeType === "rect") {
    var left = typeof shapeSpec.left === "number" ? shapeSpec.left : 0;
    var top = typeof shapeSpec.top === "number" ? shapeSpec.top : 0;
    var w = typeof shapeSpec.width === "number" ? shapeSpec.width : comp.width;
    var h = typeof shapeSpec.height === "number" ? shapeSpec.height : comp.height;
    shape.vertices = [
      [left, top],
      [left + w, top],
      [left + w, top + h],
      [left, top + h],
    ];
    shape.inTangents = [];
    shape.outTangents = [];
    shape.closed = true;
    return shape;
  }

  if (shapeType === "ellipse") {
    var eLeft = typeof shapeSpec.left === "number" ? shapeSpec.left : 0;
    var eTop = typeof shapeSpec.top === "number" ? shapeSpec.top : 0;
    var ew = typeof shapeSpec.width === "number" ? shapeSpec.width : comp.width;
    var eh = typeof shapeSpec.height === "number" ? shapeSpec.height : comp.height;
    var rx = ew / 2;
    var ry = eh / 2;
    var cx = eLeft + rx;
    var cy = eTop + ry;
    var kappa = 0.552284749831;
    var kx = rx * kappa;
    var ky = ry * kappa;
    shape.vertices = [
      [cx, cy - ry],
      [cx + rx, cy],
      [cx, cy + ry],
      [cx - rx, cy],
    ];
    shape.inTangents = [
      [-kx, 0],
      [0, -ky],
      [kx, 0],
      [0, ky],
    ];
    shape.outTangents = [
      [kx, 0],
      [0, ky],
      [-kx, 0],
      [0, -ky],
    ];
    shape.closed = true;
    return shape;
  }

  if (shapeType === "polygon" || shapeType === "bezier") {
    if (!isArray(shapeSpec.vertices) || shapeSpec.vertices.length < 3) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Mask shape '" + shapeType + "' requires at least 3 vertices",
      );
    }
    var verts: number[][] = [];
    for (var i = 0; i < shapeSpec.vertices.length; i += 1) {
      var pt = shapeSpec.vertices[i];
      if (!isArray(pt) || pt.length < 2) {
        throw makeHostError("ERR_INVALID_PARAMS", "Invalid vertex at index " + String(i));
      }
      verts.push([Number(pt[0]), Number(pt[1])]);
    }
    shape.vertices = verts;

    var inT: number[][] = [];
    if (isArray(shapeSpec.inTangents)) {
      for (var j = 0; j < shapeSpec.inTangents.length; j += 1) {
        var it = shapeSpec.inTangents[j];
        if (isArray(it) && it.length >= 2) {
          inT.push([Number(it[0]), Number(it[1])]);
        }
      }
    }
    shape.inTangents = inT;

    var outT: number[][] = [];
    if (isArray(shapeSpec.outTangents)) {
      for (var k = 0; k < shapeSpec.outTangents.length; k += 1) {
        var ot = shapeSpec.outTangents[k];
        if (isArray(ot) && ot.length >= 2) {
          outT.push([Number(ot[0]), Number(ot[1])]);
        }
      }
    }
    shape.outTangents = outT;
    shape.closed = shapeSpec.closed !== false;
    return shape;
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported mask shape type: " + shapeType);
}

export function handleModifyLayer(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.modify_layer";
  var comp = resolveComp(params as CompSelector);
  var action = typeof params.action === "string" ? params.action : "update";
  var hasLayerIdx = typeof params.layerIndex === "number";
  var hasLayerName = typeof params.layerName === "string" && params.layerName.length > 0;
  var hasSelectedLayers = Boolean(comp.selectedLayers && comp.selectedLayers.length > 0);
  var hasLayerSelector = hasLayerIdx || hasLayerName || hasSelectedLayers;
  var hasCompUpdates =
    typeof params.compMotionBlur === "boolean" ||
    typeof params.compShutterAngle === "number" ||
    typeof params.shutterAngle === "number" ||
    isArray(params.compBgColor) ||
    isArray(params.bgColor);

  var layer: AeLayer | null = null;
  if (action !== "update" || hasLayerSelector || !hasCompUpdates) {
    layer = resolveLayer(comp, params as LayerSelector);
  }

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var updatedFields: string[] = [];
    var warnings: string[] = [];

    if (action === "delete") {
      if (!layer) {
        throw makeHostError("ERR_HOST_EXECUTION", "Target layer not found for delete");
      }
      var deletedIdx = layer.index;
      if (typeof layer.remove !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support remove()");
      }
      layer.remove();
      return {
        compName: comp.name,
        action: "delete",
        layer: null,
        deletedLayerIndex: deletedIdx,
        updatedFields: updatedFields,
      };
    }

    if (action === "duplicate") {
      if (!layer || typeof layer.duplicate !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support duplicate()");
      }
      var duplicated = layer.duplicate();
      if (typeof params.name === "string" && params.name.length > 0) {
        duplicated.name = params.name;
        updatedFields.push("name");
      }
      return {
        compName: comp.name,
        action: "duplicate",
        layer: summarizeLayer(duplicated),
        updatedFields: updatedFields,
      };
    }

    if (action === "reorder") {
      if (!layer) {
        throw makeHostError("ERR_HOST_EXECUTION", "Target layer not found for reorder");
      }
      if (params.moveToBeginning === true) {
        if (typeof layer.moveToBeginning !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support moveToBeginning()");
        }
        layer.moveToBeginning();
        updatedFields.push("moveToBeginning");
      } else if (params.moveToEnd === true) {
        if (typeof layer.moveToEnd !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support moveToEnd()");
        }
        layer.moveToEnd();
        updatedFields.push("moveToEnd");
      } else if (typeof params.moveBeforeIndex === "number") {
        var beforeTarget = resolveLayer(comp, { layerIndex: params.moveBeforeIndex });
        if (typeof layer.moveBefore !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support moveBefore()");
        }
        layer.moveBefore(beforeTarget);
        updatedFields.push("moveBeforeIndex");
      } else if (typeof params.moveAfterIndex === "number") {
        var afterTarget = resolveLayer(comp, { layerIndex: params.moveAfterIndex });
        if (typeof layer.moveAfter !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "Layer does not support moveAfter()");
        }
        layer.moveAfter(afterTarget);
        updatedFields.push("moveAfterIndex");
      } else {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Reorder action requires moveBeforeIndex, moveAfterIndex, moveToBeginning, or moveToEnd",
        );
      }

      return {
        compName: comp.name,
        action: "reorder",
        layer: summarizeLayer(layer),
        updatedFields: updatedFields,
      };
    }

    if (action !== "update") {
      throw makeHostError("ERR_INVALID_PARAMS", "Unsupported modify_layer action: " + action);
    }

    if (layer) {
      if (typeof params.name === "string" && params.name.length > 0) {
        layer.name = params.name;
        updatedFields.push("name");
      }
      if (typeof params.enabled === "boolean") {
        layer.enabled = params.enabled;
        updatedFields.push("enabled");
      }
      if (typeof params.audioEnabled === "boolean") {
        var layerHasAudio: boolean | undefined = undefined;
        try {
          if (typeof layer.hasAudio === "boolean") {
            layerHasAudio = layer.hasAudio;
          }
        } catch (audioFlagErr) {
          void audioFlagErr;
        }
        if (params.audioEnabled === true && layerHasAudio === false) {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            'Cannot enable audio on layer "' +
              String(layer.name || layer.index) +
              '" because it has no audio stream (hasAudio is false)',
          );
        }
        layer.audioEnabled = params.audioEnabled;
        updatedFields.push("audioEnabled");
      }
      if (typeof params.solo === "boolean") {
        layer.solo = params.solo;
        updatedFields.push("solo");
      }
      if (typeof params.shy === "boolean") {
        layer.shy = params.shy;
        updatedFields.push("shy");
      }
      if (typeof params.locked === "boolean") {
        layer.locked = params.locked;
        updatedFields.push("locked");
      }
      if (typeof params.blendMode === "string") {
        var bm = mapBlendMode(params.blendMode);
        if (bm === null) {
          throw makeHostError("ERR_INVALID_PARAMS", "Unsupported blendMode: " + params.blendMode);
        }
        layer.blendingMode = bm;
        updatedFields.push("blendMode");
      }
      if (typeof params.motionBlur === "boolean") {
        layer.motionBlur = params.motionBlur;
        updatedFields.push("motionBlur");
      }
      if (typeof params.threeD === "boolean") {
        layer.threeDLayer = params.threeD;
        updatedFields.push("threeD");
      }
      if (typeof params.collapseTransformation === "boolean") {
        var canSetCollapse: boolean | undefined = undefined;
        try {
          if (typeof layer.canSetCollapseTransformation === "boolean") {
            canSetCollapse = layer.canSetCollapseTransformation;
          }
        } catch (collapseFlagErr) {
          void collapseFlagErr;
        }
        if (canSetCollapse === false) {
          var currentCollapse: boolean | undefined = undefined;
          try {
            if (typeof layer.collapseTransformation === "boolean") {
              currentCollapse = layer.collapseTransformation;
            }
          } catch (collapseReadErr) {
            void collapseReadErr;
          }
          if (currentCollapse === params.collapseTransformation) {
            warnings.push(
              'Skipped collapseTransformation on layer "' +
                String(layer.name || layer.index) +
                '" because canSetCollapseTransformation is false and layer already has collapseTransformation=' +
                String(params.collapseTransformation),
            );
          } else {
            throw makeHostError(
              "ERR_HOST_EXECUTION",
              "Layer does not support changing collapseTransformation (canSetCollapseTransformation is false)",
            );
          }
        } else {
          layer.collapseTransformation = params.collapseTransformation;
          updatedFields.push("collapseTransformation");
        }
      }
      if (
        Object.prototype.hasOwnProperty.call(params, "parentIndex") &&
        params.parentIndex !== undefined
      ) {
        if (params.parentIndex === null) {
          layer.parent = null;
          updatedFields.push("parentIndex");
        } else if (typeof params.parentIndex === "number") {
          if (params.parentIndex === layer.index) {
            throw makeHostError("ERR_INVALID_PARAMS", "A layer cannot be parented to itself");
          }
          var parentLayer = resolveLayer(comp, { layerIndex: params.parentIndex });
          layer.parent = parentLayer;
          updatedFields.push("parentIndex");
        }
      }
      if (typeof params.separateDimensions === "boolean") {
        var transformGroup = layer.property("ADBE Transform Group") as AePropertyGroup | null;
        var posProp = transformGroup
          ? (transformGroup.property("ADBE Position") as AeProperty | null)
          : null;
        if (!posProp) {
          throw makeHostError("ERR_HOST_EXECUTION", "Target layer has no Position property");
        }
        posProp.dimensionsSeparated = params.separateDimensions;
        updatedFields.push("separateDimensions");
      }
      if (typeof params.startTime === "number") {
        layer.startTime = params.startTime;
        updatedFields.push("startTime");
      }
      if (typeof params.inPoint === "number") {
        layer.inPoint = params.inPoint;
        updatedFields.push("inPoint");
      }
      if (typeof params.outPoint === "number") {
        layer.outPoint = params.outPoint;
        updatedFields.push("outPoint");
      }
    }

    if (typeof params.compMotionBlur === "boolean") {
      comp.motionBlur = params.compMotionBlur;
      updatedFields.push("compMotionBlur");
    }
    var shutterVal: number | undefined = undefined;
    if (typeof params.compShutterAngle === "number") {
      shutterVal = params.compShutterAngle;
    } else if (typeof params.shutterAngle === "number") {
      shutterVal = params.shutterAngle;
    }
    if (typeof shutterVal === "number") {
      comp.shutterAngle = shutterVal;
      updatedFields.push("compShutterAngle");
    }
    var bgVal: number[] | undefined = undefined;
    if (isArray(params.compBgColor)) {
      bgVal = params.compBgColor as number[];
    } else if (isArray(params.bgColor)) {
      bgVal = params.bgColor as number[];
    }
    if (bgVal) {
      comp.bgColor = bgVal;
      updatedFields.push("compBgColor");
    }

    var updateResult: Record<string, unknown> = {
      compName: comp.name,
      action: "update",
      layer: layer ? summarizeLayer(layer) : null,
      updatedFields: updatedFields,
    };
    if (warnings.length > 0) {
      updateResult.warnings = warnings;
    }
    return updateResult;
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handlePrecompose(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.precompose";
  var comp = resolveComp(params as CompSelector);
  var rawIndices = params.layerIndices;
  if (!isArray(rawIndices) || rawIndices.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "layerIndices must be a non-empty array");
  }
  var name = typeof params.name === "string" ? params.name : "";
  if (name.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Precomp name is required");
  }
  var moveAllAttributes = params.moveAllAttributes !== false;

  var indices: number[] = [];
  for (var i = 0; i < rawIndices.length; i += 1) {
    var idx = rawIndices[i];
    if (
      typeof idx !== "number" ||
      !isFinite(idx) ||
      Math.floor(idx) !== idx ||
      idx < 1 ||
      idx > comp.numLayers
    ) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Invalid layer index for precompose: " + String(idx),
      );
    }
    indices.push(idx);
  }

  if (typeof comp.layers.precompose !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "Composition does not support precompose()");
  }

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var precomp = comp.layers.precompose(indices, name, moveAllAttributes);
    var precompLayer: AeLayer | null = null;
    for (var j = 1; j <= comp.numLayers; j += 1) {
      var candidate = comp.layer(j);
      if (candidate.source && candidate.source.id === precomp.id) {
        precompLayer = candidate;
        break;
      }
    }
    if (!precompLayer) {
      for (var k = 1; k <= comp.numLayers; k += 1) {
        var byName = comp.layer(k);
        if (byName.name === name) {
          precompLayer = byName;
          break;
        }
      }
    }
    if (!precompLayer) {
      throw makeHostError("ERR_HOST_EXECUTION", "Could not locate newly created precomp layer");
    }

    return {
      parentCompName: comp.name,
      precomp: summarizeComp(precomp),
      precompLayer: summarizeLayer(precompLayer),
      movedLayerCount: indices.length,
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

function setRangeFontCapsOptionSafe(
  rangeObj: AeCharacterRange,
  mode: "normal" | "all" | "small",
): void {
  try {
    if (typeof FontCapsOption !== "undefined" && FontCapsOption) {
      if (mode === "all") {
        rangeObj.fontCapsOption = FontCapsOption.FONT_ALL_CAPS;
      } else if (mode === "small") {
        rangeObj.fontCapsOption = FontCapsOption.FONT_SMALL_CAPS;
      } else {
        rangeObj.fontCapsOption = FontCapsOption.FONT_NORMAL_CAPS;
      }
    }
  } catch (err) {
    void err;
  }
}

function hasAnyCharacterRangeStyleField(spec: Record<string, unknown>): boolean {
  if (typeof spec.font === "string" && spec.font.length > 0) return true;
  if (typeof spec.fontSize === "number" && isFinite(spec.fontSize) && spec.fontSize > 0) {
    return true;
  }
  if (isArray(spec.fillColor)) return true;
  if (typeof spec.applyFill === "boolean") return true;
  if (isArray(spec.strokeColor)) return true;
  if (typeof spec.strokeWidth === "number" && isFinite(spec.strokeWidth) && spec.strokeWidth >= 0) {
    return true;
  }
  if (typeof spec.applyStroke === "boolean") return true;
  if (typeof spec.strokeOverFill === "boolean") return true;
  if (typeof spec.tracking === "number" && isFinite(spec.tracking)) return true;
  if (typeof spec.baselineShift === "number" && isFinite(spec.baselineShift)) return true;
  if (typeof spec.allCaps === "boolean") return true;
  if (typeof spec.smallCaps === "boolean") return true;
  if (typeof spec.fauxBold === "boolean") return true;
  if (typeof spec.fauxItalic === "boolean") return true;
  if (
    typeof spec.horizontalScale === "number" &&
    isFinite(spec.horizontalScale) &&
    spec.horizontalScale > 0
  ) {
    return true;
  }
  if (
    typeof spec.verticalScale === "number" &&
    isFinite(spec.verticalScale) &&
    spec.verticalScale > 0
  ) {
    return true;
  }
  return false;
}

function applyCharacterRangeStyle(rangeObj: AeCharacterRange, spec: Record<string, unknown>): void {
  if (typeof spec.font === "string" && spec.font.length > 0) {
    rangeObj.font = spec.font;
  }
  if (typeof spec.fontSize === "number" && isFinite(spec.fontSize) && spec.fontSize > 0) {
    rangeObj.fontSize = spec.fontSize;
  }
  if (typeof spec.applyFill === "boolean") {
    rangeObj.applyFill = spec.applyFill;
  }
  if (isArray(spec.fillColor)) {
    if (typeof spec.applyFill !== "boolean") {
      rangeObj.applyFill = true;
    }
    rangeObj.fillColor = spec.fillColor as number[];
  }

  var hasStrokeColor = isArray(spec.strokeColor);
  var hasStrokeWidth =
    typeof spec.strokeWidth === "number" && isFinite(spec.strokeWidth) && spec.strokeWidth >= 0;
  if (spec.applyStroke === false) {
    rangeObj.applyStroke = false;
  } else {
    var shouldEnableStroke = spec.applyStroke === true || hasStrokeColor || hasStrokeWidth;
    if (shouldEnableStroke) {
      rangeObj.applyStroke = true;
    }
    if (hasStrokeColor) {
      rangeObj.strokeColor = spec.strokeColor as number[];
    }
    if (hasStrokeWidth) {
      rangeObj.strokeWidth = spec.strokeWidth as number;
    }
  }
  if (typeof spec.strokeOverFill === "boolean") {
    rangeObj.strokeOverFill = spec.strokeOverFill;
  }
  if (typeof spec.tracking === "number" && isFinite(spec.tracking)) {
    rangeObj.tracking = spec.tracking;
  }
  if (typeof spec.baselineShift === "number" && isFinite(spec.baselineShift)) {
    rangeObj.baselineShift = spec.baselineShift;
  }
  if (typeof spec.allCaps === "boolean" || typeof spec.smallCaps === "boolean") {
    if (spec.allCaps === true) {
      setRangeFontCapsOptionSafe(rangeObj, "all");
    } else if (spec.smallCaps === true) {
      setRangeFontCapsOptionSafe(rangeObj, "small");
    } else {
      setRangeFontCapsOptionSafe(rangeObj, "normal");
    }
    if (typeof spec.allCaps === "boolean") {
      try {
        rangeObj.allCaps = spec.allCaps;
      } catch (allCapsErr) {
        void allCapsErr;
      }
    }
    if (typeof spec.smallCaps === "boolean") {
      try {
        rangeObj.smallCaps = spec.smallCaps;
      } catch (smallCapsErr) {
        void smallCapsErr;
      }
    }
  }
  if (typeof spec.fauxBold === "boolean") {
    rangeObj.fauxBold = spec.fauxBold;
  }
  if (typeof spec.fauxItalic === "boolean") {
    rangeObj.fauxItalic = spec.fauxItalic;
  }
  if (
    typeof spec.horizontalScale === "number" &&
    isFinite(spec.horizontalScale) &&
    spec.horizontalScale > 0
  ) {
    rangeObj.horizontalScale = spec.horizontalScale;
  }
  if (
    typeof spec.verticalScale === "number" &&
    isFinite(spec.verticalScale) &&
    spec.verticalScale > 0
  ) {
    rangeObj.verticalScale = spec.verticalScale;
  }
}

export function handleStyleText(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.style_text";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);

  var textProps = layer.property("ADBE Text Properties") as AePropertyGroup | null;
  var sourceTextProp = textProps
    ? (textProps.property("ADBE Text Document") as AeProperty | null)
    : null;
  if (!sourceTextProp) {
    throw makeHostError("ERR_HOST_EXECUTION", "Target layer is not a text layer");
  }

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var requestedJustification: number | null = null;
    if (typeof params.justification === "string") {
      requestedJustification = mapJustification(params.justification);
    }
    var doc = sourceTextProp.value as AeTextDocument;
    var hasRanges = isArray(params.characterRanges) && params.characterRanges.length > 0;
    var resolvedRanges: Array<{
      start: number;
      end: number;
      spec: Record<string, unknown>;
    }> = [];

    if (hasRanges) {
      if (typeof doc.characterRange !== "function") {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "TextDocument.characterRange() is unavailable (requires After Effects 24.3+)",
        );
      }

      var targetText = "";
      if (typeof params.text === "string") {
        targetText = params.text;
      } else if (typeof doc.text === "string") {
        targetText = doc.text;
      }

      var rawRanges = params.characterRanges as unknown[];
      for (var r = 0; r < rawRanges.length; r += 1) {
        var rawEntry = rawRanges[r];
        if (!rawEntry || typeof rawEntry !== "object") {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "characterRanges[" + String(r) + "] must be an object",
          );
        }
        var rangeSpec = rawEntry as Record<string, unknown>;
        if (!hasAnyCharacterRangeStyleField(rangeSpec)) {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "characterRanges[" + String(r) + "] must specify at least one character style property",
          );
        }

        var hasSub = typeof rangeSpec.substring === "string" && rangeSpec.substring.length > 0;
        var hasStart = typeof rangeSpec.startIndex === "number";
        var hasEnd = typeof rangeSpec.endIndex === "number";
        var hasAnyIdx = hasStart || hasEnd;

        if (hasSub && hasAnyIdx) {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "characterRanges[" +
              String(r) +
              "] cannot specify both substring and startIndex/endIndex",
          );
        }

        var startIdx = 0;
        var endIdx = 0;
        if (hasSub) {
          var needle = rangeSpec.substring as string;
          var occurrence = 1;
          if (typeof rangeSpec.occurrence !== "undefined") {
            var occOk =
              typeof rangeSpec.occurrence === "number" &&
              isFinite(rangeSpec.occurrence) &&
              Math.floor(rangeSpec.occurrence) === rangeSpec.occurrence &&
              rangeSpec.occurrence >= 1;
            if (!occOk) {
              throw makeHostError(
                "ERR_INVALID_PARAMS",
                "characterRanges[" + String(r) + "] occurrence must be a positive integer",
              );
            }
            occurrence = rangeSpec.occurrence as number;
          }

          var searchFrom = 0;
          var matchPos = -1;
          var foundCount = 0;
          while (foundCount < occurrence) {
            matchPos = targetText.indexOf(needle, searchFrom);
            if (matchPos === -1) {
              break;
            }
            foundCount += 1;
            if (foundCount < occurrence) {
              searchFrom = matchPos + needle.length;
            }
          }
          if (foundCount < occurrence || matchPos < 0) {
            throw makeHostError(
              "ERR_INVALID_PARAMS",
              "characterRanges[" +
                String(r) +
                "] substring '" +
                needle +
                "' occurrence " +
                String(occurrence) +
                " was not found in text",
            );
          }
          startIdx = matchPos;
          endIdx = matchPos + needle.length;
        } else {
          if (!hasStart || !hasEnd) {
            throw makeHostError(
              "ERR_INVALID_PARAMS",
              "characterRanges[" +
                String(r) +
                "] requires both startIndex and endIndex or substring",
            );
          }
          var sVal = rangeSpec.startIndex as number;
          var eVal = rangeSpec.endIndex as number;
          var validBounds =
            isFinite(sVal) &&
            isFinite(eVal) &&
            Math.floor(sVal) === sVal &&
            Math.floor(eVal) === eVal &&
            sVal >= 0 &&
            eVal > sVal &&
            eVal <= targetText.length;
          if (!validBounds) {
            throw makeHostError(
              "ERR_INVALID_PARAMS",
              "characterRanges[" +
                String(r) +
                "] bounds [" +
                String(sVal) +
                ", " +
                String(eVal) +
                ") are out of range for text length " +
                String(targetText.length),
            );
          }
          startIdx = sVal;
          endIdx = eVal;
        }

        resolvedRanges.push({
          start: startIdx,
          end: endIdx,
          spec: rangeSpec,
        });
      }
    }

    var appliedProperties = applyTextStyleToDocument(doc, params);
    if (appliedProperties.length === 0 && !hasRanges) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "At least one text content or style property must be provided",
      );
    }

    if (hasRanges) {
      for (var ar = 0; ar < resolvedRanges.length; ar += 1) {
        var resolved = resolvedRanges[ar]!;
        var charRange = doc.characterRange!(resolved.start, resolved.end);
        applyCharacterRangeStyle(charRange, resolved.spec);
      }
      appliedProperties.push("characterRanges");
    }

    sourceTextProp.setValue(doc);

    if (requestedJustification !== null) {
      var verifyDoc = sourceTextProp.value as AeTextDocument | null;
      if (
        verifyDoc &&
        typeof verifyDoc === "object" &&
        verifyDoc.justification !== requestedJustification
      ) {
        verifyDoc.justification = requestedJustification;
        sourceTextProp.setValue(verifyDoc);
        var recheckDoc = sourceTextProp.value as AeTextDocument | null;
        if (
          recheckDoc &&
          typeof recheckDoc === "object" &&
          recheckDoc.justification !== requestedJustification
        ) {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "After Effects failed to persist requested text justification '" +
              String(params.justification) +
              "' (expected " +
              String(requestedJustification) +
              ", read back " +
              String(recheckDoc.justification) +
              ")",
          );
        }
      }
    }

    var out: Record<string, unknown> = {
      compName: comp.name,
      layerIndex: layer.index,
      layerName: layer.name,
      appliedProperties: appliedProperties,
    };
    if (typeof doc.font === "string" && doc.font.length > 0) {
      out.font = doc.font;
    }
    if (typeof doc.fontSize === "number" && isFinite(doc.fontSize) && doc.fontSize > 0) {
      out.fontSize = doc.fontSize;
    }
    if (hasRanges) {
      out.characterRangesApplied = resolvedRanges.length;
    }
    return out;
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handleTextAnimate(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.text_animate";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);

  var textProps = layer.property("ADBE Text Properties") as AePropertyGroup | null;
  var animators = textProps
    ? (textProps.property("ADBE Text Animators") as AePropertyGroup | null)
    : null;
  if (!animators) {
    throw makeHostError("ERR_HOST_EXECUTION", "Target layer is not a text layer");
  }

  var preset = typeof params.preset === "string" ? params.preset : "fade_up";
  var basedOn = typeof params.basedOn === "string" ? params.basedOn : "words";
  var selectorMode = typeof params.selectorMode === "string" ? params.selectorMode : "range";
  var startTime = typeof params.startTime === "number" ? params.startTime : 0;
  var duration = typeof params.duration === "number" && params.duration > 0 ? params.duration : 0.6;
  var animatorName =
    typeof params.animatorName === "string" && params.animatorName.length > 0
      ? params.animatorName
      : "Pulse " + preset;

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var animator = animators.addProperty("ADBE Text Animator") as AePropertyGroup;
    var clipMaskAdded = false;
    try {
      animator.name = animatorName;

      var animatorProps = animator.property(
        "ADBE Text Animator Properties",
      ) as AePropertyGroup | null;
      var selectors = animator.property("ADBE Text Selectors") as AePropertyGroup | null;
      if (!animatorProps || !selectors) {
        throw makeHostError("ERR_HOST_EXECUTION", "Text animator missing Properties or Selectors");
      }

      var positionOffset: number[] | undefined = undefined;
      if (isArray(params.positionOffset)) {
        positionOffset = params.positionOffset as number[];
      } else if (preset === "fade_up") {
        positionOffset = [0, 40];
      } else if (preset === "slide_in") {
        positionOffset = [-80, 0];
      }
      var scaleVal: number[] | undefined = undefined;
      if (isArray(params.scale)) {
        scaleVal = params.scale as number[];
      } else if (preset === "scale_pop") {
        scaleVal = [0, 0];
      }
      var rotationVal = typeof params.rotation === "number" ? params.rotation : undefined;
      var opacityVal: number | undefined = undefined;
      if (typeof params.opacity === "number") {
        opacityVal = params.opacity;
      } else if (preset !== "custom") {
        opacityVal = 0;
      }
      var trackingVal: number | undefined = undefined;
      if (typeof params.trackingAmount === "number") {
        trackingVal = params.trackingAmount;
      } else if (preset === "tracking_reveal") {
        trackingVal = 40;
      }
      var charOffsetVal: number | undefined = undefined;
      if (typeof params.characterOffset === "number") {
        charOffsetVal = params.characterOffset;
      } else if (preset === "character_offset") {
        charOffsetVal = 12;
      }
      var blurVal: number[] | undefined = undefined;
      if (isArray(params.blur)) {
        blurVal = params.blur as number[];
      } else if (preset === "blur_in") {
        blurVal = [24, 24];
      }

      if (positionOffset) {
        var posProp = animatorProps.addProperty("ADBE Text Position 3D") as AeProperty;
        posProp.setValue(
          positionOffset.length >= 3
            ? [positionOffset[0], positionOffset[1], positionOffset[2]]
            : [positionOffset[0], positionOffset[1], 0],
        );
      }
      if (scaleVal) {
        var scaleProp = animatorProps.addProperty("ADBE Text Scale 3D") as AeProperty;
        scaleProp.setValue(
          scaleVal.length >= 3
            ? [scaleVal[0], scaleVal[1], scaleVal[2]]
            : [scaleVal[0], scaleVal[1], 100],
        );
      }
      if (typeof rotationVal === "number") {
        var rotProp = animatorProps.addProperty("ADBE Text Rotation") as AeProperty;
        rotProp.setValue(rotationVal);
      }
      if (typeof opacityVal === "number") {
        var opProp = animatorProps.addProperty("ADBE Text Opacity") as AeProperty;
        opProp.setValue(opacityVal);
      }
      if (typeof trackingVal === "number") {
        var trkProp = animatorProps.addProperty("ADBE Text Tracking Amount") as AeProperty;
        trkProp.setValue(trackingVal);
      }
      if (typeof charOffsetVal === "number") {
        var coProp = animatorProps.addProperty("ADBE Text Character Offset") as AeProperty;
        coProp.setValue(charOffsetVal);
      }
      if (blurVal) {
        var blurProp = animatorProps.addProperty("ADBE Text Blur") as AeProperty;
        blurProp.setValue(blurVal);
      }

      var basedOnNum = mapBasedOnEnum(basedOn);
      var selectorRangeMode = mapSelectorRangeMode(params.mode);
      var unitsMode = params.units === "index" ? "index" : "percentage";
      if (selectorMode === "expression" || typeof params.expressionSelector === "string") {
        var exprSel = selectors.addProperty("ADBE Text Expressible Selector") as AePropertyGroup;
        var exprBasedOnSet = setPropDirectOrAdvanced(exprSel, "ADBE Text Range Type2", basedOnNum);
        if (!exprBasedOnSet) {
          setPropIfPresent(exprSel, "ADBE Text Expressible Based On", basedOnNum);
        }
        if (selectorRangeMode !== null) {
          setPropDirectOrAdvanced(exprSel, "ADBE Text Selector Mode", selectorRangeMode);
        }
        var amtProp = exprSel.property("ADBE Text Expressible Amount") as AeProperty | null;
        if (amtProp) {
          var defaultExpr =
            "var st=" +
            String(startTime) +
            ";var dur=" +
            String(duration) +
            ";var delay=(textIndex-1)/Math.max(1,textTotal)*(dur*0.5);" +
            "var t=Math.max(0,Math.min(1,(time-(st+delay))/Math.max(0.001,dur*0.5)));" +
            "var e=1-Math.pow(1-t,3);(1-e)*100;";
          amtProp.expression =
            typeof params.expressionSelector === "string" && params.expressionSelector.length > 0
              ? params.expressionSelector
              : defaultExpr;
          amtProp.expressionEnabled = true;
        }
      } else if (selectorMode === "wiggly") {
        var wigSel = selectors.addProperty("ADBE Text Wiggly Selector") as AePropertyGroup;
        setPropDirectOrAdvanced(wigSel, "ADBE Text Range Type2", basedOnNum);
        if (selectorRangeMode !== null) {
          setPropDirectOrAdvanced(wigSel, "ADBE Text Selector Mode", selectorRangeMode);
        }
      } else {
        var rangeSel = selectors.addProperty("ADBE Text Selector") as AePropertyGroup;
        var adv = rangeSel.property("ADBE Text Range Advanced") as AePropertyGroup | null;
        var isIndexUnits = unitsMode === "index";
        if (adv) {
          setPropIfPresent(adv, "ADBE Text Range Units", isIndexUnits ? 2 : 1);
        }
        var offsetProp: AeProperty | null = null;
        var offsetStart = -100;
        var offsetEnd = 100;
        if (isIndexUnits) {
          var unitCount = countTextUnitsForBasedOn(textProps, basedOn);
          setPropIfPresent(rangeSel, "ADBE Text Index Start", 0);
          setPropIfPresent(rangeSel, "ADBE Text Index End", unitCount);
          offsetProp = rangeSel.property("ADBE Text Index Offset") as AeProperty | null;
          offsetStart = -unitCount;
          offsetEnd = unitCount;
        } else {
          setPropIfPresent(rangeSel, "ADBE Text Percent Start", 0);
          setPropIfPresent(rangeSel, "ADBE Text Percent End", 100);
          offsetProp = rangeSel.property("ADBE Text Percent Offset") as AeProperty | null;
        }
        if (offsetProp) {
          offsetProp.setValueAtTime(startTime, offsetStart);
          offsetProp.setValueAtTime(startTime + duration, offsetEnd);
          if (
            typeof KeyframeEase === "function" &&
            typeof offsetProp.setTemporalEaseAtKey === "function"
          ) {
            var k1 = offsetProp.nearestKeyIndex(startTime);
            var k2 = offsetProp.nearestKeyIndex(startTime + duration);
            offsetProp.setTemporalEaseAtKey(
              k1,
              buildPropertyEaseArray(offsetProp, k1, 0, 33),
              buildPropertyEaseArray(offsetProp, k1, 0, 33),
            );
            offsetProp.setTemporalEaseAtKey(
              k2,
              buildPropertyEaseArray(offsetProp, k2, 0, 80),
              buildPropertyEaseArray(offsetProp, k2, 0, 33),
            );
          }
        }
        if (adv) {
          setPropIfPresent(adv, "ADBE Text Range Type2", basedOnNum);
          if (selectorRangeMode !== null) {
            setPropIfPresent(adv, "ADBE Text Selector Mode", selectorRangeMode);
          }
          setPropIfPresent(adv, "ADBE Text Range Shape", 2);
          var easeLow = typeof params.staggerOverlap === "number" ? params.staggerOverlap : 100;
          setPropIfPresent(adv, "ADBE Text Levels Min Ease", easeLow);
        }
      }

      if (params.clipToBoundsMask === true) {
        var masksParade = layer.property("ADBE Mask Parade") as AePropertyGroup | null;
        if (masksParade) {
          var sampleTime = startTime + duration;
          var rect: AeRectBounds =
            typeof layer.sourceRectAtTime === "function"
              ? layer.sourceRectAtTime(sampleTime, false)
              : { left: 0, top: 0, width: comp.width, height: comp.height };
          var pad = 4;
          var clipAtom = masksParade.addProperty("ADBE Mask Atom") as AePropertyGroup;
          clipAtom.name = "Pulse Text Clip Mask";
          var clipShape = buildMaskShapeObject(
            {
              type: "rect",
              left: rect.left - pad,
              top: rect.top - pad,
              width: Math.max(1, rect.width + pad * 2),
              height: Math.max(1, rect.height + pad * 2),
            },
            comp,
          );
          setPropIfPresent(clipAtom, "ADBE Mask Shape", clipShape);
          var addMode = mapMaskMode("add");
          if (addMode !== null) {
            clipAtom.maskMode = addMode;
          }
          clipMaskAdded = true;
        }
      }
    } catch (err) {
      try {
        if (animator && typeof animator.remove === "function") {
          animator.remove();
        }
      } catch (remErr) {
        void remErr;
      }
      throw err;
    }

    return {
      compName: comp.name,
      layerIndex: layer.index,
      layerName: layer.name,
      animatorName: animatorName,
      preset: preset,
      basedOn: basedOn,
      clipMaskAdded: clipMaskAdded,
    };
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}

export function handleMaskAndMatte(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var method = "ae.mask_and_matte";
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);

  var hasMask = Boolean(params.mask && typeof params.mask === "object");
  var hasMatte = Boolean(params.trackMatte && typeof params.trackMatte === "object");
  if (!hasMask && !hasMatte) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "At least one of mask or trackMatte must be provided",
    );
  }

  var manageUndo = !(options && options.skipUndoGroup);
  if (manageUndo) {
    app.beginUndoGroup("Pulse: " + method);
  }
  try {
    var result: Record<string, unknown> = {
      compName: comp.name,
      layerIndex: layer.index,
      layerName: layer.name,
    };

    if (hasMask) {
      var maskSpec = params.mask as Record<string, unknown>;
      var masksParade = layer.property("ADBE Mask Parade") as AePropertyGroup | null;
      if (!masksParade) {
        throw makeHostError("ERR_HOST_EXECUTION", "Target layer does not support masks");
      }
      var maskAtom = masksParade.addProperty("ADBE Mask Atom") as AePropertyGroup;
      if (typeof maskSpec.name === "string" && maskSpec.name.length > 0) {
        maskAtom.name = maskSpec.name;
      }
      var shapeSpec =
        maskSpec.shape && typeof maskSpec.shape === "object"
          ? (maskSpec.shape as Record<string, unknown>)
          : { type: "rect" };
      var shapeObj = buildMaskShapeObject(shapeSpec, comp);
      setPropIfPresent(maskAtom, "ADBE Mask Shape", shapeObj);

      var modeStr = typeof maskSpec.mode === "string" ? maskSpec.mode : "add";
      var modeEnum = mapMaskMode(modeStr);
      if (modeEnum !== null) {
        maskAtom.maskMode = modeEnum;
      }
      if (typeof maskSpec.inverted === "boolean") {
        maskAtom.inverted = maskSpec.inverted;
      }
      if (isArray(maskSpec.feather)) {
        setPropIfPresent(maskAtom, "ADBE Mask Feather", maskSpec.feather);
      }
      if (typeof maskSpec.opacity === "number") {
        setPropIfPresent(maskAtom, "ADBE Mask Opacity", maskSpec.opacity);
      }
      if (typeof maskSpec.expansion === "number") {
        setPropIfPresent(maskAtom, "ADBE Mask Offset", maskSpec.expansion);
      }

      result.maskIndex = maskAtom.propertyIndex;
      result.maskName = String(maskAtom.name || "Mask " + String(maskAtom.propertyIndex));
    }

    if (hasMatte) {
      var matteSpec = params.trackMatte as Record<string, unknown>;
      var matteTypeStr = typeof matteSpec.type === "string" ? matteSpec.type : "none";
      var matteEnum = mapTrackMatteType(matteTypeStr);
      if (matteEnum === null) {
        throw makeHostError("ERR_INVALID_PARAMS", "Unsupported trackMatte type: " + matteTypeStr);
      }

      if (matteTypeStr === "none") {
        if (typeof layer.removeTrackMatte === "function") {
          layer.removeTrackMatte();
          try {
            var noMatteVal = 0;
            if (
              typeof TrackMatteType !== "undefined" &&
              TrackMatteType &&
              typeof TrackMatteType.NO_TRACK_MATTE !== "undefined"
            ) {
              noMatteVal = TrackMatteType.NO_TRACK_MATTE;
            }
            layer.trackMatteType = noMatteVal;
          } catch (resetErr) {
            void resetErr;
          }
        } else if (typeof layer.setTrackMatte === "function") {
          layer.setTrackMatte(null, matteEnum);
        } else {
          layer.trackMatteType = matteEnum;
        }
        result.trackMatteType = "none";
        result.matteLayerIndex = null;
      } else {
        var matteLayer: AeLayer;
        var hasMatteIdx = typeof matteSpec.matteLayerIndex === "number";
        var hasMatteName =
          typeof matteSpec.matteLayerName === "string" && matteSpec.matteLayerName.length > 0;
        if (hasMatteIdx || hasMatteName) {
          matteLayer = resolveLayer(comp, {
            layerIndex:
              typeof matteSpec.matteLayerIndex === "number" ? matteSpec.matteLayerIndex : undefined,
            layerName:
              typeof matteSpec.matteLayerName === "string" ? matteSpec.matteLayerName : undefined,
          });
        } else if (layer.index > 1) {
          matteLayer = comp.layer(layer.index - 1);
        } else {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "Track matte requires matteLayerIndex/matteLayerName or a layer above the target layer",
          );
        }

        if (typeof layer.setTrackMatte === "function") {
          layer.setTrackMatte(matteLayer, matteEnum);
        } else if (matteLayer.index === layer.index - 1) {
          layer.trackMatteType = matteEnum;
        } else {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "After Effects 23+ setTrackMatte() is required for non-adjacent track matte layers",
          );
        }
        result.trackMatteType = matteTypeStr;
        result.matteLayerIndex = matteLayer.index;
      }
    }

    return result;
  } finally {
    if (manageUndo) {
      app.endUndoGroup();
    }
  }
}
