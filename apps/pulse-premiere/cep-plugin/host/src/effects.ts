/* eslint-disable no-var */
import {
  classifyClipEffectParamValueScale,
  findProjectItemByMediaPath,
  foldHostString,
  getTrack,
  isArray,
  isIntrinsicComponentName,
  readSequenceMarkers,
  requireProject,
  resolveClipTarget,
  resolveSequence,
  summarizeMarker,
  summarizeTrackClip,
  trimHostString,
} from "./introspect";
import { parseJson, stringifyJson } from "./json-es3";
import {
  alignDurationToFrameGrid,
  attachCommitReceipt,
  createTimeFromSeconds,
  ensureQe,
  findQeSequence,
  findQeTrackItemByTicks,
  makeHostError,
  parseTimebaseTicks,
  readTimeSeconds,
  readTimeTicks,
  readUndoStackIndex,
  secondsToTicksString,
  secondsToTimecode,
  ticksToSeconds,
  tryEnableQe,
} from "./ticks";

function foldString(value: string): string {
  return foldHostString(value);
}

function lookupQeEffect(
  qeProj: PremiereQeProject,
  mediaType: string,
  name: string,
): PremiereQeEffect | null {
  // Probe directly first — getVideoEffectList() can be incomplete or localized
  var direct: PremiereQeEffect | null | undefined = null;
  if (mediaType === "audio") {
    if (typeof qeProj.getAudioEffectByName === "function") {
      direct = qeProj.getAudioEffectByName(name);
    }
  } else {
    if (typeof qeProj.getVideoEffectByName === "function") {
      direct = qeProj.getVideoEffectByName(name);
    }
  }
  if (direct) {
    return direct;
  }

  var list: string[] = [];
  if (mediaType === "audio" && typeof qeProj.getAudioEffectList === "function") {
    list = qeProj.getAudioEffectList() || [];
  } else if (mediaType !== "audio" && typeof qeProj.getVideoEffectList === "function") {
    list = qeProj.getVideoEffectList() || [];
  }

  var foldedTarget = foldString(name);
  for (var i = 0; i < list.length; i += 1) {
    var cand = list[i];
    if (cand && foldString(cand) === foldedTarget) {
      if (mediaType === "audio" && typeof qeProj.getAudioEffectByName === "function") {
        return qeProj.getAudioEffectByName(cand) || null;
      }
      if (mediaType !== "audio" && typeof qeProj.getVideoEffectByName === "function") {
        return qeProj.getVideoEffectByName(cand) || null;
      }
    }
  }
  return null;
}

function lookupQeTransition(
  qeProj: PremiereQeProject,
  mediaType: string,
  name: string,
): PremiereQeTransition | null {
  var direct: PremiereQeTransition | null | undefined = null;
  if (mediaType === "audio") {
    if (typeof qeProj.getAudioTransitionByName === "function") {
      direct = qeProj.getAudioTransitionByName(name);
    }
  } else {
    if (typeof qeProj.getVideoTransitionByName === "function") {
      direct = qeProj.getVideoTransitionByName(name);
    }
  }
  if (direct) {
    return direct;
  }

  var list: string[] = [];
  if (mediaType === "audio" && typeof qeProj.getAudioTransitionList === "function") {
    list = qeProj.getAudioTransitionList() || [];
  } else if (mediaType !== "audio" && typeof qeProj.getVideoTransitionList === "function") {
    list = qeProj.getVideoTransitionList() || [];
  }

  var foldedTarget = foldString(name);
  for (var i = 0; i < list.length; i += 1) {
    var cand = list[i];
    if (cand && foldString(cand) === foldedTarget) {
      if (mediaType === "audio" && typeof qeProj.getAudioTransitionByName === "function") {
        return qeProj.getAudioTransitionByName(cand) || null;
      }
      if (mediaType !== "audio" && typeof qeProj.getVideoTransitionByName === "function") {
        return qeProj.getVideoTransitionByName(cand) || null;
      }
    }
  }
  return null;
}

function isLumetriComponent(comp: PremiereComponent): boolean {
  var disp = "";
  try {
    disp = foldString(String(comp.displayName || ""));
  } catch (dErr) {
    void dErr;
  }
  var match = "";
  try {
    match = foldString(String(comp.matchName || ""));
  } catch (mErr) {
    void mErr;
  }
  return (
    disp === "lumetri color" ||
    disp === "lumetri" ||
    match === "ae.adbe lumetri" ||
    match === "lumetri color"
  );
}

function detectLumetriSectionHeader(displayName: string): string | null {
  var folded = foldString(displayName);
  if (folded === "basic correction") {
    return "basic";
  }
  if (folded === "creative") {
    return "creative";
  }
  if (folded === "curves") {
    return "curves";
  }
  if (folded === "color wheels & match" || folded === "color wheels") {
    return "color_wheels";
  }
  if (folded === "hsl secondary") {
    return "hsl_secondary";
  }
  if (folded === "vignette") {
    return "vignette";
  }
  return null;
}

function getLumetriParamBounds(
  section: string | null,
  foldedName: string,
): { min: number; max: number } | null {
  if (section === "basic" || section === null) {
    if (foldedName === "exposure") {
      return { min: -5, max: 5 };
    }
    if (
      foldedName === "temperature" ||
      foldedName === "tint" ||
      foldedName === "contrast" ||
      foldedName === "highlights" ||
      foldedName === "shadows" ||
      foldedName === "whites" ||
      foldedName === "blacks"
    ) {
      return { min: -100, max: 100 };
    }
    if (foldedName === "saturation" || foldedName === "intensity") {
      return { min: 0, max: 200 };
    }
  }
  if (section === "creative") {
    if (foldedName === "intensity" || foldedName === "saturation") {
      return { min: 0, max: 200 };
    }
    if (foldedName === "faded film") {
      return { min: 0, max: 100 };
    }
    if (foldedName === "sharpen" || foldedName === "vibrance" || foldedName === "tint balance") {
      return { min: -100, max: 100 };
    }
  }
  if (section === "color_wheels") {
    if (
      foldedName === "shadows" ||
      foldedName === "midtones" ||
      foldedName === "highlights" ||
      foldedName === "temperature" ||
      foldedName === "tint" ||
      foldedName === "contrast"
    ) {
      return { min: -100, max: 100 };
    }
    if (foldedName === "saturation") {
      return { min: 0, max: 200 };
    }
  }
  if (section === "hsl_secondary") {
    if (foldedName === "denoise" || foldedName === "blur") {
      return { min: 0, max: 100 };
    }
    if (
      foldedName === "temperature" ||
      foldedName === "tint" ||
      foldedName === "contrast" ||
      foldedName === "sharpen"
    ) {
      return { min: -100, max: 100 };
    }
    if (foldedName === "saturation") {
      return { min: 0, max: 200 };
    }
  }
  if (section === "vignette") {
    if (foldedName === "amount") {
      return { min: -5, max: 5 };
    }
    if (foldedName === "midpoint" || foldedName === "feather") {
      return { min: 0, max: 100 };
    }
    if (foldedName === "roundness") {
      return { min: -100, max: 100 };
    }
  }
  return null;
}

interface IndexedLumetriProp {
  section: string | null;
  prop: PremiereComponentParam;
  foldedName: string;
}

function appendLumetriLutWarning(lumetriLutPath: string, warnings: string[]): void {
  var lowerPath = trimHostString(lumetriLutPath).toLowerCase();
  var lutLabel =
    lowerPath.length >= 5 && lowerPath.slice(lowerPath.length - 5) === ".cube"
      ? ".cube LUT"
      : "custom LUT";
  warnings.push(
    "CEP ExtendScript cannot write " +
      lutLabel +
      " file paths directly to Lumetri Color ('" +
      lumetriLutPath +
      "'); silent no-op skipped. Select the .cube file in Lumetri Color (Basic Correction > Input LUT or Creative > Look) or install it in Adobe's LUTs folder and apply a preset.",
  );
}

function applyLumetriProperties(
  comp: PremiereComponent,
  extraParams: Record<string, unknown>,
  lumetriSection: string | null,
  useDelta: boolean,
  warnings: string[],
): number {
  var props = comp.properties;
  if (!props || typeof props.numItems !== "number") {
    return 0;
  }

  var indexed: IndexedLumetriProp[] = [];
  var currentSection: string | null = null;
  for (var i = 0; i < props.numItems; i += 1) {
    var p = props[i];
    if (!p) {
      continue;
    }
    var disp = "";
    try {
      disp = String(p.displayName || "");
    } catch (nameErr) {
      void nameErr;
      continue;
    }
    var headerSection = detectLumetriSectionHeader(disp);
    if (headerSection !== null) {
      currentSection = headerSection;
      continue;
    }
    indexed.push({
      section: currentSection,
      prop: p,
      foldedName: foldString(disp),
    });
  }

  var sectionSearchOrder = [
    "basic",
    "creative",
    "curves",
    "color_wheels",
    "hsl_secondary",
    "vignette",
  ];
  var appliedCount = 0;

  for (var key in extraParams) {
    if (!Object.prototype.hasOwnProperty.call(extraParams, key)) {
      continue;
    }
    var targetFolded = foldString(key);
    var matched: IndexedLumetriProp | null = null;

    if (lumetriSection !== null) {
      for (var s = 0; s < indexed.length; s += 1) {
        if (indexed[s]!.section === lumetriSection && indexed[s]!.foldedName === targetFolded) {
          matched = indexed[s]!;
          break;
        }
      }
    } else {
      for (var o = 0; o < sectionSearchOrder.length && !matched; o += 1) {
        var candidateSection = sectionSearchOrder[o]!;
        for (var j = 0; j < indexed.length; j += 1) {
          if (indexed[j]!.section === candidateSection && indexed[j]!.foldedName === targetFolded) {
            matched = indexed[j]!;
            break;
          }
        }
      }
      if (!matched) {
        for (var k = 0; k < indexed.length; k += 1) {
          if (indexed[k]!.foldedName === targetFolded) {
            matched = indexed[k]!;
            break;
          }
        }
      }
    }

    if (!matched) {
      if (lumetriSection !== null) {
        warnings.push("Lumetri parameter not found in section '" + lumetriSection + "': " + key);
      } else {
        warnings.push("Lumetri parameter not found: " + key);
      }
      continue;
    }

    var rawVal = extraParams[key];
    var valueToWrite: unknown = rawVal;

    if (useDelta) {
      if (typeof rawVal !== "number" || !isFinite(rawVal)) {
        warnings.push("Cannot apply delta to non-numeric Lumetri value for '" + key + "'");
        continue;
      }
      var currentVal: unknown = null;
      if (typeof matched.prop.getValue === "function") {
        try {
          currentVal = matched.prop.getValue();
        } catch (getErr) {
          void getErr;
          currentVal = null;
        }
      }
      if (typeof currentVal !== "number" || !isFinite(currentVal)) {
        warnings.push("Cannot apply delta to unreadable/non-numeric Lumetri parameter: " + key);
        continue;
      }
      valueToWrite = currentVal + rawVal;
    }

    if (typeof valueToWrite === "number" && isFinite(valueToWrite)) {
      var bounds = getLumetriParamBounds(matched.section, matched.foldedName);
      if (bounds !== null) {
        if (valueToWrite < bounds.min) {
          warnings.push(
            "Clamped Lumetri parameter '" +
              key +
              "' from " +
              String(valueToWrite) +
              " to " +
              String(bounds.min),
          );
          valueToWrite = bounds.min;
        } else if (valueToWrite > bounds.max) {
          warnings.push(
            "Clamped Lumetri parameter '" +
              key +
              "' from " +
              String(valueToWrite) +
              " to " +
              String(bounds.max),
          );
          valueToWrite = bounds.max;
        }
      }
    }

    matched.prop.setValue(valueToWrite, true);
    appliedCount += 1;
  }

  return appliedCount;
}

function applyEffectComponentParams(
  comp: PremiereComponent,
  effectParams: Record<string, unknown>,
  useDelta: boolean,
  warnings: string[],
  skipFoldedKeys?: Record<string, boolean>,
): number {
  var props = comp.properties;
  if (!props || typeof props.numItems !== "number") {
    return 0;
  }
  var appliedCount = 0;
  for (var key in effectParams) {
    if (!Object.prototype.hasOwnProperty.call(effectParams, key)) {
      continue;
    }
    var targetFolded = foldString(key);
    if (skipFoldedKeys && skipFoldedKeys[targetFolded]) {
      continue;
    }
    var matchedProp: PremiereComponentParam | null = null;
    for (var i = 0; i < props.numItems; i += 1) {
      var prop = props[i];
      if (prop && foldString(prop.displayName) === targetFolded) {
        matchedProp = prop;
        break;
      }
    }
    if (!matchedProp) {
      warnings.push("Effect parameter not found: " + key);
      continue;
    }
    var rawVal = effectParams[key];
    var valueToWrite: unknown = rawVal;
    if (useDelta) {
      if (typeof rawVal !== "number" || !isFinite(rawVal)) {
        warnings.push("Cannot apply delta to non-numeric effect value for '" + key + "'");
        continue;
      }
      var currentVal: unknown = null;
      if (typeof matchedProp.getValue === "function") {
        try {
          currentVal = matchedProp.getValue();
        } catch (getErr) {
          void getErr;
          currentVal = null;
        }
      }
      if (typeof currentVal !== "number" || !isFinite(currentVal)) {
        warnings.push("Cannot apply delta to unreadable/non-numeric effect parameter: " + key);
        continue;
      }
      valueToWrite = currentVal + rawVal;
    }
    matchedProp.setValue(valueToWrite, true);
    appliedCount += 1;
  }
  return appliedCount;
}

function findMatchingDomComponent(clip: PremiereTrackItem, name: string): PremiereComponent | null {
  if (!clip.components || typeof clip.components.numItems !== "number") {
    return null;
  }
  var foldedTarget = foldString(name);
  if (foldedTarget.length === 0) {
    return null;
  }
  for (var i = clip.components.numItems - 1; i >= 0; i -= 1) {
    var comp = clip.components[i];
    if (!comp) {
      continue;
    }
    var disp = "";
    try {
      disp = foldString(String(comp.displayName || ""));
    } catch (dErr) {
      void dErr;
    }
    var match = "";
    try {
      match = foldString(String(comp.matchName || ""));
    } catch (mErr) {
      void mErr;
    }
    var dispMatched = disp.length > 0 && disp === foldedTarget;
    var matchMatched = match.length > 0 && match === foldedTarget;
    if (dispMatched || matchMatched) {
      return comp;
    }
  }
  return null;
}

function isMatchingQeComponent(
  qeComp: PremiereQeComponent,
  foldedTarget: string,
): { matched: boolean; displayName: string; matchName: string } {
  if (foldedTarget.length === 0) {
    return {
      matched: false,
      displayName: "",
      matchName: "",
    };
  }
  var rawName = "";
  try {
    rawName = String(qeComp.name || "");
  } catch (nErr) {
    void nErr;
  }
  var rawMatch = "";
  try {
    rawMatch = String(qeComp.matchName || "");
  } catch (mErr) {
    void mErr;
  }
  var foldedName = foldString(rawName);
  var foldedMatch = foldString(rawMatch);
  var nameMatched = foldedName.length > 0 && foldedName === foldedTarget;
  var matchNameMatched = foldedMatch.length > 0 && foldedMatch === foldedTarget;
  var matched = nameMatched || matchNameMatched;
  if (
    !matched &&
    foldedTarget.slice(0, 9) !== "internal " &&
    foldedName === "internal " + foldedTarget &&
    !isIntrinsicComponentName(rawName, rawMatch)
  ) {
    matched = true;
  }
  return {
    matched: matched,
    displayName: rawName,
    matchName: rawMatch,
  };
}

export function handleApplyEffectOrTransition(
  params: Record<string, unknown>,
): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var kind = params.kind === "transition" ? "transition" : "effect";
  var action = "apply";
  if (params.action === "remove") {
    action = "remove";
  } else if (params.action === "set") {
    action = "set";
  }
  var mediaType = params.mediaType === "audio" ? "audio" : "video";
  var trackIndex = typeof params.trackIndex === "number" ? Math.floor(params.trackIndex) : 0;
  var name = typeof params.name === "string" ? trimHostString(params.name) : "";
  if (name.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Effect or transition name must be non-empty");
  }
  var warnings: string[] = [];
  var lumetriSection =
    typeof params.lumetriSection === "string" && params.lumetriSection.length > 0
      ? params.lumetriSection
      : null;
  var useDelta = params.delta === true;
  var hasLutPath = typeof params.lumetriLutPath === "string" && params.lumetriLutPath.length > 0;
  var extraParams =
    params.params && typeof params.params === "object"
      ? (params.params as Record<string, unknown>)
      : null;

  if (kind === "effect") {
    var resolved = resolveClipTarget(seq, {
      mediaType: mediaType,
      trackIndex: trackIndex,
      clipIndex: params.clipIndex,
      startTicks: params.startTicks,
    });
    var domClip = resolved.clip;
    var beforeCount = domClip.components ? domClip.components.numItems : 0;

    if (action === "remove") {
      // Preflight block on requested intrinsic name before touching QE DOM
      if (isIntrinsicComponentName(name, "")) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Refusing to remove intrinsic Premiere Pro component: " + name,
        );
      }

      // Also catch localized DOM displayNames whose matchName is intrinsic (e.g. Bewegung / AE.ADBE Motion)
      var domCandidate = findMatchingDomComponent(domClip, name);
      if (domCandidate) {
        var domCandName = "";
        var domCandMatch = "";
        try {
          domCandName = String(domCandidate.displayName || "");
        } catch (dcNameErr) {
          void dcNameErr;
        }
        try {
          domCandMatch = String(domCandidate.matchName || "");
        } catch (dcMatchErr) {
          void dcMatchErr;
        }
        if (isIntrinsicComponentName(domCandName, domCandMatch)) {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "Refusing to remove intrinsic Premiere Pro component: " + name,
          );
        }
      }

      var rmStartTicks = readTimeTicks(domClip.start);
      ensureQe();
      var rmQeSeq = findQeSequence(seq);
      var rmQeTrack =
        mediaType === "audio"
          ? rmQeSeq.getAudioTrackAt(trackIndex)
          : rmQeSeq.getVideoTrackAt(trackIndex);
      if (!rmQeTrack) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "QE track not found at index " + String(trackIndex),
        );
      }
      var rmQeClip = findQeTrackItemByTicks(rmQeTrack, rmStartTicks);
      if (!rmQeClip) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "QE clip not found matching start.ticks=" + rmStartTicks,
        );
      }
      if (typeof rmQeClip.getComponentAt !== "function") {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "QE clip does not support getComponentAt() for effect removal; restore a checkpoint sequence or undo instead",
        );
      }

      var compCount =
        typeof rmQeClip.numComponents === "number" &&
        isFinite(rmQeClip.numComponents) &&
        rmQeClip.numComponents >= 0
          ? Math.floor(rmQeClip.numComponents)
          : -1;
      var foldedRemoveTarget = foldString(name);
      var matchedIndices: number[] = [];
      var matchedComps: PremiereQeComponent[] = [];
      var scanLimit = compCount >= 0 ? compCount : 256;

      for (var ci = 0; ci < scanLimit; ci += 1) {
        var qeComp: PremiereQeComponent | null | undefined = null;
        try {
          qeComp = rmQeClip.getComponentAt(ci);
        } catch (getCompErr) {
          void getCompErr;
          if (compCount < 0) {
            break;
          }
          continue;
        }
        if (!qeComp) {
          if (compCount < 0) {
            break;
          }
          continue;
        }
        var matchInfo = isMatchingQeComponent(qeComp, foldedRemoveTarget);
        if (matchInfo.matched) {
          if (isIntrinsicComponentName(matchInfo.displayName, matchInfo.matchName)) {
            throw makeHostError(
              "ERR_INVALID_PARAMS",
              "Refusing to remove intrinsic Premiere Pro component: " +
                (matchInfo.displayName || name),
            );
          }
          if (typeof qeComp.remove !== "function") {
            throw makeHostError(
              "ERR_HOST_EXECUTION",
              "QE component does not support remove(): " + (matchInfo.displayName || name),
            );
          }
          matchedIndices.push(ci);
          matchedComps.push(qeComp);
        }
      }

      if (matchedIndices.length === 0) {
        throw makeHostError("ERR_HOST_EXECUTION", "Effect not found on clip to remove: " + name);
      }

      // Remove strictly highest-index-first to prevent index shifting
      var rmUndoBefore = readUndoStackIndex();
      for (var ri = matchedIndices.length - 1; ri >= 0; ri -= 1) {
        var targetQeComp = matchedComps[ri]!;
        targetQeComp.remove!();
      }
      var rmUndoAfter = readUndoStackIndex();

      var rmAfterCount = domClip.components ? domClip.components.numItems : 0;
      var rmVerified = rmAfterCount < beforeCount;
      if (!rmVerified) {
        warnings.push(
          "DOM component count did not decrease after QE component.remove() (" +
            String(beforeCount) +
            " -> " +
            String(rmAfterCount) +
            ")",
        );
      }

      return attachCommitReceipt(
        {
          sequenceId: String(seq.sequenceID || ""),
          kind: "effect",
          action: "remove",
          name: name,
          verified: rmVerified,
          componentCountBefore: beforeCount,
          componentCountAfter: rmAfterCount,
          warnings: warnings,
        },
        rmVerified,
        rmUndoBefore,
        rmUndoAfter,
      );
    }

    if (action === "set") {
      var targetDomComp = findMatchingDomComponent(domClip, name);
      if (!targetDomComp) {
        throw makeHostError("ERR_HOST_EXECUTION", "Effect not found on clip to update: " + name);
      }
      var setUndoBefore = readUndoStackIndex();
      var setAppliedCount = 0;
      if (hasLutPath) {
        appendLumetriLutWarning(String(params.lumetriLutPath), warnings);
      }
      if (extraParams) {
        if (isLumetriComponent(targetDomComp)) {
          setAppliedCount = applyLumetriProperties(
            targetDomComp,
            extraParams,
            lumetriSection,
            useDelta,
            warnings,
          );
        } else {
          setAppliedCount = applyEffectComponentParams(
            targetDomComp,
            extraParams,
            useDelta,
            warnings,
          );
        }
      } else if (!hasLutPath) {
        warnings.push("No parameters provided for effect action 'set'");
      }
      var setUndoAfter = readUndoStackIndex();
      var setVerified = setAppliedCount > 0;

      return attachCommitReceipt(
        {
          sequenceId: String(seq.sequenceID || ""),
          kind: "effect",
          action: "set",
          name: name,
          verified: setVerified,
          componentCountBefore: beforeCount,
          componentCountAfter: beforeCount,
          warnings: warnings,
        },
        setVerified,
        setUndoBefore,
        setUndoAfter,
      );
    }

    // action === "apply"
    var startTicks = readTimeTicks(domClip.start);

    var q = ensureQe();
    var qeProj = q.project!;
    var qeSeq = findQeSequence(seq);
    var qeTrack =
      mediaType === "audio" ? qeSeq.getAudioTrackAt(trackIndex) : qeSeq.getVideoTrackAt(trackIndex);
    if (!qeTrack) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "QE track not found at index " + String(trackIndex),
      );
    }
    var qeClip = findQeTrackItemByTicks(qeTrack, startTicks);
    if (!qeClip) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "QE clip not found matching start.ticks=" + startTicks,
      );
    }

    var effectObj = lookupQeEffect(qeProj, mediaType, name);
    if (!effectObj) {
      throw makeHostError("ERR_HOST_EXECUTION", "Effect not found in Premiere Pro: " + name);
    }

    var applyUndoBefore = readUndoStackIndex();
    if (mediaType === "audio") {
      if (typeof qeClip.addAudioEffect !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "QE clip does not support addAudioEffect()");
      }
      qeClip.addAudioEffect(effectObj);
    } else {
      if (typeof qeClip.addVideoEffect !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "QE clip does not support addVideoEffect()");
      }
      qeClip.addVideoEffect(effectObj);
    }
    var applyUndoAfter = readUndoStackIndex();

    var afterCount = domClip.components ? domClip.components.numItems : 0;
    var verified = afterCount > beforeCount;

    if (hasLutPath) {
      appendLumetriLutWarning(String(params.lumetriLutPath), warnings);
    }

    if (verified && domClip.components && afterCount > 0) {
      var addedComp = domClip.components[afterCount - 1];
      if (addedComp && extraParams) {
        if (isLumetriComponent(addedComp)) {
          applyLumetriProperties(addedComp, extraParams, lumetriSection, useDelta, warnings);
        } else {
          applyEffectComponentParams(addedComp, extraParams, useDelta, warnings);
        }
      }
    }

    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        kind: "effect",
        action: "apply",
        name: name,
        verified: verified,
        componentCountBefore: beforeCount,
        componentCountAfter: afterCount,
        warnings: warnings,
      },
      verified,
      applyUndoBefore,
      applyUndoAfter,
    );
  }

  // kind === "transition"
  if (action === "set") {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "action 'set' is only supported for kind 'effect', not 'transition'",
    );
  }
  var domTrack = getTrack(seq, mediaType, trackIndex);
  if (action === "remove") {
    var transitions = domTrack.transitions;
    if (!transitions || transitions.numItems === 0) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "No transitions found on track " + String(trackIndex),
      );
    }
    var trBefore = transitions.numItems;
    var targetFolded = foldString(name);
    var trRmUndoBefore = readUndoStackIndex();
    var removed = false;
    for (var ti = transitions.numItems - 1; ti >= 0; ti -= 1) {
      var tr = transitions[ti];
      if (!tr) {
        continue;
      }
      var trName = String(tr.name || tr.displayName || "");
      var ticksMatch = false;
      if (typeof params.startTicks !== "string" || params.startTicks.length === 0) {
        ticksMatch = true;
      } else if (tr.start && readTimeTicks(tr.start) === params.startTicks) {
        ticksMatch = true;
      }
      if (ticksMatch && (foldString(trName) === targetFolded || targetFolded.length === 0)) {
        tr.remove(false, false);
        removed = true;
        break;
      }
    }
    if (!removed) {
      throw makeHostError("ERR_HOST_EXECUTION", "Transition not found to remove: " + name);
    }
    var trRmUndoAfter = readUndoStackIndex();
    var trAfter = transitions.numItems;
    var trRmVerified = trAfter < trBefore;
    if (!trRmVerified) {
      warnings.push(
        "DOM transition count did not decrease after transition.remove() (" +
          String(trBefore) +
          " -> " +
          String(trAfter) +
          ")",
      );
    }
    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        kind: "transition",
        action: "remove",
        name: name,
        verified: trRmVerified,
        warnings: warnings,
      },
      trRmVerified,
      trRmUndoBefore,
      trRmUndoAfter,
    );
  }

  // transition apply
  var atStart = true;
  var edgeLabel = "start";
  if (typeof params.edge !== "undefined") {
    if (params.edge === "start") {
      atStart = true;
      edgeLabel = "start";
    } else if (params.edge === "end") {
      atStart = false;
      edgeLabel = "end";
    } else {
      throw makeHostError("ERR_INVALID_PARAMS", "Transition edge must be 'start' or 'end'");
    }
  }

  var frameTicks = parseTimebaseTicks(seq.timebase);
  var durationTimecode: string | null = null;
  var reqDurationSec: number | null = null;
  if (typeof params.durationSec !== "undefined") {
    if (
      typeof params.durationSec !== "number" ||
      !isFinite(params.durationSec) ||
      params.durationSec <= 0
    ) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Transition durationSec must be a positive finite number",
      );
    }
    var aligned = alignDurationToFrameGrid(params.durationSec, frameTicks);
    durationTimecode = aligned.timecode;
    reqDurationSec = aligned.durationSec;
  }

  var resolvedTrClip = resolveClipTarget(seq, {
    mediaType: mediaType,
    trackIndex: trackIndex,
    clipIndex: typeof params.clipIndex === "number" ? params.clipIndex : 0,
    startTicks: params.startTicks,
  });
  var targetTrClip = resolvedTrClip.clip;
  var trStartTicks = readTimeTicks(targetTrClip.start);
  var cutTicks = atStart ? trStartTicks : readTimeTicks(targetTrClip.end);
  var cutTicksNum = Number(cutTicks);

  // Occupied-cut preflight before calling QE addTransition()
  var existingTr = findTransitionAtCut(domTrack, cutTicksNum, frameTicks);
  if (existingTr !== null) {
    var existingTrName = String(existingTr.name || existingTr.displayName || "unknown");
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Transition '" +
        existingTrName +
        "' already occupies the " +
        edgeLabel +
        " cut of clip index " +
        String(resolvedTrClip.clipIndex) +
        " at " +
        secondsToTimecode(ticksToSeconds(cutTicks), frameTicks) +
        " (ticks=" +
        cutTicks +
        ")",
    );
  }

  // Source-handle preflight when durationSec is specified and source bounds are inspectable
  if (reqDurationSec !== null) {
    validateTransitionHandles(
      domTrack,
      targetTrClip,
      atStart,
      edgeLabel,
      cutTicksNum,
      frameTicks,
      reqDurationSec,
    );
  }

  var qTr = ensureQe();
  var qeSeqTr = findQeSequence(seq);
  var qeTrackTr =
    mediaType === "audio"
      ? qeSeqTr.getAudioTrackAt(trackIndex)
      : qeSeqTr.getVideoTrackAt(trackIndex);
  if (!qeTrackTr) {
    throw makeHostError("ERR_HOST_EXECUTION", "QE track not found at index " + String(trackIndex));
  }
  var qeClipTr = findQeTrackItemByTicks(qeTrackTr, trStartTicks);
  if (!qeClipTr || typeof qeClipTr.addTransition !== "function") {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "QE clip not found or does not support addTransition()",
    );
  }
  var trObj = lookupQeTransition(qTr.project!, mediaType, name);
  if (!trObj) {
    throw makeHostError("ERR_HOST_EXECUTION", "Transition not found in Premiere Pro: " + name);
  }

  var trCountBefore = domTrack.transitions ? domTrack.transitions.numItems : 0;
  var trUndoBefore = readUndoStackIndex();
  if (durationTimecode !== null) {
    qeClipTr.addTransition(trObj, atStart, durationTimecode);
  } else {
    qeClipTr.addTransition(trObj, atStart);
  }
  var trUndoAfter = readUndoStackIndex();
  var trCountAfter = domTrack.transitions ? domTrack.transitions.numItems : 0;
  var cutOccupiedAfter = findTransitionAtCut(domTrack, cutTicksNum, frameTicks) !== null;
  var trVerified = trCountAfter > trCountBefore || cutOccupiedAfter;
  if (!trVerified) {
    warnings.push(
      "DOM track transitions did not update after QE addTransition() (" +
        String(trCountBefore) +
        " -> " +
        String(trCountAfter) +
        ")",
    );
  }

  return attachCommitReceipt(
    {
      sequenceId: String(seq.sequenceID || ""),
      kind: "transition",
      action: "apply",
      name: name,
      verified: trVerified,
      warnings: warnings,
    },
    trVerified,
    trUndoBefore,
    trUndoAfter,
  );
}

function readOptionalTimeSeconds(timeObj: PremiereTime | null | undefined): number | null {
  if (!timeObj) {
    return null;
  }
  try {
    if (typeof timeObj.ticks === "string" && /^\d+$/.test(timeObj.ticks)) {
      var fromTicks = ticksToSeconds(timeObj.ticks);
      if (isFinite(fromTicks) && fromTicks >= 0) {
        return fromTicks;
      }
    }
  } catch (ticksErr) {
    void ticksErr;
  }
  try {
    if (typeof timeObj.seconds === "number" && isFinite(timeObj.seconds) && timeObj.seconds >= 0) {
      return timeObj.seconds;
    }
  } catch (secErr) {
    void secErr;
  }
  return null;
}

function readMediaEndSeconds(clip: PremiereTrackItem, clipOutSec: number | null): number | null {
  var item = clip.projectItem;
  if (!item) {
    return null;
  }
  // Only trust authoritative physical duration metadata (item.duration).
  // projectItem.getOutPoint() returns the Source Monitor Out mark rather than physical file end,
  // so trusting it without confirmed media duration can false-reject valid edits/trims.
  if (item.duration) {
    var durSec = readOptionalTimeSeconds(item.duration);
    if (durSec !== null && durSec > 0) {
      if (clipOutSec === null || durSec >= clipOutSec - 0.001) {
        return durSec;
      }
    }
  }
  return null;
}

function findTransitionAtCut(
  domTrack: PremiereTrack,
  cutTicksNum: number,
  frameTicks: number,
): PremiereTransition | null {
  var transitions = domTrack.transitions;
  if (!transitions || typeof transitions.numItems !== "number") {
    return null;
  }
  for (var i = 0; i < transitions.numItems; i += 1) {
    var tr = transitions[i];
    if (!tr || !tr.start) {
      continue;
    }
    var trStartNum = Number(readTimeTicks(tr.start));
    if (!isFinite(trStartNum)) {
      continue;
    }
    if (Math.abs(trStartNum - cutTicksNum) <= frameTicks) {
      return tr;
    }
    if (tr.end) {
      var trEndNum = Number(readTimeTicks(tr.end));
      if (isFinite(trEndNum)) {
        if (Math.abs(trEndNum - cutTicksNum) <= frameTicks) {
          return tr;
        }
        if (trStartNum - frameTicks <= cutTicksNum && trEndNum + frameTicks >= cutTicksNum) {
          return tr;
        }
      }
    }
  }
  return null;
}

function findAdjacentClipAtCut(
  domTrack: PremiereTrack,
  targetClip: PremiereTrackItem,
  cutTicksNum: number,
  frameTicks: number,
  atStart: boolean,
): PremiereTrackItem | null {
  var clips = domTrack.clips;
  if (!clips || typeof clips.numItems !== "number") {
    return null;
  }
  for (var i = 0; i < clips.numItems; i += 1) {
    var cand = clips[i];
    if (!cand || cand === targetClip) {
      continue;
    }
    var edgeTicks = atStart ? Number(readTimeTicks(cand.end)) : Number(readTimeTicks(cand.start));
    if (isFinite(edgeTicks) && Math.abs(edgeTicks - cutTicksNum) <= frameTicks) {
      return cand;
    }
  }
  return null;
}

function validateTransitionHandles(
  domTrack: PremiereTrack,
  targetClip: PremiereTrackItem,
  atStart: boolean,
  edgeLabel: string,
  cutTicksNum: number,
  frameTicks: number,
  reqDurationSec: number,
): void {
  var tolSec = 0.001;
  var adjacent = findAdjacentClipAtCut(domTrack, targetClip, cutTicksNum, frameTicks, atStart);

  if (adjacent !== null) {
    // Two-sided abutting cut: centered transition requires half duration on each side
    var neededHandleSec = reqDurationSec / 2;
    var outgoingClip = atStart ? adjacent : targetClip;
    var incomingClip = atStart ? targetClip : adjacent;

    var outClipOutSec = readOptionalTimeSeconds(outgoingClip.outPoint);
    var outMediaEndSec = readMediaEndSeconds(outgoingClip, outClipOutSec);
    if (outClipOutSec !== null && outMediaEndSec !== null) {
      var rightHandleSec = Math.max(0, outMediaEndSec - outClipOutSec);
      if (rightHandleSec + tolSec < neededHandleSec) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "Insufficient outgoing source handle at " +
            edgeLabel +
            " cut: need " +
            neededHandleSec.toFixed(3) +
            "s, available " +
            rightHandleSec.toFixed(3) +
            "s on '" +
            String(outgoingClip.name || "") +
            "'",
        );
      }
    }

    var inClipInSec = readOptionalTimeSeconds(incomingClip.inPoint);
    if (inClipInSec !== null && inClipInSec + tolSec < neededHandleSec) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Insufficient incoming source handle at " +
          edgeLabel +
          " cut: need " +
          neededHandleSec.toFixed(3) +
          "s, available " +
          inClipInSec.toFixed(3) +
          "s on '" +
          String(incomingClip.name || "") +
          "'",
      );
    }
    return;
  }

  // Open-ended single-sided fade-in / fade-out: fits inside visible clip duration without needing off-clip handles
  var clipStartSec = readOptionalTimeSeconds(targetClip.start);
  var clipEndSec = readOptionalTimeSeconds(targetClip.end);
  if (clipStartSec !== null && clipEndSec !== null && clipEndSec > clipStartSec) {
    var visibleDurationSec = clipEndSec - clipStartSec;
    if (visibleDurationSec + tolSec < reqDurationSec) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Insufficient clip duration for single-sided transition at " +
          edgeLabel +
          " cut: need " +
          reqDurationSec.toFixed(3) +
          "s, available " +
          visibleDurationSec.toFixed(3) +
          "s on '" +
          String(targetClip.name || "") +
          "'",
      );
    }
  }
}

function findMarkerByGuid(seq: PremiereSequence, guid: string): PremiereMarkerObj | null {
  if (!seq.markers || typeof seq.markers.getFirstMarker !== "function") {
    return null;
  }
  var cur = seq.markers.getFirstMarker();
  var guard = 0;
  while (cur && guard < 10000) {
    guard += 1;
    if (String(cur.guid || "") === guid) {
      return cur;
    }
    if (typeof seq.markers.getNextMarker !== "function") {
      break;
    }
    cur = seq.markers.getNextMarker(cur);
  }
  return null;
}

export function handleManageMarkers(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var action = typeof params.action === "string" ? params.action : "list";
  if (!seq.markers) {
    throw makeHostError("ERR_HOST_EXECUTION", "Sequence markers collection is unavailable");
  }

  if (action === "list") {
    return {
      sequenceId: String(seq.sequenceID || ""),
      action: "list",
      markers: readSequenceMarkers(seq),
      marker: null,
    };
  }

  if (action === "add") {
    var timeSec = typeof params.timeSec === "number" ? params.timeSec : 0;
    var created = seq.markers.createMarker(timeSec);
    if (typeof params.name === "string") {
      created.name = params.name;
    }
    if (typeof params.comments === "string") {
      created.comments = params.comments;
    }
    if (typeof params.durationSec === "number" && params.durationSec > 0) {
      created.end = createTimeFromSeconds(timeSec + params.durationSec);
    }
    if (typeof params.colorIndex === "number" && typeof created.setColorByIndex === "function") {
      created.setColorByIndex(Math.floor(params.colorIndex));
    }
    return {
      sequenceId: String(seq.sequenceID || ""),
      action: "add",
      markers: readSequenceMarkers(seq),
      marker: summarizeMarker(created),
    };
  }

  if (action === "update") {
    var updateGuid = typeof params.guid === "string" ? params.guid : "";
    var existing = findMarkerByGuid(seq, updateGuid);
    if (!existing) {
      throw makeHostError("ERR_HOST_EXECUTION", "Marker not found: " + updateGuid);
    }
    if (typeof params.name === "string") {
      existing.name = params.name;
    }
    if (typeof params.comments === "string") {
      existing.comments = params.comments;
    }
    if (typeof params.durationSec === "number" && params.durationSec >= 0) {
      var baseSec = existing.start ? existing.start.seconds : 0;
      existing.end = createTimeFromSeconds(baseSec + params.durationSec);
    }
    if (typeof params.colorIndex === "number" && typeof existing.setColorByIndex === "function") {
      existing.setColorByIndex(Math.floor(params.colorIndex));
    }
    return {
      sequenceId: String(seq.sequenceID || ""),
      action: "update",
      markers: readSequenceMarkers(seq),
      marker: summarizeMarker(existing),
    };
  }

  if (action === "delete") {
    var deleteGuid = typeof params.guid === "string" ? params.guid : "";
    var toDelete = findMarkerByGuid(seq, deleteGuid);
    if (!toDelete) {
      throw makeHostError("ERR_HOST_EXECUTION", "Marker not found: " + deleteGuid);
    }
    var summaryBefore = summarizeMarker(toDelete);
    seq.markers.deleteMarker(toDelete);
    return {
      sequenceId: String(seq.sequenceID || ""),
      action: "delete",
      markers: readSequenceMarkers(seq),
      marker: summaryBefore,
    };
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported manage_markers action: " + action);
}

export function handleCreateCaptionTrack(params: Record<string, unknown>): Record<string, unknown> {
  var project = requireProject();
  var seq = resolveSequence(params.sequenceId);
  var srtPath = typeof params.srtPath === "string" ? params.srtPath : "";
  var startSec = typeof params.startSec === "number" ? params.startSec : 0;

  var lower = srtPath.toLowerCase();
  if (lower.length < 4 || lower.slice(lower.length - 4) !== ".srt") {
    throw makeHostError("ERR_INVALID_PARAMS", "srtPath must end with .srt");
  }
  if (typeof seq.createCaptionTrack !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "Sequence does not support createCaptionTrack()");
  }

  var warnings: string[] = [];
  var item = findProjectItemByMediaPath(project.rootItem, srtPath);
  if (!item) {
    var imported = project.importFiles([srtPath], true, project.rootItem, false);
    if (!imported) {
      throw makeHostError("ERR_HOST_EXECUTION", "Failed to import SRT file: " + srtPath);
    }
    item = findProjectItemByMediaPath(project.rootItem, srtPath);
  } else {
    warnings.push("Reused already-imported SRT item");
  }

  if (!item) {
    throw makeHostError("ERR_HOST_EXECUTION", "Imported SRT project item not found: " + srtPath);
  }

  // Omit argument 3 when formatCode is undefined so Premiere defaults to Subtitle format
  var created: boolean;
  if (typeof params.formatCode === "number") {
    created = Boolean(seq.createCaptionTrack(item, startSec, Math.floor(params.formatCode)));
  } else {
    created = Boolean(seq.createCaptionTrack(item, startSec));
  }

  return {
    sequenceId: String(seq.sequenceID || ""),
    srtPath: srtPath,
    startSec: startSec,
    created: created,
    projectItemNodeId: String(item.nodeId || ""),
    warnings: warnings,
  };
}

function sanitizeQeNameList(raw: unknown): string[] {
  var out: string[] = [];
  if (!raw || typeof raw !== "object") {
    return out;
  }
  var listObj = raw as { length?: unknown; [index: number]: unknown };
  var len = typeof listObj.length === "number" ? Math.floor(listObj.length) : 0;
  var seen: Record<string, boolean> = {};
  for (var i = 0; i < len; i += 1) {
    var val = listObj[i];
    if (typeof val !== "string") {
      continue;
    }
    var cleaned = val.replace(/^\s+|\s+$/g, "");
    if (cleaned.length === 0) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(seen, cleaned)) {
      seen[cleaned] = true;
      out.push(cleaned);
    }
  }
  return out;
}

export function handleListInstalledEffects(): Record<string, unknown> {
  var videoEffects: string[] = [];
  var audioEffects: string[] = [];
  var videoTransitions: string[] = [];
  var audioTransitions: string[] = [];
  var warnings: string[] = [];

  var q = tryEnableQe();
  if (!q || !q.project) {
    warnings.push("Premiere Pro QE DOM is not available for effect/transition enumeration");
    return {
      videoEffects: videoEffects,
      audioEffects: audioEffects,
      videoTransitions: videoTransitions,
      audioTransitions: audioTransitions,
      warnings: warnings,
    };
  }

  var qeProj = q.project;

  try {
    if (typeof qeProj.getVideoEffectList === "function") {
      videoEffects = sanitizeQeNameList(qeProj.getVideoEffectList());
    }
  } catch (veErr) {
    warnings.push("Failed to enumerate QE video effects: " + String(veErr));
  }

  try {
    if (typeof qeProj.getAudioEffectList === "function") {
      audioEffects = sanitizeQeNameList(qeProj.getAudioEffectList());
    }
  } catch (aeErr) {
    warnings.push("Failed to enumerate QE audio effects: " + String(aeErr));
  }

  try {
    if (typeof qeProj.getVideoTransitionList === "function") {
      videoTransitions = sanitizeQeNameList(qeProj.getVideoTransitionList());
    }
  } catch (vtErr) {
    warnings.push("Failed to enumerate QE video transitions: " + String(vtErr));
  }

  try {
    if (typeof qeProj.getAudioTransitionList === "function") {
      audioTransitions = sanitizeQeNameList(qeProj.getAudioTransitionList());
    }
  } catch (atErr) {
    warnings.push("Failed to enumerate QE audio transitions: " + String(atErr));
  }

  return {
    videoEffects: videoEffects,
    audioEffects: audioEffects,
    videoTransitions: videoTransitions,
    audioTransitions: audioTransitions,
    warnings: warnings,
  };
}

function sanitizeHostValue(value: unknown, depth: number): unknown {
  if (depth > 4 || value === null || typeof value === "undefined") {
    return null;
  }
  var t = typeof value;
  if (t === "boolean" || t === "string") {
    return value;
  }
  if (t === "number") {
    return isFinite(value as number) ? value : null;
  }
  if (t === "function") {
    return null;
  }
  if (isArray(value)) {
    var arrOut: unknown[] = [];
    for (var i = 0; i < value.length; i += 1) {
      arrOut.push(sanitizeHostValue(value[i], depth + 1));
    }
    return arrOut;
  }
  if (t === "object") {
    var rec = value as Record<string, unknown>;
    var objOut: Record<string, unknown> = {};
    var count = 0;
    for (var key in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) {
        continue;
      }
      if (count >= 64) {
        break;
      }
      count += 1;
      try {
        var childVal = rec[key];
        if (typeof childVal !== "function" && typeof childVal !== "undefined") {
          objOut[key] = sanitizeHostValue(childVal, depth + 1);
        }
      } catch (propReadErr) {
        void propReadErr;
      }
    }
    return objOut;
  }
  return null;
}

export function handleInspectClipEffects(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var target = params.target as Record<string, unknown> | undefined;
  if (!target || typeof target !== "object") {
    throw makeHostError("ERR_INVALID_PARAMS", "target is required for inspect_clip_effects");
  }

  var resolved = resolveClipTarget(seq, target);
  var clip = resolved.clip;
  var includePropertyValues = params.includePropertyValues !== false;
  var components: Array<Record<string, unknown>> = [];
  var warnings: string[] = [];

  if (clip.components && typeof clip.components.numItems === "number") {
    for (var c = 0; c < clip.components.numItems; c += 1) {
      var comp = clip.components[c];
      if (!comp) {
        continue;
      }
      var compDisplayName = "";
      try {
        compDisplayName = String(comp.displayName || "");
      } catch (compNameErr) {
        void compNameErr;
        compDisplayName = "Component " + String(c);
      }

      var compEntry: Record<string, unknown> = {
        index: c,
        displayName: compDisplayName,
        properties: [],
      };
      try {
        if (typeof comp.matchName === "string" && comp.matchName.length > 0) {
          compEntry.matchName = comp.matchName;
        }
      } catch (compMatchErr) {
        void compMatchErr;
      }

      var propList: Array<Record<string, unknown>> = [];
      if (comp.properties && typeof comp.properties.numItems === "number") {
        for (var p = 0; p < comp.properties.numItems; p += 1) {
          var prop = comp.properties[p];
          if (!prop) {
            continue;
          }
          var propDisplayName = "";
          try {
            propDisplayName = String(prop.displayName || "");
          } catch (propNameErr) {
            void propNameErr;
            propDisplayName = "Property " + String(p);
          }

          var isTimeVarying = false;
          if (typeof prop.isTimeVarying === "function") {
            try {
              isTimeVarying = Boolean(prop.isTimeVarying());
            } catch (tvErr) {
              void tvErr;
            }
          }

          var propValue: unknown = null;
          if (includePropertyValues && typeof prop.getValue === "function") {
            try {
              propValue = sanitizeHostValue(prop.getValue(), 0);
            } catch (valErr) {
              propValue = null;
              warnings.push(
                "Unreadable property '" +
                  propDisplayName +
                  "' on component '" +
                  compDisplayName +
                  "': " +
                  String(valErr),
              );
            }
          }

          var propEntry: Record<string, unknown> = {
            displayName: propDisplayName,
            value: propValue,
            isTimeVarying: isTimeVarying,
          };

          try {
            if (typeof prop.matchName === "string" && prop.matchName.length > 0) {
              propEntry.matchName = prop.matchName;
            }
          } catch (propMatchErr) {
            void propMatchErr;
          }

          try {
            if (typeof prop.isColor === "boolean") {
              propEntry.isColor = prop.isColor;
            } else if (typeof prop.isColor === "function") {
              propEntry.isColor = Boolean(prop.isColor());
            }
          } catch (colorErr) {
            void colorErr;
          }

          var compMatchStr = typeof compEntry.matchName === "string" ? compEntry.matchName : "";
          var valueScale = classifyClipEffectParamValueScale(
            resolved.mediaType,
            compDisplayName,
            compMatchStr,
            propDisplayName,
          );
          if (typeof valueScale === "string") {
            propEntry.valueScale = valueScale;
          }

          propList.push(propEntry);
        }
      }

      compEntry.properties = propList;
      components.push(compEntry);
    }
  }

  return {
    sequenceId: String(seq.sequenceID || ""),
    clipName: String(clip.name || ""),
    mediaType: resolved.mediaType,
    trackIndex: resolved.trackIndex,
    clipIndex: resolved.clipIndex,
    components: components,
    warnings: warnings,
  };
}

function arrayContainsString(arr: string[], value: string): boolean {
  for (var i = 0; i < arr.length; i += 1) {
    if (arr[i] === value) {
      return true;
    }
  }
  return false;
}

function findMgtProperty(
  props: PremiereComponentParamCollection,
  key: string,
): PremiereComponentParam | null {
  var foldedKey = foldString(key);
  for (var i = 0; i < props.numItems; i += 1) {
    var prop = props[i];
    if (!prop) {
      continue;
    }
    var disp = "";
    try {
      disp = String(prop.displayName || "");
    } catch (dErr) {
      void dErr;
    }
    if (disp === key || foldString(disp) === foldedKey) {
      return prop;
    }
    var mName = "";
    try {
      mName = typeof prop.matchName === "string" ? prop.matchName : "";
    } catch (mErr) {
      void mErr;
    }
    if (mName.length > 0 && (mName === key || foldString(mName) === foldedKey)) {
      return prop;
    }
  }
  return null;
}

function isEssentialGraphicsTextJson(rawValue: unknown): boolean {
  if (typeof rawValue !== "string") {
    return false;
  }
  var trimmed = rawValue.replace(/^\s+|\s+$/g, "");
  return trimmed.length > 0 && trimmed.charAt(0) === "{" && trimmed.indexOf('"textEditValue"') >= 0;
}

function writeMgtPropertyValue(
  prop: PremiereComponentParam,
  newValue: unknown,
  asText: boolean,
  warnings: string[],
  controlLabel: string,
): boolean {
  var currentVal: unknown = null;
  if (typeof prop.getValue === "function") {
    try {
      currentVal = prop.getValue();
    } catch (getErr) {
      void getErr;
    }
  }

  var valueToSet: unknown = asText ? String(newValue) : newValue;
  if ((asText || typeof newValue === "string") && isEssentialGraphicsTextJson(currentVal)) {
    try {
      var parsed = parseJson(String(currentVal));
      if (parsed && typeof parsed === "object" && !isArray(parsed)) {
        (parsed as Record<string, unknown>).textEditValue = String(newValue);
        valueToSet = stringifyJson(parsed);
      }
    } catch (jsonErr) {
      warnings.push(
        "Failed to parse Essential Graphics JSON for '" +
          controlLabel +
          "', writing plain string: " +
          String(jsonErr),
      );
      valueToSet = String(newValue);
    }
  }

  try {
    prop.setValue(valueToSet, true);
    return true;
  } catch (setErr) {
    warnings.push("Failed to update MOGRT control '" + controlLabel + "': " + String(setErr));
    return false;
  }
}

export function handlePlaceMogrt(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var mogrtPath = typeof params.mogrtPath === "string" ? params.mogrtPath : "";
  var lowerPath = mogrtPath.toLowerCase();
  if (lowerPath.length < 6 || lowerPath.slice(lowerPath.length - 6) !== ".mogrt") {
    throw makeHostError("ERR_INVALID_PARAMS", "mogrtPath must end with .mogrt");
  }

  var mogrtFile = new File(mogrtPath);
  if (!mogrtFile.exists) {
    throw makeHostError("ERR_INVALID_PARAMS", "MOGRT file does not exist: " + mogrtPath);
  }

  if (typeof seq.importMGT !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "Sequence does not support importMGT()");
  }

  var frameTicks = parseTimebaseTicks(seq.timebase);
  var timeSec =
    typeof params.timeSec === "number" && isFinite(params.timeSec) && params.timeSec >= 0
      ? params.timeSec
      : 0;
  var ticksString = secondsToTicksString(timeSec, frameTicks);
  var videoTrackOffset =
    typeof params.videoTrackOffset === "number" && params.videoTrackOffset >= 0
      ? Math.floor(params.videoTrackOffset)
      : 0;
  var audioTrackOffset =
    typeof params.audioTrackOffset === "number" && params.audioTrackOffset >= 0
      ? Math.floor(params.audioTrackOffset)
      : 0;

  var placedClip = seq.importMGT(mogrtPath, ticksString, videoTrackOffset, audioTrackOffset);
  if (!placedClip) {
    throw makeHostError("ERR_HOST_EXECUTION", "seq.importMGT returned null for: " + mogrtPath);
  }

  var placedStartTicks = readTimeTicks(placedClip.start);
  var resolvedTrackIndex = videoTrackOffset;
  var resolvedClipIndex = -1;

  if (seq.videoTracks && typeof seq.videoTracks.numTracks === "number") {
    // Check expected track first, then scan all video tracks
    var checkTracks: number[] = [];
    if (videoTrackOffset < seq.videoTracks.numTracks) {
      checkTracks.push(videoTrackOffset);
    }
    for (var vt = 0; vt < seq.videoTracks.numTracks; vt += 1) {
      if (vt !== videoTrackOffset) {
        checkTracks.push(vt);
      }
    }
    for (var ti = 0; ti < checkTracks.length && resolvedClipIndex < 0; ti += 1) {
      var tIdx = checkTracks[ti]!;
      var track = seq.videoTracks[tIdx];
      if (!track || !track.clips || typeof track.clips.numItems !== "number") {
        continue;
      }
      for (var ci = track.clips.numItems - 1; ci >= 0; ci -= 1) {
        var cand = track.clips[ci];
        var sameClipRef = cand === placedClip;
        var sameStartTicks = Boolean(cand && readTimeTicks(cand.start) === placedStartTicks);
        if (sameClipRef || sameStartTicks) {
          resolvedTrackIndex = tIdx;
          resolvedClipIndex = ci;
          break;
        }
      }
    }
  }

  var warnings: string[] = [];
  var availableControls: string[] = [];
  var updatedParams: string[] = [];

  var mgtComponent: PremiereComponent | null | undefined = null;
  if (typeof placedClip.getMGTComponent === "function") {
    try {
      mgtComponent = placedClip.getMGTComponent();
    } catch (mgtErr) {
      warnings.push("getMGTComponent() failed: " + String(mgtErr));
    }
  }

  if (
    mgtComponent &&
    mgtComponent.properties &&
    typeof mgtComponent.properties.numItems === "number"
  ) {
    var mgtProps = mgtComponent.properties;
    for (var p = 0; p < mgtProps.numItems; p += 1) {
      var prop = mgtProps[p];
      if (prop && typeof prop.displayName === "string" && prop.displayName.length > 0) {
        availableControls.push(prop.displayName);
      }
    }

    if (params.textParams && typeof params.textParams === "object") {
      var textMap = params.textParams as Record<string, unknown>;
      for (var textKey in textMap) {
        if (!Object.prototype.hasOwnProperty.call(textMap, textKey)) {
          continue;
        }
        var textProp = findMgtProperty(mgtProps, textKey);
        if (!textProp) {
          warnings.push("MOGRT text control not found: " + textKey);
          continue;
        }
        var label = textProp.displayName || textKey;
        if (writeMgtPropertyValue(textProp, textMap[textKey], true, warnings, label)) {
          if (!arrayContainsString(updatedParams, label)) {
            updatedParams.push(label);
          }
        }
      }
    }

    if (params.params && typeof params.params === "object") {
      var paramMap = params.params as Record<string, unknown>;
      for (var paramKey in paramMap) {
        if (!Object.prototype.hasOwnProperty.call(paramMap, paramKey)) {
          continue;
        }
        var targetProp = findMgtProperty(mgtProps, paramKey);
        if (!targetProp) {
          warnings.push("MOGRT control not found: " + paramKey);
          continue;
        }
        var pLabel = targetProp.displayName || paramKey;
        if (writeMgtPropertyValue(targetProp, paramMap[paramKey], false, warnings, pLabel)) {
          if (!arrayContainsString(updatedParams, pLabel)) {
            updatedParams.push(pLabel);
          }
        }
      }
    }
  } else {
    var hasTextParams = Boolean(params.textParams && typeof params.textParams === "object");
    var hasOtherParams = Boolean(params.params && typeof params.params === "object");
    if (hasTextParams || hasOtherParams) {
      warnings.push("Placed MOGRT clip did not expose getMGTComponent() properties");
    }
  }

  var result: Record<string, unknown> = {
    sequenceId: String(seq.sequenceID || ""),
    mogrtPath: mogrtPath,
    videoTrackIndex: resolvedTrackIndex,
    startSec: readTimeSeconds(placedClip.start),
    endSec: readTimeSeconds(placedClip.end),
    startTicks: placedStartTicks,
    endTicks: readTimeTicks(placedClip.end),
    updatedParams: updatedParams,
    availableControls: availableControls,
    clip: summarizeTrackClip(placedClip, resolvedClipIndex >= 0 ? resolvedClipIndex : 0, true),
    warnings: warnings,
  };
  if (resolvedClipIndex >= 0) {
    result.clipIndex = resolvedClipIndex;
  }
  return result;
}
