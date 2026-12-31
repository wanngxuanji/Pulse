/* eslint-disable no-var */
import { cloneSequenceAndFind } from "./checkpoint";
import { planAndExecuteRippleDelete } from "./ripple-planner";
import {
  findProjectItemByMediaPath,
  findProjectItemByNodeId,
  getTrack,
  getTrackCollection,
  isArray,
  requireProject,
  resolveClipTarget,
  resolveSequence,
  summarizeProjectItem,
  summarizeSequence,
  summarizeTrackClip,
} from "./introspect";
import {
  attachCommitReceipt,
  createTimeFromSeconds,
  findQeSequence,
  makeHostError,
  parseTimebaseTicks,
  readTimeSeconds,
  readTimeTicks,
  readUndoStackIndex,
  secondsToTicksString,
  secondsToTimecode,
  writeClipSpan,
} from "./ticks";

function hasUnsupportedSubtitleExt(filePath: string): boolean {
  var lower = filePath.toLowerCase();
  return (
    (lower.length >= 4 && lower.slice(lower.length - 4) === ".ass") ||
    (lower.length >= 4 && lower.slice(lower.length - 4) === ".ssa")
  );
}

function resolveOrCreateBin(root: PremiereProjectItem, binPath: string): PremiereProjectItem {
  var cleaned = binPath.replace(/\\/g, "/");
  var parts = cleaned.split("/");
  var current = root;

  for (var i = 0; i < parts.length; i += 1) {
    var segment = parts[i];
    if (!segment || segment.length === 0) {
      continue;
    }
    var found: PremiereProjectItem | null = null;
    if (current.children && typeof current.children.numItems === "number") {
      for (var c = 0; c < current.children.numItems; c += 1) {
        var child = current.children[c];
        if (child && child.type === 2 && child.name === segment) {
          found = child;
          break;
        }
      }
    }
    if (found) {
      current = found;
    } else if (typeof current.createBin === "function") {
      current = current.createBin(segment);
    } else {
      throw makeHostError("ERR_HOST_EXECUTION", "Cannot create bin: " + segment);
    }
  }
  return current;
}

export function handleImportMedia(params: Record<string, unknown>): Record<string, unknown> {
  var project = requireProject();
  if (!isArray(params.files) || params.files.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "files must be a non-empty array of file paths");
  }

  var files: string[] = [];
  for (var i = 0; i < params.files.length; i += 1) {
    var f = params.files[i];
    if (typeof f !== "string" || f.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "Every file path must be a non-empty string");
    }
    if (hasUnsupportedSubtitleExt(f)) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Premiere Pro cannot import .ass/.ssa subtitle files: " + f,
      );
    }
    files.push(f);
  }

  var targetBinPath =
    typeof params.targetBinPath === "string" && params.targetBinPath.length > 0
      ? params.targetBinPath
      : null;
  var targetBin =
    targetBinPath !== null ? resolveOrCreateBin(project.rootItem, targetBinPath) : project.rootItem;

  var warnings: string[] = [];
  var toImport: string[] = [];
  var reused: PremiereProjectItem[] = [];

  for (var j = 0; j < files.length; j += 1) {
    var filePath = files[j]!;
    var existing = findProjectItemByMediaPath(project.rootItem, filePath);
    if (existing) {
      reused.push(existing);
      warnings.push("Reused already-imported media: " + filePath);
    } else {
      toImport.push(filePath);
    }
  }

  if (toImport.length > 0) {
    var ok = project.importFiles(toImport, true, targetBin, false);
    if (!ok) {
      throw makeHostError("ERR_HOST_EXECUTION", "app.project.importFiles returned false");
    }
  }

  var importedSummaries: Array<Record<string, unknown>> = [];
  for (var r = 0; r < reused.length; r += 1) {
    importedSummaries.push(summarizeProjectItem(reused[r]!, targetBinPath || "/"));
  }
  for (var k = 0; k < toImport.length; k += 1) {
    var found = findProjectItemByMediaPath(project.rootItem, toImport[k]!);
    if (found) {
      importedSummaries.push(summarizeProjectItem(found, targetBinPath || "/"));
    } else {
      warnings.push("Imported file could not be read back immediately: " + toImport[k]!);
    }
  }

  return {
    imported: importedSummaries,
    targetBinPath: targetBinPath,
    warnings: warnings,
  };
}

function clearSequenceContents(seq: PremiereSequence): void {
  var vCount = seq.videoTracks ? seq.videoTracks.numTracks : 0;
  for (var v = 0; v < vCount; v += 1) {
    var vt = seq.videoTracks[v];
    if (vt && vt.clips) {
      for (var vc = vt.clips.numItems - 1; vc >= 0; vc -= 1) {
        var vClip = vt.clips[vc];
        if (vClip && typeof vClip.remove === "function") {
          vClip.remove(false, false);
        }
      }
    }
  }
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
  for (var a = 0; a < aCount; a += 1) {
    var at = seq.audioTracks[a];
    if (at && at.clips) {
      for (var ac = at.clips.numItems - 1; ac >= 0; ac -= 1) {
        var aClip = at.clips[ac];
        if (aClip && typeof aClip.remove === "function") {
          aClip.remove(false, false);
        }
      }
    }
  }
}

export function handleCreateSequence(params: Record<string, unknown>): Record<string, unknown> {
  var project = requireProject();
  var name = typeof params.name === "string" ? params.name : "";
  var mode = typeof params.mode === "string" ? params.mode : "";
  if (name.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "Sequence name must be non-empty");
  }

  var created: PremiereSequence | null = null;
  if (mode === "preset") {
    var presetPath = typeof params.presetPath === "string" ? params.presetPath : "";
    if (presetPath.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "presetPath is required when mode is 'preset'");
    }
    var presetFile = new File(presetPath);
    if (!presetFile.exists) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "Sequence preset file does not exist: " + presetPath,
      );
    }
    created = project.newSequence(name, presetPath);
    if (!created) {
      throw makeHostError("ERR_HOST_EXECUTION", "project.newSequence returned null");
    }
  } else if (mode === "from_clips") {
    if (!isArray(params.clipNodeIds) || params.clipNodeIds.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "clipNodeIds is required for mode 'from_clips'");
    }
    var items: PremiereProjectItem[] = [];
    for (var i = 0; i < params.clipNodeIds.length; i += 1) {
      var nodeId = String(params.clipNodeIds[i] || "");
      var item = findProjectItemByNodeId(project.rootItem, nodeId);
      if (!item) {
        throw makeHostError("ERR_HOST_EXECUTION", "ProjectItem not found: " + nodeId);
      }
      items.push(item);
    }
    created = project.createNewSequenceFromClips(name, items, project.rootItem);
    if (!created) {
      throw makeHostError("ERR_HOST_EXECUTION", "createNewSequenceFromClips returned null");
    }
  } else if (mode === "clone") {
    var source = resolveSequence(params.sourceSequenceId);
    created = cloneSequenceAndFind(source);
    created.name = name;
    if (params.clearContents === true) {
      clearSequenceContents(created);
    }
    if (typeof project.openSequence === "function" && created.sequenceID) {
      project.openSequence(created.sequenceID);
    }
  } else {
    throw makeHostError("ERR_INVALID_PARAMS", "Unsupported create_sequence mode: " + mode);
  }

  return {
    sequence: summarizeSequence(created),
    mode: mode,
  };
}

export function handleManageTracks(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var action = typeof params.action === "string" ? params.action : "";
  var mediaType = params.mediaType === "audio" ? "audio" : "video";
  var collection = getTrackCollection(seq, mediaType);
  var prevCount = collection.numTracks;

  if (action === "add") {
    var count =
      typeof params.count === "number" && params.count >= 1 ? Math.floor(params.count) : 1;
    var insertAt =
      typeof params.trackIndex === "number" ? Math.floor(params.trackIndex) : prevCount;
    var usedQeFallback = false;
    var addUndoBefore = readUndoStackIndex();

    for (var i = 0; i < count; i += 1) {
      var beforeStep = collection.numTracks;
      var domAttempted = false;
      try {
        if (mediaType === "video" && typeof seq.insertVideoTrackAt === "function") {
          domAttempted = true;
          seq.insertVideoTrackAt(insertAt + i);
        } else if (mediaType === "audio" && typeof seq.insertAudioTrackAt === "function") {
          domAttempted = true;
          seq.insertAudioTrackAt(insertAt + i);
        }
      } catch (domErr) {
        void domErr;
      }

      if (!domAttempted || collection.numTracks <= beforeStep) {
        usedQeFallback = true;
        var qeSeq = findQeSequence(seq);
        if (typeof qeSeq.addTracks !== "function") {
          throw makeHostError("ERR_HOST_EXECUTION", "QE addTracks() is not available");
        }
        if (mediaType === "video") {
          qeSeq.addTracks(1, beforeStep, 0);
        } else {
          qeSeq.addTracks(0, 0, 1, 1, beforeStep);
        }
      }
    }
    var addUndoAfter = readUndoStackIndex();

    var afterAddCount = collection.numTracks;
    if (afterAddCount <= prevCount) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Track count did not increase after add (" +
          String(prevCount) +
          " -> " +
          String(afterAddCount) +
          ")",
      );
    }

    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: "add",
        mediaType: mediaType,
        previousTrackCount: prevCount,
        currentTrackCount: afterAddCount,
        usedQeFallback: usedQeFallback,
      },
      true,
      addUndoBefore,
      addUndoAfter,
    );
  }

  if (action === "delete") {
    if (typeof params.trackIndex !== "number") {
      throw makeHostError("ERR_INVALID_PARAMS", "trackIndex is required for track delete");
    }
    var delIdx = Math.floor(params.trackIndex);
    var targetTrack = getTrack(seq, mediaType, delIdx);
    if (targetTrack.clips && targetTrack.clips.numItems > 0) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Refusing to delete non-empty " +
          mediaType +
          " track " +
          String(delIdx) +
          " (" +
          String(targetTrack.clips.numItems) +
          " clips present)",
      );
    }

    var qeSeqDel = findQeSequence(seq);
    var delUndoBefore = readUndoStackIndex();
    if (mediaType === "video") {
      if (typeof qeSeqDel.removeVideoTrack !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "QE removeVideoTrack() is not available");
      }
      qeSeqDel.removeVideoTrack(delIdx);
    } else {
      if (typeof qeSeqDel.removeAudioTrack !== "function") {
        throw makeHostError("ERR_HOST_EXECUTION", "QE removeAudioTrack() is not available");
      }
      qeSeqDel.removeAudioTrack(delIdx);
    }
    var delUndoAfter = readUndoStackIndex();

    var afterDelCount = collection.numTracks;
    if (afterDelCount >= prevCount) {
      throw makeHostError("ERR_HOST_EXECUTION", "Track count did not decrease after delete");
    }

    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: "delete",
        mediaType: mediaType,
        previousTrackCount: prevCount,
        currentTrackCount: afterDelCount,
        trackIndex: delIdx,
        usedQeFallback: true,
      },
      true,
      delUndoBefore,
      delUndoAfter,
    );
  }

  if (action === "set_state") {
    if (typeof params.trackIndex !== "number") {
      throw makeHostError("ERR_INVALID_PARAMS", "trackIndex is required for set_state");
    }
    var stateIdx = Math.floor(params.trackIndex);
    var track = getTrack(seq, mediaType, stateIdx);
    var stateUndoBefore = readUndoStackIndex();
    if (typeof params.muted === "boolean") {
      track.setMute(params.muted ? 1 : 0);
    }
    if (typeof params.locked === "boolean") {
      track.setLocked(params.locked ? 1 : 0);
    }
    var stateUndoAfter = readUndoStackIndex();
    var actualMuted = Boolean(track.isMuted());
    var actualLocked = Boolean(track.isLocked());
    var stateVerified = true;
    if (typeof params.muted === "boolean" && actualMuted !== params.muted) {
      stateVerified = false;
    }
    if (typeof params.locked === "boolean" && actualLocked !== params.locked) {
      stateVerified = false;
    }
    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: "set_state",
        mediaType: mediaType,
        previousTrackCount: prevCount,
        currentTrackCount: collection.numTracks,
        trackIndex: stateIdx,
        muted: actualMuted,
        locked: actualLocked,
      },
      stateVerified,
      stateUndoBefore,
      stateUndoAfter,
    );
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported manage_tracks action: " + action);
}

function snapshotAudioClips(seq: PremiereSequence): Record<string, number> {
  var counts: Record<string, number> = {};
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
  for (var a = 0; a < aCount; a += 1) {
    var at = seq.audioTracks[a];
    counts[String(a)] = at && at.clips ? at.clips.numItems : 0;
  }
  return counts;
}

function cleanupNewLinkedAudio(
  seq: PremiereSequence,
  beforeCounts: Record<string, number>,
  expectedTicks: string,
): boolean {
  var removed = false;
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
  for (var a = 0; a < aCount; a += 1) {
    var at = seq.audioTracks[a];
    if (!at || !at.clips) {
      continue;
    }
    var prev = beforeCounts[String(a)] || 0;
    if (at.clips.numItems > prev) {
      for (var c = at.clips.numItems - 1; c >= 0; c -= 1) {
        var clip = at.clips[c];
        if (clip && readTimeTicks(clip.start) === expectedTicks) {
          clip.remove(false, false);
          removed = true;
          break;
        }
      }
    }
  }
  return removed;
}

export function handlePlaceClips(params: Record<string, unknown>): Record<string, unknown> {
  var project = requireProject();
  var seq = resolveSequence(params.sequenceId);
  var mode = params.mode === "insert" ? "insert" : "overwrite";
  var frameTicks = parseTimebaseTicks(seq.timebase);

  if (!isArray(params.items) || params.items.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "items must be a non-empty array");
  }

  var placed: Array<Record<string, unknown>> = [];
  var warnings: string[] = [];
  var attemptedCount = 0;
  var placeUndoBefore = readUndoStackIndex();

  for (var i = 0; i < params.items.length; i += 1) {
    var entry = params.items[i] as Record<string, unknown> | undefined;
    if (!entry) {
      continue;
    }
    attemptedCount += 1;
    var nodeId = String(entry.projectItemNodeId || "");
    var mediaType = entry.mediaType === "audio" ? "audio" : "video";
    var trackIndex = typeof entry.trackIndex === "number" ? Math.floor(entry.trackIndex) : 0;
    var timeSec = typeof entry.timeSec === "number" ? entry.timeSec : 0;
    var linkAudio = entry.linkAudio !== false;

    var projectItem = findProjectItemByNodeId(project.rootItem, nodeId);
    if (!projectItem) {
      throw makeHostError("ERR_HOST_EXECUTION", "ProjectItem not found: " + nodeId);
    }

    if (typeof entry.sourceInSec === "number" && typeof projectItem.setInPoint === "function") {
      projectItem.setInPoint(secondsToTicksString(entry.sourceInSec, frameTicks), 4);
    }
    if (typeof entry.sourceOutSec === "number" && typeof projectItem.setOutPoint === "function") {
      projectItem.setOutPoint(secondsToTicksString(entry.sourceOutSec, frameTicks), 4);
    }

    var track = getTrack(seq, mediaType, trackIndex);
    var beforeAudio = mediaType === "video" && !linkAudio ? snapshotAudioClips(seq) : null;
    var timeObj = createTimeFromSeconds(timeSec, frameTicks);
    var expectedTicks = readTimeTicks(timeObj);

    if (mode === "insert") {
      track.insertClip(projectItem, timeObj);
    } else {
      track.overwriteClip(projectItem, timeObj);
    }

    var linkedAudioRemoved = false;
    if (beforeAudio !== null) {
      linkedAudioRemoved = cleanupNewLinkedAudio(seq, beforeAudio, expectedTicks);
    }

    var matchedClip: PremiereTrackItem | null = null;
    var clipCount = track.clips ? track.clips.numItems : 0;
    for (var c = clipCount - 1; c >= 0; c -= 1) {
      var cand = track.clips[c];
      if (cand && readTimeTicks(cand.start) === expectedTicks) {
        matchedClip = cand;
        break;
      }
    }
    if (!matchedClip && clipCount > 0) {
      matchedClip = track.clips[clipCount - 1] || null;
      warnings.push("Clip " + String(i) + " matched by last track item fallback");
    }
    if (!matchedClip) {
      throw makeHostError("ERR_HOST_EXECUTION", "Placed clip could not be verified on track");
    }

    var placedEntry: Record<string, unknown> = {
      index: i,
      projectItemNodeId: nodeId,
      mediaType: mediaType,
      trackIndex: trackIndex,
      startSec: readTimeSeconds(matchedClip.start),
      endSec: readTimeSeconds(matchedClip.end),
      startTicks: readTimeTicks(matchedClip.start),
      endTicks: readTimeTicks(matchedClip.end),
    };
    if (mediaType === "video" && !linkAudio) {
      placedEntry.linkedAudioRemoved = linkedAudioRemoved;
    }
    placed.push(placedEntry);
  }

  var placeUndoAfter = readUndoStackIndex();
  var placeVerified = attemptedCount > 0 && placed.length === attemptedCount;

  return attachCommitReceipt(
    {
      sequenceId: String(seq.sequenceID || ""),
      mode: mode,
      placed: placed,
      warnings: warnings,
    },
    placeVerified,
    placeUndoBefore,
    placeUndoAfter,
  );
}

export function handleEditClips(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var action = typeof params.action === "string" ? params.action : "";
  var target = params.target as Record<string, unknown> | undefined;
  if (!target || typeof target !== "object") {
    throw makeHostError("ERR_INVALID_PARAMS", "target is required for edit_clips");
  }

  var resolved = resolveClipTarget(seq, target);
  var clip = resolved.clip;
  var track = resolved.track;
  var frameTicks = parseTimebaseTicks(seq.timebase);
  var warnings: string[] = [];

  if (action === "trim" || action === "move") {
    var origStart = readTimeSeconds(clip.start);
    var origEnd = readTimeSeconds(clip.end);
    var origDuration = origEnd > origStart ? origEnd - origStart : 0;

    var wantedStart = typeof params.startSec === "number" ? params.startSec : origStart;
    var wantedEnd: number;
    if (typeof params.endSec === "number") {
      wantedEnd = params.endSec;
    } else if (action === "move") {
      wantedEnd = wantedStart + origDuration;
    } else {
      wantedEnd = origEnd;
    }

    var editUndoBefore = readUndoStackIndex();
    if (wantedStart !== origStart || wantedEnd !== origEnd) {
      writeClipSpan(clip, wantedStart, wantedEnd, frameTicks);
    }

    if (typeof params.inPointSec === "number") {
      clip.inPoint = createTimeFromSeconds(params.inPointSec, frameTicks);
    }
    if (typeof params.outPointSec === "number") {
      clip.outPoint = createTimeFromSeconds(params.outPointSec, frameTicks);
    }
    var editUndoAfter = readUndoStackIndex();

    var actualStart = readTimeSeconds(clip.start);
    var actualEnd = readTimeSeconds(clip.end);
    var frameTol = 1 / 12 + 0.001;
    var verified =
      Math.abs(actualStart - wantedStart) <= frameTol &&
      Math.abs(actualEnd - wantedEnd) <= frameTol;

    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: action,
        verified: verified,
        clip: summarizeTrackClip(clip, resolved.clipIndex, true),
        warnings: warnings,
      },
      verified,
      editUndoBefore,
      editUndoAfter,
    );
  }

  if (action === "set_enabled") {
    var enabled = Boolean(params.enabled);
    var enUndoBefore = readUndoStackIndex();
    clip.disabled = !enabled;
    var enUndoAfter = readUndoStackIndex();
    var verifiedEnabled = Boolean(clip.disabled) === !enabled;
    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: "set_enabled",
        verified: verifiedEnabled,
        clip: summarizeTrackClip(clip, resolved.clipIndex, true),
        warnings: warnings,
      },
      verifiedEnabled,
      enUndoBefore,
      enUndoAfter,
    );
  }

  if (action === "remove") {
    if (params.ripple) {
      return planAndExecuteRippleDelete(seq, resolved, Boolean(params.alignToVideo));
    }
    var beforeCount = track.clips ? track.clips.numItems : 0;
    var rmUndoBefore = readUndoStackIndex();
    clip.remove(false, Boolean(params.alignToVideo));
    var rmUndoAfter = readUndoStackIndex();
    var afterCount = track.clips ? track.clips.numItems : 0;
    var verifiedRemove = afterCount < beforeCount;
    if (!verifiedRemove) {
      warnings.push(
        "DOM clip count did not decrease after clip.remove() (" +
          String(beforeCount) +
          " -> " +
          String(afterCount) +
          ")",
      );
    }
    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: "remove",
        verified: verifiedRemove,
        clip: null,
        warnings: warnings,
      },
      verifiedRemove,
      rmUndoBefore,
      rmUndoAfter,
    );
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported edit_clips action: " + action);
}

export function handleRazorTimeline(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var timeSec = typeof params.timeSec === "number" ? params.timeSec : 0;
  var tc = secondsToTimecode(timeSec, seq.timebase);
  var qeSeq = findQeSequence(seq);

  var targets: Array<{ mediaType: string; trackIndex: number }> = [];
  if (isArray(params.tracks) && params.tracks.length > 0) {
    for (var i = 0; i < params.tracks.length; i += 1) {
      var ref = params.tracks[i] as Record<string, unknown> | undefined;
      if (ref) {
        targets.push({
          mediaType: ref.mediaType === "audio" ? "audio" : "video",
          trackIndex: typeof ref.trackIndex === "number" ? Math.floor(ref.trackIndex) : 0,
        });
      }
    }
  } else {
    var vCount = seq.videoTracks ? seq.videoTracks.numTracks : 0;
    for (var v = 0; v < vCount; v += 1) {
      targets.push({ mediaType: "video", trackIndex: v });
    }
    var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
    for (var a = 0; a < aCount; a += 1) {
      targets.push({ mediaType: "audio", trackIndex: a });
    }
  }

  var tracksSplit: Array<Record<string, unknown>> = [];
  var clipsCreated = 0;

  for (var t = 0; t < targets.length; t += 1) {
    var target = targets[t]!;
    var domTrack = getTrack(seq, target.mediaType, target.trackIndex);
    var beforeClips = domTrack.clips ? domTrack.clips.numItems : 0;
    var qeTrack =
      target.mediaType === "audio"
        ? qeSeq.getAudioTrackAt(target.trackIndex)
        : qeSeq.getVideoTrackAt(target.trackIndex);

    if (!qeTrack || typeof qeTrack.razor !== "function") {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "QE track razor() unavailable for " +
          target.mediaType +
          " track " +
          String(target.trackIndex),
      );
    }

    qeTrack.razor(tc);
    var afterClips = domTrack.clips ? domTrack.clips.numItems : 0;
    if (afterClips > beforeClips) {
      clipsCreated += afterClips - beforeClips;
      tracksSplit.push({
        mediaType: target.mediaType,
        trackIndex: target.trackIndex,
      });
    }
  }

  return {
    sequenceId: String(seq.sequenceID || ""),
    timeSec: timeSec,
    timecode: tc,
    tracksSplit: tracksSplit,
    clipsCreated: clipsCreated,
  };
}

function findComponentParam(
  clip: PremiereTrackItem,
  componentNames: string[],
  paramNames: string[],
): PremiereComponentParam | null {
  if (!clip.components || typeof clip.components.numItems !== "number") {
    return null;
  }
  for (var c = 0; c < clip.components.numItems; c += 1) {
    var comp = clip.components[c];
    if (!comp || !comp.properties) {
      continue;
    }
    var compName = String(comp.displayName || "").toLowerCase();
    var compMatch = false;
    for (var cn = 0; cn < componentNames.length; cn += 1) {
      if (compName === componentNames[cn]!.toLowerCase()) {
        compMatch = true;
        break;
      }
    }
    if (!compMatch) {
      continue;
    }
    for (var p = 0; p < comp.properties.numItems; p += 1) {
      var prop = comp.properties[p];
      if (!prop) {
        continue;
      }
      var propName = String(prop.displayName || "").toLowerCase();
      for (var pn = 0; pn < paramNames.length; pn += 1) {
        if (propName === paramNames[pn]!.toLowerCase()) {
          return prop;
        }
      }
    }
  }
  return null;
}

function resolveMotionProperty(
  clip: PremiereTrackItem,
  propKey: string,
): PremiereComponentParam | null {
  if (propKey === "position") {
    return findComponentParam(clip, ["Motion"], ["Position"]);
  }
  if (propKey === "anchorPoint") {
    return findComponentParam(clip, ["Motion"], ["Anchor Point"]);
  }
  if (propKey === "scale") {
    return findComponentParam(clip, ["Motion"], ["Scale"]);
  }
  if (propKey === "scaleWidth") {
    return findComponentParam(clip, ["Motion"], ["Scale Width"]);
  }
  if (propKey === "uniformScale") {
    return findComponentParam(clip, ["Motion"], ["Uniform Scale"]);
  }
  if (propKey === "rotation") {
    return findComponentParam(clip, ["Motion"], ["Rotation"]);
  }
  if (propKey === "opacity") {
    return findComponentParam(clip, ["Opacity"], ["Opacity"]);
  }
  if (propKey === "volumeDb") {
    return findComponentParam(clip, ["Volume"], ["Level"]);
  }
  return null;
}

export function dbToPremiereLinearVolume(db: number): number {
  if (!isFinite(db) || db <= -96) {
    return 0;
  }
  return Math.max(0, Math.min(1, 0.17782794 * Math.pow(10, db / 20)));
}

function normalizeMotionValue(
  propKey: string,
  value: unknown,
  frameW: number,
  frameH: number,
): unknown {
  if (
    (propKey === "position" || propKey === "anchorPoint") &&
    isArray(value) &&
    value.length >= 2
  ) {
    var x = Number(value[0]);
    var y = Number(value[1]);
    return [x / frameW, y / frameH];
  }
  if (propKey === "volumeDb") {
    return dbToPremiereLinearVolume(Number(value));
  }
  return value;
}

function arrayContains(arr: string[], target: string): boolean {
  for (var i = 0; i < arr.length; i += 1) {
    if (arr[i] === target) {
      return true;
    }
  }
  return false;
}

function mapInterpolationCode(mode: unknown): number {
  if (mode === "hold") {
    return 4;
  }
  if (mode === "bezier") {
    return 5;
  }
  return 0;
}

export function handleSetClipMotion(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var frameW =
    typeof seq.frameSizeHorizontal === "number" && seq.frameSizeHorizontal > 0
      ? seq.frameSizeHorizontal
      : 1920;
  var frameH =
    typeof seq.frameSizeVertical === "number" && seq.frameSizeVertical > 0
      ? seq.frameSizeVertical
      : 1080;

  if (!isArray(params.items) || params.items.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "items must be a non-empty array");
  }

  var staticKeys = [
    "position",
    "anchorPoint",
    "uniformScale",
    "scale",
    "scaleWidth",
    "rotation",
    "opacity",
    "volumeDb",
  ];

  var updated: Array<Record<string, unknown>> = [];
  var warnings: string[] = [];

  for (var i = 0; i < params.items.length; i += 1) {
    var item = params.items[i] as Record<string, unknown> | undefined;
    if (!item || !item.target || typeof item.target !== "object") {
      throw makeHostError("ERR_INVALID_PARAMS", "Motion item missing target at index " + String(i));
    }

    var resolved = resolveClipTarget(seq, item.target as Record<string, unknown>);
    var clip = resolved.clip;
    var updatedProps: string[] = [];
    var keyframesSet = 0;

    for (var s = 0; s < staticKeys.length; s += 1) {
      var key = staticKeys[s]!;
      if (typeof item[key] === "undefined") {
        continue;
      }
      var prop = resolveMotionProperty(clip, key);
      if (!prop) {
        warnings.push(
          "Property '" + key + "' not found on clip index " + String(resolved.clipIndex),
        );
        continue;
      }
      var normalizedVal = normalizeMotionValue(key, item[key], frameW, frameH);
      prop.setValue(normalizedVal, true);
      updatedProps.push(key);
    }

    if (isArray(item.keyframes)) {
      var clipInSec = readTimeSeconds(clip.inPoint);
      for (var k = 0; k < item.keyframes.length; k += 1) {
        var kf = item.keyframes[k] as Record<string, unknown> | undefined;
        if (!kf) {
          continue;
        }
        var kfPropKey = String(kf.property || "");
        var kfProp = resolveMotionProperty(clip, kfPropKey);
        if (!kfProp) {
          warnings.push("Keyframe property '" + kfPropKey + "' not found on clip");
          continue;
        }
        if (typeof kfProp.isTimeVarying === "function" && !kfProp.isTimeVarying()) {
          if (typeof kfProp.setTimeVarying === "function") {
            kfProp.setTimeVarying(true);
          }
        }
        var offsetSec = typeof kf.timeOffsetSec === "number" ? kf.timeOffsetSec : 0;
        var sourceTimeSec = clipInSec + offsetSec;
        var kfValue = normalizeMotionValue(kfPropKey, kf.value, frameW, frameH);

        if (typeof kfProp.addKey === "function") {
          kfProp.addKey(sourceTimeSec);
        }
        if (typeof kfProp.setValueAtKey === "function") {
          kfProp.setValueAtKey(sourceTimeSec, kfValue, true);
        }
        if (typeof kfProp.setInterpolationTypeAtKey === "function") {
          kfProp.setInterpolationTypeAtKey(
            sourceTimeSec,
            mapInterpolationCode(kf.interpolation),
            true,
          );
        }
        keyframesSet += 1;
        if (!arrayContains(updatedProps, kfPropKey)) {
          updatedProps.push(kfPropKey);
        }
      }
    }

    updated.push({
      index: i,
      mediaType: resolved.mediaType,
      trackIndex: resolved.trackIndex,
      updatedProperties: updatedProps,
      keyframesSet: keyframesSet,
    });
  }

  return {
    sequenceId: String(seq.sequenceID || ""),
    updated: updated,
    warnings: warnings,
  };
}
