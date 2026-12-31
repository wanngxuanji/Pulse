/* eslint-disable no-var */
import { handleInspectClipEffects } from "./effects";
import {
  makeHostError,
  parseTimebaseTicks,
  readTimeSeconds,
  readTimeTicks,
  secondsToTimecode,
  ticksToSeconds,
  timebaseToFrameRate,
  tryEnableQe,
} from "./ticks";

export function isArray(value: unknown): value is unknown[] {
  return Object.prototype.toString.call(value) === "[object Array]";
}

export function trimHostString(value: string): string {
  return String(value || "").replace(/^\s+|\s+$/g, "");
}

export function foldHostString(value: string): string {
  var lower = trimHostString(value).toLowerCase();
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

function startsWithString(value: string, prefix: string): boolean {
  return value.length >= prefix.length && value.slice(0, prefix.length) === prefix;
}

function isSingleIntrinsicLabel(rawLabel: string): boolean {
  var folded = foldHostString(rawLabel);
  if (folded.length === 0) {
    return false;
  }
  if (
    folded === "motion" ||
    folded === "opacity" ||
    folded === "time remapping" ||
    folded === "volume" ||
    folded === "channel volume" ||
    folded === "panner" ||
    folded === "audio panner" ||
    folded === "audio balance" ||
    folded === "internal audio balance" ||
    folded === "internal audio panner" ||
    folded === "ae.adbe motion" ||
    folded === "ae.adbe opacity" ||
    folded === "ae.adbe time remapping" ||
    folded === "ae.adbe volume" ||
    folded === "adbe audio volume" ||
    folded === "adbe audio panner" ||
    folded === "adbe audio channel volume"
  ) {
    return true;
  }
  if (
    startsWithString(folded, "internal volume") ||
    startsWithString(folded, "internal channel volume")
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true only for true Premiere Pro intrinsic video/audio components.
 * Deliberately allows real removable "Internal " audio effects such as
 * "Internal Highpass", "Internal Parametric EQ", and "Internal Parameteric EQ".
 */
export function isIntrinsicComponentName(displayName: string, matchName?: string): boolean {
  if (isSingleIntrinsicLabel(displayName)) {
    return true;
  }
  if (typeof matchName === "string" && isSingleIntrinsicLabel(matchName)) {
    return true;
  }
  return false;
}

function isVolumeComponentLabel(rawLabel: string): boolean {
  var folded = foldHostString(rawLabel);
  if (
    folded === "volume" ||
    folded === "ae.adbe volume" ||
    folded === "adbe audio volume" ||
    startsWithString(folded, "internal volume")
  ) {
    return true;
  }
  return false;
}

/**
 * Tags inspected Premiere clip effect parameters with their value scale.
 * - Volume > Level -> "linear_db_unity_0_1778"
 * - Non-intrinsic audio effect params -> "normalized_0_1"
 * - Other intrinsic audio params -> "native"
 */
export function classifyClipEffectParamValueScale(
  mediaType: string,
  compDisplayName: string,
  compMatchName: string,
  propDisplayName: string,
): string | undefined {
  var propFolded = foldHostString(propDisplayName);
  var isVolume = isVolumeComponentLabel(compDisplayName) || isVolumeComponentLabel(compMatchName);
  if (isVolume && propFolded === "level") {
    return "linear_db_unity_0_1778";
  }
  if (mediaType === "audio") {
    if (!isIntrinsicComponentName(compDisplayName, compMatchName)) {
      return "normalized_0_1";
    }
    return "native";
  }
  return undefined;
}

export function requireProject(): PremiereProject {
  if (typeof app === "undefined" || !app || !app.project) {
    throw makeHostError("ERR_HOST_EXECUTION", "No active Premiere Pro project");
  }
  return app.project;
}

export function resolveSequence(sequenceId?: unknown): PremiereSequence {
  var project = requireProject();
  if (typeof sequenceId === "string" && sequenceId.length > 0) {
    var count = project.sequences ? project.sequences.numSequences : 0;
    for (var i = 0; i < count; i += 1) {
      var seq = project.sequences[i];
      if (seq && String(seq.sequenceID || "") === sequenceId) {
        return seq;
      }
    }
    throw makeHostError("ERR_HOST_EXECUTION", "Sequence not found: " + sequenceId);
  }
  if (project.activeSequence) {
    return project.activeSequence;
  }
  throw makeHostError("ERR_HOST_EXECUTION", "No active Premiere Pro sequence");
}

export function readUndoStackIndex(): number | null {
  var q = tryEnableQe();
  if (q && q.project && typeof q.project.undoStackIndex === "function") {
    try {
      var idx = q.project.undoStackIndex();
      if (typeof idx === "number" && isFinite(idx) && idx >= 0) {
        return Math.floor(idx);
      }
    } catch (err) {
      void err;
    }
  }
  return null;
}

export function summarizeSequence(seq: PremiereSequence): Record<string, unknown> {
  var timebaseNum = parseTimebaseTicks(seq.timebase);
  var timebaseStr = Math.round(timebaseNum).toFixed(0);
  var width =
    typeof seq.frameSizeHorizontal === "number" && seq.frameSizeHorizontal > 0
      ? Math.round(seq.frameSizeHorizontal)
      : 1920;
  var height =
    typeof seq.frameSizeVertical === "number" && seq.frameSizeVertical > 0
      ? Math.round(seq.frameSizeVertical)
      : 1080;
  var durationSec = ticksToSeconds(seq.end);
  var vCount = seq.videoTracks ? seq.videoTracks.numTracks : 0;
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;

  return {
    sequenceId: String(seq.sequenceID || "unknown"),
    name: String(seq.name || "Untitled"),
    width: width,
    height: height,
    frameRate: timebaseToFrameRate(timebaseNum),
    timebaseTicks: timebaseStr,
    durationSec: durationSec,
    videoTrackCount: vCount,
    audioTrackCount: aCount,
  };
}

export function mapProjectItemType(rawType: unknown): string {
  if (rawType === 1) {
    return "clip";
  }
  if (rawType === 2) {
    return "bin";
  }
  if (rawType === 3) {
    return "root";
  }
  if (rawType === 4) {
    return "file";
  }
  return "unknown";
}

export function summarizeProjectItem(
  item: PremiereProjectItem,
  binPath?: string,
): Record<string, unknown> {
  var mediaPath: string | null = null;
  if (typeof item.getMediaPath === "function") {
    try {
      var mp = item.getMediaPath();
      if (typeof mp === "string" && mp.length > 0) {
        mediaPath = mp;
      }
    } catch (err) {
      void err;
    }
  }

  var itemType = mapProjectItemType(item.type);
  var summary: Record<string, unknown> = {
    nodeId: String(item.nodeId || "unknown"),
    name: String(item.name || ""),
    type: itemType,
    mediaPath: mediaPath,
  };
  if (typeof binPath === "string" && binPath.length > 0) {
    summary.binPath = binPath;
  }
  if (item.children && typeof item.children.numItems === "number") {
    summary.childrenCount = item.children.numItems;
  }
  return summary;
}

export function findProjectItemByNodeId(
  root: PremiereProjectItem,
  nodeId: string,
): PremiereProjectItem | null {
  if (String(root.nodeId || "") === nodeId) {
    return root;
  }
  if (!root.children || typeof root.children.numItems !== "number") {
    return null;
  }
  for (var i = 0; i < root.children.numItems; i += 1) {
    var child = root.children[i];
    if (!child) {
      continue;
    }
    var found = findProjectItemByNodeId(child, nodeId);
    if (found) {
      return found;
    }
  }
  return null;
}

export function normalizePathForCompare(p: string): string {
  return String(p || "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

export function findProjectItemByMediaPath(
  root: PremiereProjectItem,
  mediaPath: string,
): PremiereProjectItem | null {
  var target = normalizePathForCompare(mediaPath);
  if (typeof root.getMediaPath === "function") {
    try {
      var mp = root.getMediaPath();
      if (typeof mp === "string" && mp.length > 0 && normalizePathForCompare(mp) === target) {
        return root;
      }
    } catch (err) {
      void err;
    }
  }
  if (!root.children || typeof root.children.numItems !== "number") {
    return null;
  }
  for (var i = 0; i < root.children.numItems; i += 1) {
    var child = root.children[i];
    if (!child) {
      continue;
    }
    var found = findProjectItemByMediaPath(child, mediaPath);
    if (found) {
      return found;
    }
  }
  return null;
}

export function getTrackCollection(
  seq: PremiereSequence,
  mediaType: string,
): PremiereTrackCollection {
  return mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
}

export function getTrack(
  seq: PremiereSequence,
  mediaType: string,
  trackIndex: number,
): PremiereTrack {
  var collection = getTrackCollection(seq, mediaType);
  if (trackIndex < 0 || trackIndex >= collection.numTracks) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      mediaType + " track index out of range: " + String(trackIndex),
    );
  }
  var track = collection[trackIndex];
  if (!track) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      mediaType + " track not found at index " + String(trackIndex),
    );
  }
  return track;
}

export interface ResolvedClip {
  track: PremiereTrack;
  clip: PremiereTrackItem;
  clipIndex: number;
  mediaType: string;
  trackIndex: number;
}

export function resolveClipTarget(
  seq: PremiereSequence,
  target: Record<string, unknown>,
): ResolvedClip {
  var mediaType = target.mediaType === "audio" ? "audio" : "video";
  var trackIndex = typeof target.trackIndex === "number" ? target.trackIndex : 0;
  var track = getTrack(seq, mediaType, trackIndex);
  var count = track.clips ? track.clips.numItems : 0;

  if (typeof target.startTicks === "string" && target.startTicks.length > 0) {
    for (var i = 0; i < count; i += 1) {
      var c = track.clips[i];
      if (c && readTimeTicks(c.start) === target.startTicks) {
        return {
          track: track,
          clip: c,
          clipIndex: i,
          mediaType: mediaType,
          trackIndex: trackIndex,
        };
      }
    }
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Clip not found at startTicks " +
        target.startTicks +
        " on " +
        mediaType +
        " track " +
        String(trackIndex),
    );
  }

  if (typeof target.clipIndex === "number") {
    if (target.clipIndex < 0 || target.clipIndex >= count) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Clip index out of range: " + String(target.clipIndex),
      );
    }
    var byIdx = track.clips[target.clipIndex];
    if (!byIdx) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Clip not found at index " + String(target.clipIndex),
      );
    }
    return {
      track: track,
      clip: byIdx,
      clipIndex: target.clipIndex,
      mediaType: mediaType,
      trackIndex: trackIndex,
    };
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Clip target must include clipIndex or startTicks");
}

export function summarizeTrackClip(
  clip: PremiereTrackItem,
  clipIndex: number,
  includeEffects: boolean,
): Record<string, unknown> {
  var nodeId: string | null = null;
  var mediaPath: string | null = null;
  if (clip.projectItem) {
    try {
      if (typeof clip.projectItem.nodeId === "string" && clip.projectItem.nodeId.length > 0) {
        nodeId = clip.projectItem.nodeId;
      }
    } catch (err) {
      void err;
    }
    if (typeof clip.projectItem.getMediaPath === "function") {
      try {
        var mp = clip.projectItem.getMediaPath();
        if (typeof mp === "string" && mp.length > 0) {
          mediaPath = mp;
        }
      } catch (err2) {
        void err2;
      }
    }
  }

  var effects: string[] = [];
  if (includeEffects && clip.components && typeof clip.components.numItems === "number") {
    for (var i = 0; i < clip.components.numItems; i += 1) {
      var comp = clip.components[i];
      if (comp && typeof comp.displayName === "string" && comp.displayName.length > 0) {
        effects.push(comp.displayName);
      }
    }
  }

  return {
    clipIndex: clipIndex,
    name: String(clip.name || ""),
    nodeId: nodeId,
    mediaPath: mediaPath,
    startSec: readTimeSeconds(clip.start),
    endSec: readTimeSeconds(clip.end),
    startTicks: readTimeTicks(clip.start),
    endTicks: readTimeTicks(clip.end),
    inPointSec: readTimeSeconds(clip.inPoint),
    outPointSec: readTimeSeconds(clip.outPoint),
    disabled: Boolean(clip.disabled),
    effects: effects,
  };
}

export function summarizeTrack(
  track: PremiereTrack,
  index: number,
  mediaType: string,
  includeEffects: boolean,
): Record<string, unknown> {
  var clips: Array<Record<string, unknown>> = [];
  var count = track.clips ? track.clips.numItems : 0;
  for (var i = 0; i < count; i += 1) {
    var clip = track.clips[i];
    if (clip) {
      clips.push(summarizeTrackClip(clip, i, includeEffects));
    }
  }
  var muted = false;
  var locked = false;
  try {
    muted = Boolean(track.isMuted());
  } catch (err) {
    void err;
  }
  try {
    locked = Boolean(track.isLocked());
  } catch (err2) {
    void err2;
  }

  return {
    index: index,
    mediaType: mediaType,
    name: String(track.name || mediaType + " " + String(index + 1)),
    muted: muted,
    locked: locked,
    clips: clips,
  };
}

export function summarizeMarker(marker: PremiereMarkerObj): Record<string, unknown> {
  var startSec = readTimeSeconds(marker.start);
  var endSec = readTimeSeconds(marker.end);
  var durationSec = endSec >= startSec ? endSec - startSec : 0;
  var obj: Record<string, unknown> = {
    guid: String(marker.guid || "unknown"),
    timeSec: startSec,
    durationSec: durationSec,
    name: String(marker.name || ""),
    comments: String(marker.comments || ""),
  };
  if (typeof marker.getColorByIndex === "function") {
    try {
      var colorIdx = marker.getColorByIndex();
      if (typeof colorIdx === "number" && isFinite(colorIdx) && colorIdx >= 0 && colorIdx <= 7) {
        obj.colorIndex = Math.floor(colorIdx);
      }
    } catch (err) {
      void err;
    }
  }
  return obj;
}

export function readSequenceMarkers(seq: PremiereSequence): Array<Record<string, unknown>> {
  var result: Array<Record<string, unknown>> = [];
  if (!seq.markers || typeof seq.markers.getFirstMarker !== "function") {
    return result;
  }
  var current = seq.markers.getFirstMarker();
  var guard = 0;
  while (current && guard < 10000) {
    guard += 1;
    result.push(summarizeMarker(current));
    if (typeof seq.markers.getNextMarker !== "function") {
      break;
    }
    current = seq.markers.getNextMarker(current);
  }
  return result;
}

export function countSequenceClips(seq: PremiereSequence): number {
  var total = 0;
  var vCount = seq.videoTracks ? seq.videoTracks.numTracks : 0;
  for (var v = 0; v < vCount; v += 1) {
    var vt = seq.videoTracks[v];
    if (vt && vt.clips) {
      total += vt.clips.numItems;
    }
  }
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
  for (var a = 0; a < aCount; a += 1) {
    var at = seq.audioTracks[a];
    if (at && at.clips) {
      total += at.clips.numItems;
    }
  }
  return total;
}

export function handleHealthCheck(): Record<string, unknown> {
  var q = tryEnableQe();
  var hasProject = Boolean(typeof app !== "undefined" && app && app.project);
  var activeSeq = hasProject && app.project ? app.project.activeSequence : null;

  return {
    ok: true,
    appVersion: String(typeof app !== "undefined" && app && app.version ? app.version : "unknown"),
    qeEnabled: Boolean(q && q.project),
    hasActiveProject: hasProject,
    activeSequenceName: activeSeq ? String(activeSeq.name || "") : null,
    activeSequenceId: activeSeq ? String(activeSeq.sequenceID || "") : null,
    undoStackIndex: readUndoStackIndex(),
  };
}

export function handleGetProjectState(params: Record<string, unknown>): Record<string, unknown> {
  var project = requireProject();
  var maxItems =
    typeof params.maxItems === "number" && params.maxItems > 0 ? Math.floor(params.maxItems) : 200;
  var includeBins = params.includeBins !== false;

  var sequences: Array<Record<string, unknown>> = [];
  var seqCount = project.sequences ? project.sequences.numSequences : 0;
  for (var s = 0; s < seqCount; s += 1) {
    var seq = project.sequences[s];
    if (seq) {
      sequences.push(summarizeSequence(seq));
    }
  }

  var activeSequence = project.activeSequence ? summarizeSequence(project.activeSequence) : null;
  var items: Array<Record<string, unknown>> = [];
  var totalItems = 0;

  function walkBin(node: PremiereProjectItem, currentPath: string): void {
    if (!node.children || typeof node.children.numItems !== "number") {
      return;
    }
    for (var i = 0; i < node.children.numItems; i += 1) {
      var child = node.children[i];
      if (!child) {
        continue;
      }
      var isBin = child.type === 2;
      var childPath = currentPath.length > 0 ? currentPath + "/" + child.name : child.name;
      if (!isBin || includeBins) {
        totalItems += 1;
        if (items.length < maxItems) {
          items.push(summarizeProjectItem(child, currentPath.length > 0 ? currentPath : "/"));
        }
      }
      if (isBin) {
        walkBin(child, childPath);
      }
    }
  }

  if (project.rootItem) {
    walkBin(project.rootItem, "");
  }

  return {
    projectName: typeof project.name === "string" && project.name.length > 0 ? project.name : null,
    projectPath: typeof project.path === "string" && project.path.length > 0 ? project.path : null,
    activeSequence: activeSequence,
    sequences: sequences,
    items: items,
    totalItems: totalItems,
  };
}

export function handleGetTimelineState(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var includeMarkers = params.includeMarkers !== false;
  var includeEffects = params.includeEffects !== false;

  var playhead = typeof seq.getPlayerPosition === "function" ? seq.getPlayerPosition() : null;
  var videoTracks: Array<Record<string, unknown>> = [];
  var vCount = seq.videoTracks ? seq.videoTracks.numTracks : 0;
  for (var v = 0; v < vCount; v += 1) {
    var vt = seq.videoTracks[v];
    if (vt) {
      videoTracks.push(summarizeTrack(vt, v, "video", includeEffects));
    }
  }

  var audioTracks: Array<Record<string, unknown>> = [];
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
  for (var a = 0; a < aCount; a += 1) {
    var at = seq.audioTracks[a];
    if (at) {
      audioTracks.push(summarizeTrack(at, a, "audio", includeEffects));
    }
  }

  return {
    sequence: summarizeSequence(seq),
    playheadSec: readTimeSeconds(playhead),
    playheadTicks: readTimeTicks(playhead),
    videoTracks: videoTracks,
    audioTracks: audioTracks,
    markers: includeMarkers ? readSequenceMarkers(seq) : [],
    undoStackIndex: readUndoStackIndex(),
  };
}

function summarizeSelectedClip(
  clip: PremiereTrackItem,
  mediaType: string,
  trackIndex: number,
  clipIndex: number,
  includeEffects: boolean,
): Record<string, unknown> {
  var nodeId: string | null = null;
  var mediaPath: string | null = null;
  if (clip.projectItem) {
    try {
      if (typeof clip.projectItem.nodeId === "string" && clip.projectItem.nodeId.length > 0) {
        nodeId = clip.projectItem.nodeId;
      }
    } catch (err) {
      void err;
    }
    if (typeof clip.projectItem.getMediaPath === "function") {
      try {
        var mp = clip.projectItem.getMediaPath();
        if (typeof mp === "string" && mp.length > 0) {
          mediaPath = mp;
        }
      } catch (err2) {
        void err2;
      }
    }
  }

  var effects: string[] = [];
  if (includeEffects && clip.components && typeof clip.components.numItems === "number") {
    for (var i = 0; i < clip.components.numItems; i += 1) {
      var comp = clip.components[i];
      if (comp && typeof comp.displayName === "string" && comp.displayName.length > 0) {
        effects.push(comp.displayName);
      }
    }
  }

  return {
    mediaType: mediaType,
    trackIndex: trackIndex,
    clipIndex: clipIndex,
    name: String(clip.name || ""),
    nodeId: nodeId,
    mediaPath: mediaPath,
    startSec: readTimeSeconds(clip.start),
    endSec: readTimeSeconds(clip.end),
    startTicks: readTimeTicks(clip.start),
    endTicks: readTimeTicks(clip.end),
    disabled: Boolean(clip.disabled),
    effects: effects,
  };
}

function collectSelectedClips(
  tracks: PremiereTrackCollection | null | undefined,
  mediaType: string,
  includeEffects: boolean,
): Array<Record<string, unknown>> {
  var out: Array<Record<string, unknown>> = [];
  if (!tracks || typeof tracks.numTracks !== "number") {
    return out;
  }
  for (var t = 0; t < tracks.numTracks; t += 1) {
    var track = tracks[t];
    if (!track || !track.clips || typeof track.clips.numItems !== "number") {
      continue;
    }
    for (var c = 0; c < track.clips.numItems; c += 1) {
      var clip = track.clips[c];
      if (!clip) {
        continue;
      }
      var selected = false;
      if (typeof clip.isSelected === "function") {
        try {
          selected = Boolean(clip.isSelected());
        } catch (selErr) {
          void selErr;
        }
      }
      if (selected) {
        out.push(summarizeSelectedClip(clip, mediaType, t, c, includeEffects));
      }
    }
  }
  return out;
}

export function handleGetLiveContext(params: Record<string, unknown>): Record<string, unknown> {
  var project = requireProject();
  var includeEffects = params.includeEffects !== false;
  var seq: PremiereSequence | null = null;

  if (typeof params.sequenceId === "string" && params.sequenceId.length > 0) {
    seq = resolveSequence(params.sequenceId);
  } else if (project.activeSequence) {
    seq = project.activeSequence;
  }

  if (!seq) {
    return {
      hasActiveSequence: false,
      sequence: null,
      playheadSec: 0,
      playheadTicks: "0",
      timecode: "00:00:00:00",
      selectedVideoClips: [],
      selectedAudioClips: [],
      undoStackIndex: readUndoStackIndex(),
    };
  }

  var playhead = typeof seq.getPlayerPosition === "function" ? seq.getPlayerPosition() : null;
  var playheadSec = readTimeSeconds(playhead);
  var playheadTicks = readTimeTicks(playhead);
  var timecode = secondsToTimecode(playheadSec, seq.timebase);

  return {
    hasActiveSequence: true,
    sequence: summarizeSequence(seq),
    playheadSec: playheadSec,
    playheadTicks: playheadTicks,
    timecode: timecode,
    selectedVideoClips: collectSelectedClips(seq.videoTracks, "video", includeEffects),
    selectedAudioClips: collectSelectedClips(seq.audioTracks, "audio", includeEffects),
    undoStackIndex: readUndoStackIndex(),
  };
}

var MAX_EDIT_CONTEXT_NEARBY_CLIPS = 100;

function collectNearbyClips(
  tracks: PremiereTrackCollection | null | undefined,
  mediaType: string,
  windowStartSec: number,
  windowEndSec: number,
  includeEffects: boolean,
  out: Array<Record<string, unknown>>,
): boolean {
  if (!tracks || typeof tracks.numTracks !== "number") {
    return false;
  }
  for (var t = 0; t < tracks.numTracks; t += 1) {
    var track = tracks[t];
    if (!track || !track.clips || typeof track.clips.numItems !== "number") {
      continue;
    }
    for (var c = 0; c < track.clips.numItems; c += 1) {
      var clip = track.clips[c];
      if (!clip) {
        continue;
      }
      var clipStartSec = readTimeSeconds(clip.start);
      var clipEndSec = readTimeSeconds(clip.end);
      if (clipEndSec >= windowStartSec && clipStartSec <= windowEndSec) {
        if (out.length >= MAX_EDIT_CONTEXT_NEARBY_CLIPS) {
          return true;
        }
        out.push(summarizeSelectedClip(clip, mediaType, t, c, includeEffects));
      }
    }
  }
  return false;
}

export function handleGetEditContext(params: Record<string, unknown>): Record<string, unknown> {
  var includeClipEffects = params.includeClipEffects !== false;
  var windowSec =
    typeof params.windowSec === "number" && isFinite(params.windowSec) && params.windowSec > 0
      ? params.windowSec
      : 10;
  var maxSelectedInspect =
    typeof params.maxSelectedInspect === "number" &&
    isFinite(params.maxSelectedInspect) &&
    params.maxSelectedInspect >= 0
      ? Math.floor(params.maxSelectedInspect)
      : 5;

  var liveParams: Record<string, unknown> = {
    includeEffects: includeClipEffects,
  };
  if (typeof params.sequenceId === "string" && params.sequenceId.length > 0) {
    liveParams.sequenceId = params.sequenceId;
  }

  var liveContext = handleGetLiveContext(liveParams);
  if (!liveContext.hasActiveSequence) {
    return {
      liveContext: liveContext,
      windowStartSec: null,
      windowEndSec: null,
      nearbyClips: [],
      selectedClipEffects: [],
      truncatedClips: false,
      truncatedEffects: false,
    };
  }

  var seq = resolveSequence(params.sequenceId);
  var playheadSec =
    typeof liveContext.playheadSec === "number" && isFinite(liveContext.playheadSec)
      ? liveContext.playheadSec
      : 0;
  var windowStartSec = Math.max(0, playheadSec - windowSec);
  var windowEndSec = playheadSec + windowSec;

  var nearbyClips: Array<Record<string, unknown>> = [];
  var truncatedClips = collectNearbyClips(
    seq.videoTracks,
    "video",
    windowStartSec,
    windowEndSec,
    includeClipEffects,
    nearbyClips,
  );
  if (!truncatedClips) {
    truncatedClips = collectNearbyClips(
      seq.audioTracks,
      "audio",
      windowStartSec,
      windowEndSec,
      includeClipEffects,
      nearbyClips,
    );
  }

  var allSelected: Array<Record<string, unknown>> = [];
  var selVideo = isArray(liveContext.selectedVideoClips) ? liveContext.selectedVideoClips : [];
  for (var v = 0; v < selVideo.length; v += 1) {
    if (selVideo[v] && typeof selVideo[v] === "object") {
      allSelected.push(selVideo[v] as Record<string, unknown>);
    }
  }
  var selAudio = isArray(liveContext.selectedAudioClips) ? liveContext.selectedAudioClips : [];
  for (var a = 0; a < selAudio.length; a += 1) {
    if (selAudio[a] && typeof selAudio[a] === "object") {
      allSelected.push(selAudio[a] as Record<string, unknown>);
    }
  }

  var selectedClipEffects: Array<Record<string, unknown>> = [];
  var truncatedEffects = false;
  var resolvedSeqId = String(seq.sequenceID || "");

  if (includeClipEffects && maxSelectedInspect > 0) {
    if (allSelected.length > maxSelectedInspect) {
      truncatedEffects = true;
    }
    var inspectCount =
      allSelected.length < maxSelectedInspect ? allSelected.length : maxSelectedInspect;
    for (var s = 0; s < inspectCount; s += 1) {
      var sel = allSelected[s]!;
      var inspectParams: Record<string, unknown> = {
        target: {
          mediaType: sel.mediaType === "audio" ? "audio" : "video",
          trackIndex: typeof sel.trackIndex === "number" ? sel.trackIndex : 0,
          clipIndex: typeof sel.clipIndex === "number" ? sel.clipIndex : 0,
        },
        includePropertyValues: true,
      };
      if (resolvedSeqId.length > 0) {
        inspectParams.sequenceId = resolvedSeqId;
      }
      selectedClipEffects.push(handleInspectClipEffects(inspectParams));
    }
  }

  return {
    liveContext: liveContext,
    windowStartSec: windowStartSec,
    windowEndSec: windowEndSec,
    nearbyClips: nearbyClips,
    selectedClipEffects: selectedClipEffects,
    truncatedClips: truncatedClips,
    truncatedEffects: truncatedEffects,
  };
}
