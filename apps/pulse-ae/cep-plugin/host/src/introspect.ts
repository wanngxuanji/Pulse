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
  key: "audioEnabled" | "hasAudio" | "hasVideo",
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

function sanitizePropertyValue(value: unknown, typeName: string): unknown {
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

function walkPropertyGroup(
  group: AePropertyGroup | AeLayer,
  depth: number,
  maxDepth: number,
  includeTransform: boolean,
  includeEffects: boolean,
  includeVectorMaterials: boolean,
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
      if (!includeTransform && matchName === "ADBE Transform Group") {
        continue;
      }
      if (!includeEffects && matchName === "ADBE Effect Parade") {
        continue;
      }
    }
    if (
      !includeVectorMaterials &&
      prop.propertyType !== PropertyType.PROPERTY &&
      matchName === "ADBE Vector Materials Group"
    ) {
      continue;
    }

    if (prop.propertyType === PropertyType.PROPERTY) {
      var leaf = prop as AeProperty;
      var typeName = propertyValueTypeName(leaf.propertyValueType);
      var node: Record<string, unknown> = {
        name: name,
        matchName: matchName,
        propertyValueType: typeName,
        numKeys: typeof leaf.numKeys === "number" ? leaf.numKeys : 0,
        expressionEnabled: Boolean(leaf.expressionEnabled),
      };

      if (typeName !== "NO_VALUE" && typeName !== "CUSTOM_VALUE" && typeName !== "SHAPE") {
        try {
          var safeVal = sanitizePropertyValue(leaf.value, typeName);
          if (safeVal !== undefined) {
            node.value = safeVal;
          }
        } catch (err) {
          void err;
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
      if (depth < maxDepth) {
        groupNode.children = walkPropertyGroup(
          childGroup,
          depth + 1,
          maxDepth,
          includeTransform,
          includeEffects,
          includeVectorMaterials,
        );
      }
      nodes.push(groupNode);
    }
  }

  return nodes;
}

export function handleGetLayerProperties(params: Record<string, unknown>): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);
  var layer = resolveLayer(comp, params as LayerSelector);
  var maxDepth = typeof params.maxDepth === "number" ? params.maxDepth : 4;
  var includeTransform = params.includeTransform !== false;
  var includeEffects = params.includeEffects !== false;
  var includeVectorMaterials = params.includeVectorMaterials === true;

  return {
    compName: comp.name,
    layerIndex: layer.index,
    layerName: layer.name,
    properties: walkPropertyGroup(
      layer,
      1,
      maxDepth,
      includeTransform,
      includeEffects,
      includeVectorMaterials,
    ),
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
    return {
      hasActiveComp: false,
      comp: null,
      projectPath: projectPath,
      playheadSec: null,
      timecode: null,
      workAreaStartSec: null,
      workAreaDurationSec: null,
      selectedLayers: [],
    };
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

  return {
    hasActiveComp: true,
    comp: summarizeComp(comp),
    projectPath: projectPath,
    playheadSec: playheadSec,
    timecode: formatTimecode(playheadSec, compFrameRate),
    workAreaStartSec: workAreaStartSec,
    workAreaDurationSec: workAreaDurationSec,
    selectedLayers: selectedLayers,
  };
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
