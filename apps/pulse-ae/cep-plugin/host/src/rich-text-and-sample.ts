/* eslint-disable no-var */
import {
  detectLayerType,
  isArray,
  makeHostError,
  propertyValueTypeName,
  resolveComp,
  sanitizePropertyValue,
  type CompSelector,
} from "./introspect";
import { computeLayerCompBounds } from "./layout";

var DEFAULT_SAMPLE_PROPERTY_PATHS: Array<Array<string | number>> = [
  ["ADBE Transform Group", "ADBE Position"],
  ["ADBE Transform Group", "ADBE Scale"],
  ["ADBE Transform Group", "ADBE Opacity"],
];

var MAX_DEFAULT_SAMPLE_LAYERS = 50;

function readFontStringProp(
  font: AeFontObject,
  key: "postScriptName" | "familyName" | "styleName" | "location" | "technology",
): string | undefined {
  try {
    var val = font[key];
    if (typeof val === "string") {
      return val;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

function readFontBoolProp(font: AeFontObject, key: "isSubstitute"): boolean | undefined {
  try {
    var val = font[key];
    if (typeof val === "boolean") {
      return val;
    }
  } catch (err) {
    void err;
  }
  return undefined;
}

export function handleListFonts(params: Record<string, unknown>): Record<string, unknown> {
  var hasApp = typeof app !== "undefined" && Boolean(app);
  var rawAllFonts: unknown = null;
  var hasFontsApi = false;

  if (hasApp && app.fonts) {
    try {
      rawAllFonts = app.fonts.allFonts;
      if (isArray(rawAllFonts)) {
        hasFontsApi = true;
      }
    } catch (err) {
      void err;
      hasFontsApi = false;
    }
  }

  if (!hasFontsApi) {
    return {
      available: false,
      fonts: [],
      totalCount: 0,
      nextOffset: null,
      warnings: [
        "app.fonts.allFonts is unavailable in this After Effects version (requires AE 24.0+).",
      ],
    };
  }

  var includeSubstitutes = params.includeSubstitutes === true;
  var searchFilter = typeof params.search === "string" ? params.search.toLowerCase() : "";
  var familyFilter = typeof params.family === "string" ? params.family.toLowerCase() : "";

  var flatFonts: AeFontObject[] = [];
  var outer = rawAllFonts as unknown[];
  for (var i = 0; i < outer.length; i += 1) {
    var entry = outer[i];
    if (isArray(entry)) {
      for (var j = 0; j < entry.length; j += 1) {
        var inner = entry[j];
        if (inner && typeof inner === "object") {
          flatFonts.push(inner as AeFontObject);
        }
      }
    } else if (entry && typeof entry === "object") {
      flatFonts.push(entry as AeFontObject);
    }
  }

  var seen: Record<string, boolean> = {};
  var filtered: Array<Record<string, unknown>> = [];

  for (var k = 0; k < flatFonts.length; k += 1) {
    var font = flatFonts[k]!;
    var psName = readFontStringProp(font, "postScriptName");
    if (typeof psName !== "string" || psName.length === 0) {
      continue;
    }

    var isSub = readFontBoolProp(font, "isSubstitute");
    if (isSub === true && !includeSubstitutes) {
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(seen, psName)) {
      continue;
    }
    seen[psName] = true;

    var familyRaw = readFontStringProp(font, "familyName");
    var familyName = typeof familyRaw === "string" ? familyRaw : "";
    var styleRaw = readFontStringProp(font, "styleName");
    var styleName = typeof styleRaw === "string" ? styleRaw : "";

    if (familyFilter.length > 0) {
      if (familyName.toLowerCase() !== familyFilter) {
        continue;
      }
    }

    if (searchFilter.length > 0) {
      var hay =
        psName.toLowerCase() + "\n" + familyName.toLowerCase() + "\n" + styleName.toLowerCase();
      if (hay.indexOf(searchFilter) === -1) {
        continue;
      }
    }

    var item: Record<string, unknown> = {
      postScriptName: psName,
      familyName: familyName,
      styleName: styleName,
    };

    var location = readFontStringProp(font, "location");
    if (typeof location === "string") {
      item.location = location;
    }
    var technology = readFontStringProp(font, "technology");
    if (typeof technology === "string") {
      item.technology = technology;
    }
    if (typeof isSub === "boolean") {
      item.isSubstitute = isSub;
    }

    filtered.push(item);
  }

  var totalCount = filtered.length;
  var offset = 0;
  if (typeof params.offset === "number" && isFinite(params.offset) && params.offset >= 0) {
    offset = Math.floor(params.offset);
  }
  var limit = 100;
  if (typeof params.limit === "number" && isFinite(params.limit) && params.limit >= 1) {
    limit = Math.floor(params.limit);
    if (limit > 500) {
      limit = 500;
    }
  }

  var end = offset + limit;
  if (end > totalCount) {
    end = totalCount;
  }

  var page: Array<Record<string, unknown>> = [];
  for (var p = offset; p < end; p += 1) {
    page.push(filtered[p]!);
  }

  var nextOffset: number | null = end < totalCount ? end : null;

  return {
    available: true,
    fonts: page,
    totalCount: totalCount,
    nextOffset: nextOffset,
    warnings: [],
  };
}

function resolvePropertyByPath(
  layer: AeLayer,
  propPath: Array<string | number>,
): AeProperty | null {
  var current: AePropertyBase | null = null;
  for (var i = 0; i < propPath.length; i += 1) {
    var seg = propPath[i];
    if (typeof seg !== "string" && typeof seg !== "number") {
      return null;
    }
    try {
      if (i === 0) {
        current = layer.property(seg);
      } else if (current) {
        current = current.property(seg);
      }
    } catch (err) {
      void err;
      return null;
    }
    if (!current) {
      return null;
    }
  }
  if (!current || current.propertyType !== PropertyType.PROPERTY) {
    return null;
  }
  return current as AeProperty;
}

export function handleSampleComp(params: Record<string, unknown>): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);

  if (!isArray(params.times) || params.times.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "times must be a non-empty array of finite numbers");
  }
  if (params.times.length > 30) {
    throw makeHostError("ERR_INVALID_PARAMS", "times cannot exceed 30 timestamps");
  }

  var times: number[] = [];
  for (var ti = 0; ti < params.times.length; ti += 1) {
    var rawT = params.times[ti];
    if (typeof rawT !== "number" || !isFinite(rawT)) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "times[" + String(ti) + "] must be a finite number",
      );
    }
    times.push(rawT);
  }

  var warnings: string[] = [];
  var targetLayers: AeLayer[] = [];

  if (isArray(params.layerIndices) && params.layerIndices.length > 0) {
    var seenIdx: Record<string, boolean> = {};
    for (var li = 0; li < params.layerIndices.length; li += 1) {
      var rawIdx = params.layerIndices[li];
      var validIdx =
        typeof rawIdx === "number" &&
        isFinite(rawIdx) &&
        Math.floor(rawIdx) === rawIdx &&
        rawIdx >= 1 &&
        rawIdx <= comp.numLayers;
      if (!validIdx) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "Layer index out of range (1.." + String(comp.numLayers) + "): " + String(rawIdx),
        );
      }
      var idxKey = String(rawIdx);
      if (!Object.prototype.hasOwnProperty.call(seenIdx, idxKey)) {
        seenIdx[idxKey] = true;
        targetLayers.push(comp.layer(rawIdx as number));
      }
    }
  } else {
    var totalEnabled = 0;
    for (var ci = 1; ci <= comp.numLayers; ci += 1) {
      var candidate = comp.layer(ci);
      if (!candidate || !candidate.enabled) {
        continue;
      }
      totalEnabled += 1;
      if (targetLayers.length < MAX_DEFAULT_SAMPLE_LAYERS) {
        targetLayers.push(candidate);
      }
    }
    if (totalEnabled > MAX_DEFAULT_SAMPLE_LAYERS) {
      warnings.push(
        "Composition has " +
          String(totalEnabled) +
          " enabled layers; sampled the first " +
          String(MAX_DEFAULT_SAMPLE_LAYERS) +
          ". Provide explicit layerIndices to target specific layers.",
      );
    }
  }

  var propertyPaths: Array<Array<string | number>> = [];
  if (isArray(params.propertyPaths)) {
    for (var pi = 0; pi < params.propertyPaths.length; pi += 1) {
      var rawPath = params.propertyPaths[pi];
      if (!isArray(rawPath) || rawPath.length === 0) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "propertyPaths[" + String(pi) + "] must be a non-empty array",
        );
      }
      var cleanPath: Array<string | number> = [];
      for (var si = 0; si < rawPath.length; si += 1) {
        var seg = rawPath[si];
        if (typeof seg === "string" || typeof seg === "number") {
          cleanPath.push(seg);
        } else {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "propertyPaths[" + String(pi) + "][" + String(si) + "] must be a string or number",
          );
        }
      }
      propertyPaths.push(cleanPath);
    }
  } else {
    propertyPaths = DEFAULT_SAMPLE_PROPERTY_PATHS;
  }

  var preExpression = params.preExpression === true;
  var includeBounds = params.includeBounds === true;
  var samples: Array<Record<string, unknown>> = [];

  for (var tIdx = 0; tIdx < times.length; tIdx += 1) {
    var t = times[tIdx]!;
    var sampledLayers: Array<Record<string, unknown>> = [];

    for (var lIdx = 0; lIdx < targetLayers.length; lIdx += 1) {
      var layer = targetLayers[lIdx]!;
      var isActive = Boolean(layer.enabled) && t >= layer.inPoint && t < layer.outPoint;
      var sampledProps: Array<Record<string, unknown>> = [];

      for (var pIdx = 0; pIdx < propertyPaths.length; pIdx += 1) {
        var propPath = propertyPaths[pIdx]!;
        var prop = resolvePropertyByPath(layer, propPath);
        if (!prop) {
          sampledProps.push({
            path: propPath,
            missing: true,
          });
          continue;
        }

        var rawVal: unknown = undefined;
        try {
          if (typeof prop.valueAtTime === "function") {
            rawVal = prop.valueAtTime(t, preExpression);
          } else {
            rawVal = prop.value;
          }
        } catch (evalErr) {
          void evalErr;
          rawVal = undefined;
        }

        var typeName = propertyValueTypeName(prop.propertyValueType);
        var sanitized = sanitizePropertyValue(rawVal, typeName);
        var propRecord: Record<string, unknown> = {
          path: propPath,
        };
        if (typeof sanitized !== "undefined") {
          propRecord.value = sanitized;
        }
        sampledProps.push(propRecord);
      }

      var layerRecord: Record<string, unknown> = {
        layerIndex: layer.index,
        layerName: String(layer.name || ""),
        layerType: detectLayerType(layer),
        active: isActive,
        properties: sampledProps,
      };

      if (includeBounds) {
        var computed = computeLayerCompBounds(layer, t, true, warnings);
        layerRecord.compBounds = computed.compBounds;
      }

      sampledLayers.push(layerRecord);
    }

    samples.push({
      time: t,
      layers: sampledLayers,
    });
  }

  return {
    compName: comp.name,
    compWidth: comp.width,
    compHeight: comp.height,
    duration: comp.duration,
    frameRate: comp.frameRate,
    times: times,
    samples: samples,
    warnings: warnings,
  };
}
