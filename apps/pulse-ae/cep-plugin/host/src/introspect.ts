/* eslint-disable no-var */
export interface HostError extends Error {
  pulseCode: string;
}

export function makeHostError(code: string, message: string): HostError {
  var err = new Error(message) as HostError;
  err.pulseCode = code;
  return err;
}

export function isArray(value: unknown): value is unknown[] {
  return Object.prototype.toString.call(value) === "[object Array]";
}

export function isCompItem(item: AeItem | null | undefined): item is AeCompItem {
  if (!item) {
    return false;
  }
  try {
    return item instanceof CompItem;
  } catch (err) {
    void err;
    return false;
  }
}

export function requireProject(): AeProject {
  if (typeof app === "undefined" || !app || !app.project) {
    throw makeHostError("ERR_HOST_EXECUTION", "No active After Effects project");
  }
  return app.project;
}

export interface CompSelector {
  compId?: number;
  compName?: string;
}

export interface LayerSelector extends CompSelector {
  layerIndex?: number;
  layerName?: string;
}

var suppressDialogsDepth = 0;

export function enterSuppressDialogs(): boolean {
  if (typeof app === "undefined" || !app || typeof app.beginSuppressDialogs !== "function") {
    return false;
  }
  if (suppressDialogsDepth === 0) {
    try {
      app.beginSuppressDialogs();
    } catch (err) {
      void err;
      return false;
    }
  }
  suppressDialogsDepth += 1;
  return true;
}

export function exitSuppressDialogs(entered: boolean): void {
  if (!entered) {
    return;
  }
  if (suppressDialogsDepth > 0) {
    suppressDialogsDepth -= 1;
  }
  if (
    suppressDialogsDepth === 0 &&
    typeof app !== "undefined" &&
    app &&
    typeof app.endSuppressDialogs === "function"
  ) {
    try {
      app.endSuppressDialogs(false);
    } catch (err) {
      void err;
    }
  }
}

function readNumItemsSafe(project: AeProject): number {
  try {
    if (
      typeof project.numItems === "number" &&
      isFinite(project.numItems) &&
      project.numItems > 0
    ) {
      return project.numItems;
    }
  } catch (err) {
    void err;
  }
  return 0;
}

function readProjectItemSafe(project: AeProject, index: number): AeItem | null {
  try {
    var item = project.item(index);
    if (item) {
      return item;
    }
  } catch (err) {
    void err;
  }
  return null;
}

function readActiveItemSafe(project: AeProject): AeItem | null {
  try {
    if (project.activeItem) {
      return project.activeItem;
    }
  } catch (err) {
    void err;
  }
  return null;
}

function readCompNumberSafe(
  comp: AeCompItem,
  key: "id" | "width" | "height" | "frameRate" | "duration" | "numLayers",
  fallback: number,
): number {
  try {
    var val = comp[key];
    if (typeof val === "number" && isFinite(val)) {
      return val;
    }
  } catch (err) {
    void err;
  }
  return fallback;
}

function readCompNameSafe(comp: AeCompItem): string {
  try {
    if (typeof comp.name === "string") {
      return comp.name;
    }
    if (comp.name !== null && typeof comp.name !== "undefined") {
      return String(comp.name);
    }
  } catch (err) {
    void err;
  }
  return "";
}

function readParentIndexSafe(layer: AeLayer): number | null {
  try {
    var parent = layer.parent;
    if (
      parent &&
      typeof parent === "object" &&
      typeof parent.index === "number" &&
      isFinite(parent.index) &&
      parent.index >= 1
    ) {
      return parent.index;
    }
  } catch (err) {
    void err;
  }
  return null;
}

function readLayerBoolSafe(
  layer: AeLayer,
  key:
    | "audioEnabled"
    | "hasAudio"
    | "hasVideo"
    | "motionBlur"
    | "threeDLayer"
    | "collapseTransformation"
    | "solo"
    | "shy"
    | "locked",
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

function reverseBlendMode(value: number): string | undefined {
  if (typeof BlendingMode === "undefined" || !BlendingMode) {
    return undefined;
  }
  if (value === BlendingMode.NORMAL) return "normal";
  if (value === BlendingMode.DISSOLVE) return "dissolve";
  if (value === BlendingMode.DARKEN) return "darken";
  if (value === BlendingMode.MULTIPLY) return "multiply";
  if (value === BlendingMode.COLOR_BURN) return "color_burn";
  if (value === BlendingMode.LINEAR_BURN) return "linear_burn";
  if (value === BlendingMode.LIGHTEN) return "lighten";
  if (value === BlendingMode.SCREEN) return "screen";
  if (value === BlendingMode.COLOR_DODGE) return "color_dodge";
  if (value === BlendingMode.LINEAR_DODGE) return "linear_dodge";
  if (value === BlendingMode.ADD) return "add";
  if (value === BlendingMode.OVERLAY) return "overlay";
  if (value === BlendingMode.SOFT_LIGHT) return "soft_light";
  if (value === BlendingMode.HARD_LIGHT) return "hard_light";
  if (value === BlendingMode.VIVID_LIGHT) return "vivid_light";
  if (value === BlendingMode.LINEAR_LIGHT) return "linear_light";
  if (value === BlendingMode.DIFFERENCE) return "difference";
  if (value === BlendingMode.EXCLUSION) return "exclusion";
  if (value === BlendingMode.HUE) return "hue";
  if (value === BlendingMode.SATURATION) return "saturation";
  if (value === BlendingMode.COLOR) return "color";
  if (value === BlendingMode.LUMINOSITY) return "luminosity";
  return undefined;
}

function reverseTrackMatteType(value: number): string | undefined {
  if (typeof TrackMatteType === "undefined" || !TrackMatteType) {
    return undefined;
  }
  if (value === TrackMatteType.NO_TRACK_MATTE) return "none";
  if (value === TrackMatteType.ALPHA) return "alpha";
  if (value === TrackMatteType.ALPHA_INVERTED) return "alpha_inverted";
  if (value === TrackMatteType.LUMA) return "luma";
  if (value === TrackMatteType.LUMA_INVERTED) return "luma_inverted";
  return undefined;
}

function readMatteLayerIndexSafe(layer: AeLayer): number | null {
  try {
    var matte = layer.trackMatteLayer;
    if (
      matte &&
      typeof matte === "object" &&
      typeof matte.index === "number" &&
      isFinite(matte.index) &&
      matte.index >= 1
    ) {
      return matte.index;
    }
  } catch (err) {
    void err;
  }
  if (typeof layer.index === "number" && isFinite(layer.index) && layer.index > 1) {
    return layer.index - 1;
  }
  return null;
}

export function resolveComp(params: CompSelector): AeCompItem {
  var safeParams: CompSelector = params && typeof params === "object" ? params : {};
  var project = requireProject();
  var numItems = readNumItemsSafe(project);
  if (typeof safeParams.compId === "number") {
    if (typeof project.itemByID === "function") {
      try {
        var foundDirect = project.itemByID(safeParams.compId);
        if (isCompItem(foundDirect) && foundDirect.id === safeParams.compId) {
          return foundDirect;
        }
      } catch (directErr) {
        void directErr;
      }
    }
    for (var i = 1; i <= numItems; i += 1) {
      var itemById = readProjectItemSafe(project, i);
      try {
        if (isCompItem(itemById) && itemById.id === safeParams.compId) {
          return itemById;
        }
      } catch (idErr) {
        void idErr;
      }
    }
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Composition not found with id " + String(safeParams.compId),
    );
  }
  if (typeof safeParams.compName === "string" && safeParams.compName.length > 0) {
    for (var j = 1; j <= numItems; j += 1) {
      var itemByName = readProjectItemSafe(project, j);
      try {
        if (isCompItem(itemByName) && itemByName.name === safeParams.compName) {
          return itemByName;
        }
      } catch (nameErr) {
        void nameErr;
      }
    }
    throw makeHostError("ERR_HOST_EXECUTION", "Composition not found: " + safeParams.compName);
  }
  var activeItem = readActiveItemSafe(project);
  if (isCompItem(activeItem)) {
    return activeItem;
  }
  throw makeHostError("ERR_HOST_EXECUTION", "No active composition selected");
}

export function resolveLayer(comp: AeCompItem, params: LayerSelector): AeLayer {
  if (typeof params.layerIndex === "number") {
    if (params.layerIndex < 1 || params.layerIndex > comp.numLayers) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Layer index out of range: " + String(params.layerIndex),
      );
    }
    return comp.layer(params.layerIndex);
  }
  if (typeof params.layerName === "string" && params.layerName.length > 0) {
    for (var i = 1; i <= comp.numLayers; i += 1) {
      var layer = comp.layer(i);
      if (layer.name === params.layerName) {
        return layer;
      }
    }
    throw makeHostError("ERR_HOST_EXECUTION", "Layer not found: " + params.layerName);
  }
  if (comp.selectedLayers && comp.selectedLayers.length > 0) {
    var first = comp.selectedLayers[0];
    if (first) {
      return first;
    }
  }
  throw makeHostError("ERR_HOST_EXECUTION", "No layer specified and no layer is selected");
}

export function summarizeComp(comp: AeCompItem): Record<string, unknown> {
  return {
    id: readCompNumberSafe(comp, "id", 0),
    name: readCompNameSafe(comp),
    width: readCompNumberSafe(comp, "width", 0),
    height: readCompNumberSafe(comp, "height", 0),
    frameRate: readCompNumberSafe(comp, "frameRate", 30),
    duration: readCompNumberSafe(comp, "duration", 0),
    numLayers: readCompNumberSafe(comp, "numLayers", 0),
  };
}

function isInstanceOfSafe(value: unknown, ctor: unknown): boolean {
  try {
    return (
      typeof ctor === "function" && value instanceof (ctor as { new (...args: never[]): unknown })
    );
  } catch (err) {
    void err;
    return false;
  }
}

export function detectLayerType(layer: AeLayer): string {
  try {
    if (layer.adjustmentLayer) {
      return "adjustment";
    }
  } catch (err) {
    void err;
  }
  try {
    if (layer.nullLayer) {
      return "null";
    }
  } catch (err) {
    void err;
  }
  if (isInstanceOfSafe(layer, TextLayer)) {
    return "text";
  }
  if (isInstanceOfSafe(layer, ShapeLayer)) {
    return "shape";
  }
  if (isInstanceOfSafe(layer, CameraLayer)) {
    return "camera";
  }
  if (isInstanceOfSafe(layer, LightLayer)) {
    return "light";
  }
  if (isInstanceOfSafe(layer, AVLayer)) {
    try {
      if (
        layer.source &&
        layer.source.mainSource &&
        typeof layer.source.mainSource.color !== "undefined"
      ) {
        return "solid";
      }
    } catch (err) {
      void err;
    }
    return "av";
  }
  return "unknown";
}

export function summarizeLayer(layer: AeLayer): Record<string, unknown> {
  var effectMatchNames: string[] = [];
  try {
    var effects = layer.property("ADBE Effect Parade") as AePropertyGroup | null;
    if (effects && typeof effects.numProperties === "number") {
      for (var i = 1; i <= effects.numProperties; i += 1) {
        var eff = effects.property(i);
        if (eff && eff.matchName) {
          effectMatchNames.push(String(eff.matchName));
        }
      }
    }
  } catch (err) {
    void err;
  }

  var summary: Record<string, unknown> = {
    index: layer.index,
    name: String(layer.name || ""),
    layerType: detectLayerType(layer),
    enabled: Boolean(layer.enabled),
    inPoint: layer.inPoint,
    outPoint: layer.outPoint,
    startTime: layer.startTime,
    parentIndex: readParentIndexSafe(layer),
    effectMatchNames: effectMatchNames,
  };

  var audioEnabled = readLayerBoolSafe(layer, "audioEnabled");
  if (typeof audioEnabled === "boolean") {
    summary.audioEnabled = audioEnabled;
  }
  var hasAudio = readLayerBoolSafe(layer, "hasAudio");
  if (typeof hasAudio === "boolean") {
    summary.hasAudio = hasAudio;
  }
  var hasVideo = readLayerBoolSafe(layer, "hasVideo");
  if (typeof hasVideo === "boolean") {
    summary.hasVideo = hasVideo;
  }

  try {
    var rawBlend = layer.blendingMode;
    if (typeof rawBlend === "number") {
      var mappedBlend = reverseBlendMode(rawBlend);
      if (typeof mappedBlend === "string") {
        summary.blendMode = mappedBlend;
      }
    }
  } catch (blendErr) {
    void blendErr;
  }

  try {
    var rawMatte = layer.trackMatteType;
    if (typeof rawMatte === "number") {
      var mappedMatte = reverseTrackMatteType(rawMatte);
      if (typeof mappedMatte === "string") {
        summary.trackMatteType = mappedMatte;
        if (mappedMatte === "none") {
          summary.matteLayerIndex = null;
        } else {
          summary.matteLayerIndex = readMatteLayerIndexSafe(layer);
        }
      }
    }
  } catch (matteErr) {
    void matteErr;
  }

  var motionBlur = readLayerBoolSafe(layer, "motionBlur");
  if (typeof motionBlur === "boolean") {
    summary.motionBlur = motionBlur;
  }
  var threeD = readLayerBoolSafe(layer, "threeDLayer");
  if (typeof threeD === "boolean") {
    summary.threeD = threeD;
  }
  var collapseTransformation = readLayerBoolSafe(layer, "collapseTransformation");
  if (typeof collapseTransformation === "boolean") {
    summary.collapseTransformation = collapseTransformation;
  }
  var solo = readLayerBoolSafe(layer, "solo");
  if (typeof solo === "boolean") {
    summary.solo = solo;
  }
  var shy = readLayerBoolSafe(layer, "shy");
  if (typeof shy === "boolean") {
    summary.shy = shy;
  }
  var locked = readLayerBoolSafe(layer, "locked");
  if (typeof locked === "boolean") {
    summary.locked = locked;
  }

  var src: AeSourceItem | null | undefined = null;
  try {
    src = layer.source;
  } catch (srcErr) {
    void srcErr;
    src = null;
  }
  if (src) {
    try {
      if (
        isCompItem(src as AeItem) &&
        typeof src.id === "number" &&
        isFinite(src.id) &&
        src.id >= 1
      ) {
        summary.sourceCompId = src.id;
      }
    } catch (compIdErr) {
      void compIdErr;
    }
    try {
      if (typeof src.name === "string" && src.name.length > 0) {
        summary.sourceName = src.name;
      }
    } catch (srcNameErr) {
      void srcNameErr;
    }
  }

  return summary;
}

export function propertyValueTypeName(valueType: number): string {
  if (typeof PropertyValueType !== "undefined" && PropertyValueType) {
    if (valueType === PropertyValueType.NO_VALUE) {
      return "NO_VALUE";
    }
    if (valueType === PropertyValueType.ThreeD_SPATIAL) {
      return "ThreeD_SPATIAL";
    }
    if (valueType === PropertyValueType.ThreeD) {
      return "ThreeD";
    }
    if (valueType === PropertyValueType.TwoD_SPATIAL) {
      return "TwoD_SPATIAL";
    }
    if (valueType === PropertyValueType.TwoD) {
      return "TwoD";
    }
    if (valueType === PropertyValueType.OneD) {
      return "OneD";
    }
    if (valueType === PropertyValueType.COLOR) {
      return "COLOR";
    }
    if (valueType === PropertyValueType.CUSTOM_VALUE) {
      return "CUSTOM_VALUE";
    }
    if (valueType === PropertyValueType.MARKER) {
      return "MARKER";
    }
    if (valueType === PropertyValueType.LAYER_INDEX) {
      return "LAYER_INDEX";
    }
    if (valueType === PropertyValueType.MASK_INDEX) {
      return "MASK_INDEX";
    }
    if (valueType === PropertyValueType.SHAPE) {
      return "SHAPE";
    }
    if (valueType === PropertyValueType.TEXT_DOCUMENT) {
      return "TEXT_DOCUMENT";
    }
  }
  return "UNKNOWN";
}

export function sanitizePropertyValue(value: unknown, typeName: string): unknown {
  if (typeName === "TEXT_DOCUMENT" && value && typeof value === "object") {
    var doc = value as AeTextDocument;
    return typeof doc.text === "string" ? doc.text : undefined;
  }
  if (value === null) {
    return null;
  }
  var valueType = typeof value;
  if (valueType === "boolean" || valueType === "string") {
    return value;
  }
  if (valueType === "number") {
    return isFinite(value as number) ? value : undefined;
  }
  if (isArray(value)) {
    var arr: number[] = [];
    for (var i = 0; i < value.length; i += 1) {
      var entry = value[i];
      if (typeof entry === "number" && isFinite(entry)) {
        arr.push(entry);
      } else {
        return undefined;
      }
    }
    return arr;
  }
  return undefined;
}

function readScriptingWriteFilesPref(): boolean {
  if (!app.preferences) {
    return false;
  }
  try {
    if (
      app.preferences.getPrefAsLong("Main Pref Section", "Pref_SCRIPTING_FILE_NETWORK_SECURITY") ===
      1
    ) {
      return true;
    }
  } catch (err) {
    void err;
  }
  try {
    return (
      app.preferences.getPrefAsLong(
        "Main Pref Section v2",
        "Pref_SCRIPTING_FILE_NETWORK_SECURITY",
      ) === 1
    );
  } catch (err) {
    void err;
    return false;
  }
}

export function handleHealthCheck(): Record<string, unknown> {
  var hasProject = Boolean(app && app.project);
  var activeCompName: string | null = null;
  if (hasProject && app.project && isCompItem(app.project.activeItem)) {
    activeCompName = app.project.activeItem.name;
  }
  return {
    ok: true,
    appVersion: String(app && app.version ? app.version : "unknown"),
    scriptingWriteFilesEnabled: readScriptingWriteFilesPref(),
    hasActiveProject: hasProject,
    activeCompName: activeCompName,
  };
}

export function handleGetProjectState(): Record<string, unknown> {
  var project = requireProject();
  var comps: Array<Record<string, unknown>> = [];
  for (var i = 1; i <= project.numItems; i += 1) {
    var item = project.item(i);
    if (isCompItem(item)) {
      comps.push(summarizeComp(item));
    }
  }
  var activeComp = isCompItem(project.activeItem) ? summarizeComp(project.activeItem) : null;
  return {
    projectName: project.file ? project.file.name : null,
    projectPath: project.file ? project.file.fsName : null,
    numItems: project.numItems,
    activeComp: activeComp,
    comps: comps,
  };
}

export function handleListEffects(params: Record<string, unknown>): Record<string, unknown> {
  var includeBuiltIn = params.includeBuiltIn !== false;
  var search = typeof params.search === "string" ? params.search.toLowerCase() : "";
  var installed = app && isArray(app.effects) ? app.effects : [];
  var effects: Array<Record<string, unknown>> = [];

  for (var i = 0; i < installed.length; i += 1) {
    var eff = installed[i] as AeEffectInfoItem | undefined;
    if (!eff) {
      continue;
    }
    var matchName = String(eff.matchName || "");
    if (matchName.length === 0) {
      continue;
    }
    var isThirdParty = matchName.indexOf("ADBE ") !== 0;
    if (!includeBuiltIn && !isThirdParty) {
      continue;
    }
    var displayName = String(eff.displayName || matchName);
    var category = String(eff.category || "");
    var version = String(eff.version || "");

    if (search.length > 0) {
      var hay =
        displayName.toLowerCase() + "\n" + matchName.toLowerCase() + "\n" + category.toLowerCase();
      if (hay.indexOf(search) === -1) {
        continue;
      }
    }

    effects.push({
      displayName: displayName,
      matchName: matchName,
      category: category,
      version: version,
      isThirdParty: isThirdParty,
    });
  }

  return {
    effects: effects,
    totalCount: effects.length,
  };
}

export function handleGetCompDetail(params: Record<string, unknown>): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);
  var offset = typeof params.offset === "number" ? params.offset : 0;
  var limit = typeof params.limit === "number" ? params.limit : 50;
  var start = offset + 1;
  var end = Math.min(comp.numLayers, offset + limit);
  var layers: Array<Record<string, unknown>> = [];

  for (var i = start; i <= end; i += 1) {
    layers.push(summarizeLayer(comp.layer(i)));
  }

  return {
    comp: summarizeComp(comp),
    layers: layers,
    totalLayers: comp.numLayers,
    nextOffset: end < comp.numLayers ? end : null,
  };
}

function clampColorChannel(value: number): number {
  if (value < 0) {
    return 0;
  }
  if (value > 1) {
    return 1;
  }
  return value;
}

function sanitizeRgbColor(raw: unknown): number[] | undefined {
  if (!isArray(raw) || raw.length < 3) {
    return undefined;
  }
  var r = raw[0];
  var g = raw[1];
  var b = raw[2];
  if (
    typeof r !== "number" ||
    !isFinite(r) ||
    typeof g !== "number" ||
    !isFinite(g) ||
    typeof b !== "number" ||
    !isFinite(b)
  ) {
    return undefined;
  }
  return [clampColorChannel(r), clampColorChannel(g), clampColorChannel(b)];
}

function sanitizePoint2D(raw: unknown): number[] | undefined {
  if (!isArray(raw) || raw.length < 2) {
    return undefined;
  }
  var x = raw[0];
  var y = raw[1];
  if (typeof x !== "number" || !isFinite(x) || typeof y !== "number" || !isFinite(y)) {
    return undefined;
  }
  return [x, y];
}

function sanitizePoint2DList(raw: unknown): number[][] {
  var out: number[][] = [];
  if (!isArray(raw)) {
    return out;
  }
  for (var i = 0; i < raw.length; i += 1) {
    var pt = sanitizePoint2D(raw[i]);
    if (pt) {
      out.push(pt);
    }
  }
  return out;
}

function serializeShapeValue(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  var shape = raw as AeShapeObject;
  var rawVertices: unknown = null;
  try {
    rawVertices = shape.vertices;
  } catch (vertErr) {
    void vertErr;
    return undefined;
  }
  if (!isArray(rawVertices)) {
    return undefined;
  }
  var vertices = sanitizePoint2DList(rawVertices);
  var inTangents: number[][] = [];
  try {
    inTangents = sanitizePoint2DList(shape.inTangents);
  } catch (inTanErr) {
    void inTanErr;
  }
  var outTangents: number[][] = [];
  try {
    outTangents = sanitizePoint2DList(shape.outTangents);
  } catch (outTanErr) {
    void outTanErr;
  }
  var closed = false;
  try {
    closed = Boolean(shape.closed);
  } catch (closedErr) {
    void closedErr;
  }
  return {
    vertices: vertices,
    inTangents: inTangents,
    outTangents: outTangents,
    closed: closed,
  };
}

function reverseJustification(value: number): string | undefined {
  if (typeof ParagraphJustification === "undefined" || !ParagraphJustification) {
    return undefined;
  }
  if (value === ParagraphJustification.LEFT_JUSTIFY) return "left";
  if (value === ParagraphJustification.CENTER_JUSTIFY) return "center";
  if (value === ParagraphJustification.RIGHT_JUSTIFY) return "right";
  if (value === ParagraphJustification.FULL_JUSTIFY_LASTLINE_LEFT) return "full_left";
  if (value === ParagraphJustification.FULL_JUSTIFY_LASTLINE_CENTER) return "full_center";
  if (value === ParagraphJustification.FULL_JUSTIFY_LASTLINE_RIGHT) return "full_right";
  if (value === ParagraphJustification.FULL_JUSTIFY_LASTLINE_FULL) return "full_all";
  return undefined;
}

function serializeTextDocument(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  var doc = raw as AeTextDocument;
  var textVal = "";
  try {
    if (typeof doc.text !== "string") {
      return undefined;
    }
    textVal = doc.text;
  } catch (textErr) {
    void textErr;
    return undefined;
  }

  var out: Record<string, unknown> = {
    text: textVal,
  };

  try {
    if (typeof doc.font === "string") {
      out.font = doc.font;
    }
  } catch (err1) {
    void err1;
  }
  try {
    if (typeof doc.fontSize === "number" && isFinite(doc.fontSize) && doc.fontSize > 0) {
      out.fontSize = doc.fontSize;
    }
  } catch (err2) {
    void err2;
  }
  try {
    if (typeof doc.applyFill === "boolean") {
      out.applyFill = doc.applyFill;
    }
  } catch (err3) {
    void err3;
  }
  try {
    var fill = sanitizeRgbColor(doc.fillColor);
    if (fill) {
      out.fillColor = fill;
    }
  } catch (err4) {
    void err4;
  }
  try {
    if (typeof doc.applyStroke === "boolean") {
      out.applyStroke = doc.applyStroke;
    }
  } catch (err5) {
    void err5;
  }
  try {
    var stroke = sanitizeRgbColor(doc.strokeColor);
    if (stroke) {
      out.strokeColor = stroke;
    }
  } catch (err6) {
    void err6;
  }
  try {
    if (typeof doc.strokeWidth === "number" && isFinite(doc.strokeWidth) && doc.strokeWidth >= 0) {
      out.strokeWidth = doc.strokeWidth;
    }
  } catch (err7) {
    void err7;
  }
  try {
    if (typeof doc.strokeOverFill === "boolean") {
      out.strokeOverFill = doc.strokeOverFill;
    }
  } catch (err8) {
    void err8;
  }
  try {
    if (typeof doc.tracking === "number" && isFinite(doc.tracking)) {
      out.tracking = doc.tracking;
    }
  } catch (err9) {
    void err9;
  }
  try {
    if (typeof doc.leading === "number" && isFinite(doc.leading) && doc.leading > 0) {
      out.leading = doc.leading;
    }
  } catch (err10) {
    void err10;
  }
  try {
    if (typeof doc.autoLeading === "boolean") {
      out.autoLeading = doc.autoLeading;
    }
  } catch (err11) {
    void err11;
  }
  try {
    if (typeof doc.justification === "number") {
      var just = reverseJustification(doc.justification);
      if (typeof just === "string") {
        out.justification = just;
      }
    }
  } catch (err12) {
    void err12;
  }
  try {
    if (
      typeof doc.horizontalScale === "number" &&
      isFinite(doc.horizontalScale) &&
      doc.horizontalScale > 0
    ) {
      out.horizontalScale = doc.horizontalScale;
    }
  } catch (err13) {
    void err13;
  }
  try {
    if (
      typeof doc.verticalScale === "number" &&
      isFinite(doc.verticalScale) &&
      doc.verticalScale > 0
    ) {
      out.verticalScale = doc.verticalScale;
    }
  } catch (err14) {
    void err14;
  }
  try {
    if (typeof doc.baselineShift === "number" && isFinite(doc.baselineShift)) {
      out.baselineShift = doc.baselineShift;
    }
  } catch (err15) {
    void err15;
  }

  var hasAllCaps = false;
  var allCapsVal = false;
  var hasSmallCaps = false;
  var smallCapsVal = false;
  try {
    if (typeof doc.allCaps === "boolean") {
      hasAllCaps = true;
      allCapsVal = doc.allCaps;
    }
  } catch (err16) {
    void err16;
  }
  try {
    if (typeof doc.smallCaps === "boolean") {
      hasSmallCaps = true;
      smallCapsVal = doc.smallCaps;
    }
  } catch (err17) {
    void err17;
  }
  try {
    if (
      typeof FontCapsOption !== "undefined" &&
      FontCapsOption &&
      typeof doc.fontCapsOption === "number"
    ) {
      var optIsAll = doc.fontCapsOption === FontCapsOption.FONT_ALL_CAPS;
      var optIsSmall =
        doc.fontCapsOption === FontCapsOption.FONT_SMALL_CAPS ||
        doc.fontCapsOption === FontCapsOption.FONT_ALL_SMALL_CAPS;
      if (!hasAllCaps) {
        hasAllCaps = true;
        allCapsVal = optIsAll;
      } else if (optIsAll) {
        allCapsVal = true;
      }
      if (!hasSmallCaps) {
        hasSmallCaps = true;
        smallCapsVal = optIsSmall;
      } else if (optIsSmall) {
        smallCapsVal = true;
      }
    }
  } catch (err18) {
    void err18;
  }
  if (hasAllCaps) {
    out.allCaps = allCapsVal;
  }
  if (hasSmallCaps) {
    out.smallCaps = smallCapsVal;
  }

  try {
    if (typeof doc.fauxBold === "boolean") {
      out.fauxBold = doc.fauxBold;
    }
  } catch (err19) {
    void err19;
  }
  try {
    if (typeof doc.fauxItalic === "boolean") {
      out.fauxItalic = doc.fauxItalic;
    }
  } catch (err20) {
    void err20;
  }

  return out;
}

function reverseInterpType(value: number): string {
  if (typeof KeyframeInterpolationType !== "undefined" && KeyframeInterpolationType) {
    if (value === KeyframeInterpolationType.LINEAR) {
      return "linear";
    }
    if (value === KeyframeInterpolationType.BEZIER) {
      return "bezier";
    }
    if (value === KeyframeInterpolationType.HOLD) {
      return "hold";
    }
  }
  return "unknown";
}

function serializeTemporalEaseList(raw: unknown): Array<Record<string, unknown>> | undefined {
  if (!isArray(raw) || raw.length === 0) {
    return undefined;
  }
  var out: Array<Record<string, unknown>> = [];
  for (var i = 0; i < raw.length; i += 1) {
    var entry = raw[i] as AeKeyframeEaseInstance | undefined;
    if (!entry || typeof entry !== "object") {
      return undefined;
    }
    var spd = entry.speed;
    var inf = entry.influence;
    if (typeof spd !== "number" || !isFinite(spd) || typeof inf !== "number" || !isFinite(inf)) {
      return undefined;
    }
    if (inf < 0.1) {
      inf = 0.1;
    } else if (inf > 100) {
      inf = 100;
    }
    out.push({
      speed: spd,
      influence: inf,
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeSpatialTangent(raw: unknown): number[] | undefined {
  if (!isArray(raw)) {
    return undefined;
  }
  if (raw.length !== 2 && raw.length !== 3) {
    return undefined;
  }
  var out: number[] = [];
  for (var i = 0; i < raw.length; i += 1) {
    var n = raw[i];
    if (typeof n !== "number" || !isFinite(n)) {
      return undefined;
    }
    out.push(n);
  }
  return out;
}

function readPropertyIsModifiedSafe(prop: AePropertyBase): boolean | undefined {
  try {
    if (typeof prop.isModified === "boolean") {
      return prop.isModified;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

interface WalkPropertyOptions {
  maxDepth: number;
  includeTransform: boolean;
  includeEffects: boolean;
  includeVectorMaterials: boolean;
  includeKeyframes: boolean;
  includeShapePaths: boolean;
  nonDefaultOnly: boolean;
  maxKeyframesPerProperty: number;
}

function extractPropertyKeyframes(
  leaf: AeProperty,
  typeName: string,
  numKeys: number,
  opts: WalkPropertyOptions,
): Array<Record<string, unknown>> {
  var keys: Array<Record<string, unknown>> = [];
  if (typeof leaf.keyTime !== "function") {
    return keys;
  }
  var limit = Math.min(numKeys, opts.maxKeyframesPerProperty);
  var isSpatial = typeName === "TwoD_SPATIAL" || typeName === "ThreeD_SPATIAL";

  for (var k = 1; k <= limit; k += 1) {
    var timeVal = 0;
    try {
      var rawTime = leaf.keyTime(k);
      if (typeof rawTime !== "number" || !isFinite(rawTime)) {
        continue;
      }
      timeVal = rawTime;
    } catch (timeErr) {
      void timeErr;
      continue;
    }

    var kf: Record<string, unknown> = {
      index: k,
      time: timeVal,
    };

    if (typeof leaf.keyValue === "function") {
      try {
        var rawVal = leaf.keyValue(k);
        if (typeName === "SHAPE") {
          if (opts.includeShapePaths) {
            var shapeKf = serializeShapeValue(rawVal);
            if (shapeKf !== undefined) {
              kf.value = shapeKf;
            }
          }
        } else if (typeName !== "NO_VALUE" && typeName !== "CUSTOM_VALUE") {
          var safeKfVal = sanitizePropertyValue(rawVal, typeName);
          if (safeKfVal !== undefined) {
            kf.value = safeKfVal;
          }
        }
      } catch (valErr) {
        void valErr;
      }
    }

    if (typeof leaf.keyInInterpolationType === "function") {
      try {
        var rawInInterp = leaf.keyInInterpolationType(k);
        if (typeof rawInInterp === "number") {
          kf.inInterpolation = reverseInterpType(rawInInterp);
        }
      } catch (inInterpErr) {
        void inInterpErr;
      }
    }

    if (typeof leaf.keyOutInterpolationType === "function") {
      try {
        var rawOutInterp = leaf.keyOutInterpolationType(k);
        if (typeof rawOutInterp === "number") {
          kf.outInterpolation = reverseInterpType(rawOutInterp);
        }
      } catch (outInterpErr) {
        void outInterpErr;
      }
    }

    if (typeof leaf.keyInTemporalEase === "function") {
      try {
        var inEase = serializeTemporalEaseList(leaf.keyInTemporalEase(k));
        if (inEase !== undefined) {
          kf.inEase = inEase;
        }
      } catch (inEaseErr) {
        void inEaseErr;
      }
    }

    if (typeof leaf.keyOutTemporalEase === "function") {
      try {
        var outEase = serializeTemporalEaseList(leaf.keyOutTemporalEase(k));
        if (outEase !== undefined) {
          kf.outEase = outEase;
        }
      } catch (outEaseErr) {
        void outEaseErr;
      }
    }

    if (isSpatial) {
      if (typeof leaf.keyInSpatialTangent === "function") {
        try {
          var inTan = sanitizeSpatialTangent(leaf.keyInSpatialTangent(k));
          if (inTan !== undefined) {
            kf.inSpatialTangent = inTan;
          }
        } catch (inTanErr) {
          void inTanErr;
        }
      }
      if (typeof leaf.keyOutSpatialTangent === "function") {
        try {
          var outTan = sanitizeSpatialTangent(leaf.keyOutSpatialTangent(k));
          if (outTan !== undefined) {
            kf.outSpatialTangent = outTan;
          }
        } catch (outTanErr) {
          void outTanErr;
        }
      }
    }

    keys.push(kf);
  }

  return keys;
}

function walkPropertyGroup(
  group: AePropertyGroup | AeLayer,
  depth: number,
  opts: WalkPropertyOptions,
): Array<Record<string, unknown>> {
  var nodes: Array<Record<string, unknown>> = [];
  var count = typeof group.numProperties === "number" ? group.numProperties : 0;

  for (var i = 1; i <= count; i += 1) {
    var prop = group.property(i);
    if (!prop) {
      continue;
    }
    var matchName = String(prop.matchName || "");
    var name = String(prop.name || matchName);
    if (name.length === 0 || matchName.length === 0) {
      continue;
    }
    if (depth === 1) {
      if (!opts.includeTransform && matchName === "ADBE Transform Group") {
        continue;
      }
      if (!opts.includeEffects && matchName === "ADBE Effect Parade") {
        continue;
      }
    }
    if (
      !opts.includeVectorMaterials &&
      prop.propertyType !== PropertyType.PROPERTY &&
      matchName === "ADBE Vector Materials Group"
    ) {
      continue;
    }

    if (prop.propertyType === PropertyType.PROPERTY) {
      var leaf = prop as AeProperty;
      var typeName = propertyValueTypeName(leaf.propertyValueType);
      var numKeys = 0;
      if (typeof leaf.numKeys === "number" && isFinite(leaf.numKeys) && leaf.numKeys > 0) {
        numKeys = Math.floor(leaf.numKeys);
      }
      var exprEnabled = Boolean(leaf.expressionEnabled);
      var leafIsModified = readPropertyIsModifiedSafe(leaf);

      if (opts.nonDefaultOnly) {
        var keepShape = opts.includeShapePaths && typeName === "SHAPE";
        var keepLeaf = false;
        if (leafIsModified === true) {
          keepLeaf = true;
        } else if (numKeys > 0) {
          keepLeaf = true;
        } else if (exprEnabled) {
          keepLeaf = true;
        } else if (typeName === "TEXT_DOCUMENT") {
          keepLeaf = true;
        } else if (keepShape) {
          keepLeaf = true;
        }
        if (!keepLeaf) {
          continue;
        }
      }

      var node: Record<string, unknown> = {
        name: name,
        matchName: matchName,
        propertyValueType: typeName,
        numKeys: numKeys,
        expressionEnabled: exprEnabled,
      };

      if (typeof leafIsModified === "boolean") {
        node.isModified = leafIsModified;
      }

      if (typeName === "SHAPE") {
        if (opts.includeShapePaths) {
          try {
            var shapeVal = serializeShapeValue(leaf.value);
            if (shapeVal !== undefined) {
              node.value = shapeVal;
            }
          } catch (shapeErr) {
            void shapeErr;
          }
        }
      } else if (typeName === "TEXT_DOCUMENT") {
        try {
          var rawDoc = leaf.value;
          var safeText = sanitizePropertyValue(rawDoc, typeName);
          if (safeText !== undefined) {
            node.value = safeText;
          }
          if (opts.includeShapePaths) {
            var textDocSummary = serializeTextDocument(rawDoc);
            if (textDocSummary !== undefined) {
              node.textDocument = textDocSummary;
            }
          }
        } catch (textDocErr) {
          void textDocErr;
        }
      } else if (typeName !== "NO_VALUE" && typeName !== "CUSTOM_VALUE") {
        try {
          var safeVal = sanitizePropertyValue(leaf.value, typeName);
          if (safeVal !== undefined) {
            node.value = safeVal;
          }
        } catch (err) {
          void err;
        }
      }

      if (opts.includeKeyframes && numKeys > 0) {
        node.keyframes = extractPropertyKeyframes(leaf, typeName, numKeys, opts);
        if (numKeys > opts.maxKeyframesPerProperty) {
          node.keyframesTruncated = true;
        }
      }

      try {
        if (leaf.canSetExpression && typeof leaf.expression === "string") {
          node.expression = leaf.expression;
        }
      } catch (err) {
        void err;
      }

      try {
        if (leaf.hasMin && typeof leaf.minValue === "number" && isFinite(leaf.minValue)) {
          node.minValue = leaf.minValue;
        }
        if (leaf.hasMax && typeof leaf.maxValue === "number" && isFinite(leaf.maxValue)) {
          node.maxValue = leaf.maxValue;
        }
      } catch (err) {
        void err;
      }

      nodes.push(node);
    } else {
      var childGroup = prop as AePropertyGroup;
      var groupNode: Record<string, unknown> = {
        name: name,
        matchName: matchName,
        propertyValueType: "GROUP",
        numKeys: 0,
        expressionEnabled: false,
      };
      if (depth < opts.maxDepth) {
        var children = walkPropertyGroup(childGroup, depth + 1, opts);
        if (opts.nonDefaultOnly && children.length === 0) {
          continue;
        }
        groupNode.children = children;
      } else if (opts.nonDefaultOnly) {
        var groupModified = readPropertyIsModifiedSafe(childGroup);
        if (groupModified !== true) {
          continue;
        }
      }
      nodes.push(groupNode);
    }
  }

  return nodes;
}

export function handleGetLayerProperties(params: Record<string, unknown>): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);
  var maxDepth = 4;
  if (typeof params.maxDepth === "number" && isFinite(params.maxDepth)) {
    maxDepth = Math.floor(params.maxDepth);
    if (maxDepth < 1) {
      maxDepth = 1;
    } else if (maxDepth > 12) {
      maxDepth = 12;
    }
  }
  var includeTransform = params.includeTransform !== false;
  var includeEffects = params.includeEffects !== false;
  var includeVectorMaterials = params.includeVectorMaterials === true;
  var includeKeyframes = params.includeKeyframes === true;
  var includeShapePaths = params.includeShapePaths === true;
  var nonDefaultOnly = params.nonDefaultOnly === true;
  var maxKeyframesPerProperty = 50;
  if (
    typeof params.maxKeyframesPerProperty === "number" &&
    isFinite(params.maxKeyframesPerProperty)
  ) {
    maxKeyframesPerProperty = Math.floor(params.maxKeyframesPerProperty);
    if (maxKeyframesPerProperty < 1) {
      maxKeyframesPerProperty = 1;
    } else if (maxKeyframesPerProperty > 200) {
      maxKeyframesPerProperty = 200;
    }
  }

  var walkOpts: WalkPropertyOptions = {
    maxDepth: maxDepth,
    includeTransform: includeTransform,
    includeEffects: includeEffects,
    includeVectorMaterials: includeVectorMaterials,
    includeKeyframes: includeKeyframes,
    includeShapePaths: includeShapePaths,
    nonDefaultOnly: nonDefaultOnly,
    maxKeyframesPerProperty: maxKeyframesPerProperty,
  };

  return {
    compName: comp.name,
    layerIndex: layer.index,
    layerName: layer.name,
    properties: walkPropertyGroup(layer, 1, walkOpts),
  };
}

function pad2(value: number): string {
  var n = Math.floor(Math.max(0, value));
  return n < 10 ? "0" + String(n) : String(n);
}

function formatTimecode(seconds: number, frameRate: number): string {
  var rawFps =
    typeof frameRate === "number" && isFinite(frameRate) && frameRate > 0 ? frameRate : 30;
  var nominalFps = Math.max(1, Math.round(rawFps));
  var safeSec = typeof seconds === "number" && isFinite(seconds) && seconds > 0 ? seconds : 0;
  var totalFrames = Math.max(0, Math.round(safeSec * rawFps));

  var frames = totalFrames % nominalFps;
  var totalSecs = Math.floor(totalFrames / nominalFps);
  var secs = totalSecs % 60;
  var totalMins = Math.floor(totalSecs / 60);
  var mins = totalMins % 60;
  var hours = Math.floor(totalMins / 60);

  return pad2(hours) + ":" + pad2(mins) + ":" + pad2(secs) + ":" + pad2(frames);
}

export function handleGetLiveContext(params: Record<string, unknown>): Record<string, unknown> {
  var safeParams: Record<string, unknown> = params && typeof params === "object" ? params : {};
  var hasCompId = typeof safeParams.compId === "number";
  var hasCompName = typeof safeParams.compName === "string" && safeParams.compName.length > 0;
  var hasSelector = hasCompId || hasCompName;

  if (!hasSelector && (typeof app === "undefined" || !app || !app.project)) {
    return {
      hasActiveComp: false,
      comp: null,
      projectPath: null,
      playheadSec: null,
      timecode: null,
      workAreaStartSec: null,
      workAreaDurationSec: null,
      selectedLayers: [],
    };
  }

  var project = requireProject();
  var projectPath: string | null = null;
  try {
    if (project.file && project.file.fsName) {
      projectPath = String(project.file.fsName);
    }
  } catch (fileErr) {
    void fileErr;
  }

  var projectDirty: boolean | undefined = undefined;
  try {
    if (typeof project.dirty === "boolean") {
      projectDirty = project.dirty === true;
    }
  } catch (dirtyErr) {
    void dirtyErr;
  }

  var comp: AeCompItem | null = null;
  if (hasSelector) {
    comp = resolveComp(safeParams as CompSelector);
  } else {
    var activeItem = readActiveItemSafe(project);
    if (isCompItem(activeItem)) {
      comp = activeItem;
    }
  }

  if (!comp) {
    var idleResult: Record<string, unknown> = {
      hasActiveComp: false,
      comp: null,
      projectPath: projectPath,
      playheadSec: null,
      timecode: null,
      workAreaStartSec: null,
      workAreaDurationSec: null,
      selectedLayers: [],
    };
    if (typeof projectDirty === "boolean") {
      idleResult.projectDirty = projectDirty;
    }
    return idleResult;
  }

  var playheadSec = 0;
  try {
    if (typeof comp.time === "number" && isFinite(comp.time) && comp.time >= 0) {
      playheadSec = comp.time;
    }
  } catch (timeErr) {
    void timeErr;
  }

  var workAreaStartSec: number | null = null;
  try {
    if (typeof comp.workAreaStart === "number" && isFinite(comp.workAreaStart)) {
      workAreaStartSec = Math.max(0, comp.workAreaStart);
    }
  } catch (waStartErr) {
    void waStartErr;
  }

  var workAreaDurationSec: number | null = null;
  try {
    if (typeof comp.workAreaDuration === "number" && isFinite(comp.workAreaDuration)) {
      workAreaDurationSec = Math.max(0, comp.workAreaDuration);
    }
  } catch (waDurErr) {
    void waDurErr;
  }

  var compFrameRate = readCompNumberSafe(comp, "frameRate", 30);

  var selectedLayers: Array<Record<string, unknown>> = [];
  try {
    var rawSelected = comp.selectedLayers;
    if (rawSelected && typeof rawSelected.length === "number") {
      for (var i = 0; i < rawSelected.length; i += 1) {
        try {
          var sel = rawSelected[i];
          if (!sel || typeof sel !== "object") {
            continue;
          }
          if (typeof sel.index !== "number" || !isFinite(sel.index) || sel.index < 1) {
            continue;
          }
          selectedLayers.push({
            index: sel.index,
            name: String(sel.name || ""),
            layerType: detectLayerType(sel),
          });
        } catch (selItemErr) {
          void selItemErr;
        }
      }
    }
  } catch (selErr) {
    void selErr;
  }

  var activeResult: Record<string, unknown> = {
    hasActiveComp: true,
    comp: summarizeComp(comp),
    projectPath: projectPath,
    playheadSec: playheadSec,
    timecode: formatTimecode(playheadSec, compFrameRate),
    workAreaStartSec: workAreaStartSec,
    workAreaDurationSec: workAreaDurationSec,
    selectedLayers: selectedLayers,
  };
  if (typeof projectDirty === "boolean") {
    activeResult.projectDirty = projectDirty;
  }
  return activeResult;
}

export function handleGetEditContext(params: Record<string, unknown>): Record<string, unknown> {
  var liveParams: Record<string, unknown> = {};
  if (typeof params.compId === "number") {
    liveParams.compId = params.compId;
  }
  if (typeof params.compName === "string" && params.compName.length > 0) {
    liveParams.compName = params.compName;
  }

  var liveContext = handleGetLiveContext(liveParams);
  if (!liveContext.hasActiveComp) {
    return {
      liveContext: liveContext,
      layers: [],
      selectedLayerDetails: [],
      truncatedLayers: false,
      truncatedSelectedDetails: false,
    };
  }

  var comp = resolveComp(params as CompSelector);

  var maxLayers = 50;
  if (typeof params.maxLayers === "number" && isFinite(params.maxLayers)) {
    maxLayers = Math.floor(params.maxLayers);
    if (maxLayers < 1) {
      maxLayers = 1;
    } else if (maxLayers > 200) {
      maxLayers = 200;
    }
  }

  var totalLayers = typeof comp.numLayers === "number" ? comp.numLayers : 0;
  var layerLimit = totalLayers < maxLayers ? totalLayers : maxLayers;
  var layers: Array<Record<string, unknown>> = [];
  for (var i = 1; i <= layerLimit; i += 1) {
    layers.push(summarizeLayer(comp.layer(i)));
  }
  var truncatedLayers = totalLayers > maxLayers;

  var includeLayerProperties = params.includeLayerProperties !== false;
  var maxSelectedInspect = 5;
  if (typeof params.maxSelectedInspect === "number" && isFinite(params.maxSelectedInspect)) {
    maxSelectedInspect = Math.floor(params.maxSelectedInspect);
    if (maxSelectedInspect < 0) {
      maxSelectedInspect = 0;
    } else if (maxSelectedInspect > 20) {
      maxSelectedInspect = 20;
    }
  }

  var selectedLayerDetails: Array<Record<string, unknown>> = [];
  var truncatedSelectedDetails = false;
  var selectedList = isArray(liveContext.selectedLayers) ? liveContext.selectedLayers : [];

  if (includeLayerProperties && maxSelectedInspect > 0) {
    if (selectedList.length > maxSelectedInspect) {
      truncatedSelectedDetails = true;
    }
    var inspectCount =
      selectedList.length < maxSelectedInspect ? selectedList.length : maxSelectedInspect;
    for (var s = 0; s < inspectCount; s += 1) {
      var sel = selectedList[s] as Record<string, unknown> | undefined;
      if (!sel || typeof sel.index !== "number") {
        continue;
      }
      var inspectParams: Record<string, unknown> = {
        layerIndex: sel.index,
        maxDepth: 4,
        includeTransform: true,
        includeEffects: true,
      };
      if (typeof params.compId === "number") {
        inspectParams.compId = params.compId;
      } else if (typeof params.compName === "string" && params.compName.length > 0) {
        inspectParams.compName = params.compName;
      }
      selectedLayerDetails.push(handleGetLayerProperties(inspectParams));
    }
  }

  return {
    liveContext: liveContext,
    layers: layers,
    selectedLayerDetails: selectedLayerDetails,
    truncatedLayers: truncatedLayers,
    truncatedSelectedDetails: truncatedSelectedDetails,
  };
}
