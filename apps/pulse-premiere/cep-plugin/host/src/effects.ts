/* eslint-disable no-var */
import {
  findProjectItemByMediaPath,
  getTrack,
  readSequenceMarkers,
  requireProject,
  resolveClipTarget,
  resolveSequence,
  summarizeMarker,
} from "./introspect";
import {
  createTimeFromSeconds,
  ensureQe,
  findQeSequence,
  findQeTrackItemByTicks,
  makeHostError,
  readTimeTicks,
  tryEnableQe,
} from "./ticks";

function foldString(value: string): string {
  var lower = String(value || "").toLowerCase();
  var out = "";
  for (var i = 0; i < lower.length; i += 1) {
    var ch = lower.charAt(i);
    if (ch === "á" || ch === "à" || ch === "â" || ch === "ä" || ch === "ã" || ch === "å") {
      out += "a";
    } else if (ch === "é" || ch === "è" || ch === "ê" || ch === "ë") {
      out += "e";
    } else if (ch === "í" || ch === "ì" || ch === "î" || ch === "ï") {
      out += "i";
    } else if (ch === "ó" || ch === "ò" || ch === "ô" || ch === "ö" || ch === "õ") {
      out += "o";
    } else if (ch === "ú" || ch === "ù" || ch === "û" || ch === "ü") {
      out += "u";
    } else if (ch === "ç") {
      out += "c";
    } else if (ch === "ñ") {
      out += "n";
    } else {
      out += ch;
    }
  }
  return out;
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

function applyLumetriProperties(
  comp: PremiereComponent,
  lumetriLutPath: string,
  extraParams: Record<string, unknown> | null,
): Record<string, boolean> {
  var appliedKeys: Record<string, boolean> = {};
  var props = comp.properties;
  if (!props || typeof props.numItems !== "number") {
    return appliedKeys;
  }
  var basicIndex = -1;
  for (var i = 0; i < props.numItems; i += 1) {
    var p = props[i];
    if (p && String(p.displayName || "").toLowerCase() === "basic correction") {
      basicIndex = i;
      break;
    }
  }
  if (basicIndex >= 0) {
    var lutProp = props[basicIndex + 1];
    if (lutProp) {
      lutProp.setValue(String(lumetriLutPath), true);
    }
    if (extraParams) {
      for (var key in extraParams) {
        if (!Object.prototype.hasOwnProperty.call(extraParams, key)) {
          continue;
        }
        var folded = foldString(key);
        if (
          folded === "exposure" &&
          typeof extraParams[key] === "number" &&
          props[basicIndex + 2]
        ) {
          props[basicIndex + 2]!.setValue(extraParams[key], true);
          appliedKeys[folded] = true;
        } else if (
          folded === "saturation" &&
          typeof extraParams[key] === "number" &&
          props[basicIndex + 4]
        ) {
          props[basicIndex + 4]!.setValue(extraParams[key], true);
          appliedKeys[folded] = true;
        }
      }
    }
  }
  return appliedKeys;
}

function applyEffectComponentParams(
  comp: PremiereComponent,
  effectParams: Record<string, unknown>,
  warnings: string[],
  skipFoldedKeys?: Record<string, boolean>,
): void {
  var props = comp.properties;
  if (!props || typeof props.numItems !== "number") {
    return;
  }
  for (var key in effectParams) {
    if (!Object.prototype.hasOwnProperty.call(effectParams, key)) {
      continue;
    }
    var targetFolded = foldString(key);
    if (skipFoldedKeys && skipFoldedKeys[targetFolded]) {
      continue;
    }
    var applied = false;
    for (var i = 0; i < props.numItems; i += 1) {
      var prop = props[i];
      if (prop && foldString(prop.displayName) === targetFolded) {
        prop.setValue(effectParams[key], true);
        applied = true;
        break;
      }
    }
    if (!applied) {
      warnings.push("Effect parameter not found: " + key);
    }
  }
}

export function handleApplyEffectOrTransition(
  params: Record<string, unknown>,
): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var kind = params.kind === "transition" ? "transition" : "effect";
  var action = params.action === "remove" ? "remove" : "apply";
  var mediaType = params.mediaType === "audio" ? "audio" : "video";
  var trackIndex = typeof params.trackIndex === "number" ? Math.floor(params.trackIndex) : 0;
  var name = typeof params.name === "string" ? params.name : "";
  var warnings: string[] = [];

  if (kind === "effect") {
    if (action === "remove") {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Premiere Pro ExtendScript has no API to remove an applied effect; restore a checkpoint sequence or undo instead",
      );
    }

    var resolved = resolveClipTarget(seq, {
      mediaType: mediaType,
      trackIndex: trackIndex,
      clipIndex: params.clipIndex,
      startTicks: params.startTicks,
    });
    var domClip = resolved.clip;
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

    var beforeCount = domClip.components ? domClip.components.numItems : 0;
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

    var afterCount = domClip.components ? domClip.components.numItems : 0;
    var verified = afterCount > beforeCount;

    if (verified && domClip.components && afterCount > 0) {
      var addedComp = domClip.components[afterCount - 1];
      if (addedComp) {
        var extraParams =
          params.params && typeof params.params === "object"
            ? (params.params as Record<string, unknown>)
            : null;
        var appliedByLumetri: Record<string, boolean> = {};
        if (typeof params.lumetriLutPath === "string" && params.lumetriLutPath.length > 0) {
          appliedByLumetri = applyLumetriProperties(addedComp, params.lumetriLutPath, extraParams);
        }
        if (extraParams) {
          applyEffectComponentParams(addedComp, extraParams, warnings, appliedByLumetri);
        }
      }
    }

    return {
      sequenceId: String(seq.sequenceID || ""),
      kind: "effect",
      action: "apply",
      name: name,
      verified: verified,
      componentCountBefore: beforeCount,
      componentCountAfter: afterCount,
      warnings: warnings,
    };
  }

  // kind === "transition"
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
    var removed = false;
    for (var ti = transitions.numItems - 1; ti >= 0; ti -= 1) {
      var tr = transitions[ti];
      if (!tr) {
        continue;
      }
      var trName = String(tr.name || tr.displayName || "");
      var ticksMatch =
        typeof params.startTicks !== "string" ||
        params.startTicks.length === 0 ||
        (tr.start && readTimeTicks(tr.start) === params.startTicks);
      if (ticksMatch && (foldString(trName) === targetFolded || targetFolded.length === 0)) {
        tr.remove(false, false);
        removed = true;
        break;
      }
    }
    if (!removed) {
      throw makeHostError("ERR_HOST_EXECUTION", "Transition not found to remove: " + name);
    }
    var trAfter = transitions.numItems;
    return {
      sequenceId: String(seq.sequenceID || ""),
      kind: "transition",
      action: "remove",
      name: name,
      verified: trAfter < trBefore,
      warnings: warnings,
    };
  }

  // transition apply
  var resolvedTrClip = resolveClipTarget(seq, {
    mediaType: mediaType,
    trackIndex: trackIndex,
    clipIndex: typeof params.clipIndex === "number" ? params.clipIndex : 0,
    startTicks: params.startTicks,
  });
  var trStartTicks = readTimeTicks(resolvedTrClip.clip.start);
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
  qeClipTr.addTransition(trObj, true);
  var trCountAfter = domTrack.transitions ? domTrack.transitions.numItems : 0;

  return {
    sequenceId: String(seq.sequenceID || ""),
    kind: "transition",
    action: "apply",
    name: name,
    verified: trCountAfter > trCountBefore,
    warnings: warnings,
  };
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
