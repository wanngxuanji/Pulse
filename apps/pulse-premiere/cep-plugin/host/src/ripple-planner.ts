/* eslint-disable no-var */
import { type ResolvedClip } from "./introspect";
import {
  attachCommitReceipt,
  makeHostError,
  parseTimebaseTicks,
  readTimeSeconds,
  readTimeTicks,
  readUndoStackIndex,
  TICKS_PER_SECOND,
  ticksToSeconds,
  writeClipSpan,
} from "./ticks";

interface ClipIdentity {
  clip: PremiereTrackItem;
  startTicks: string;
  endTicks: string;
  nodeId: string;
  trackItemNodeId: string;
  mediaType: string;
}

interface LinkedItemsResult {
  available: boolean;
  items: ClipIdentity[];
}

interface PlannedRemoval {
  clip: PremiereTrackItem;
  origStartTicks: string;
  origEndTicks: string;
  nodeId: string;
  trackItemNodeId: string;
  mediaType: string;
}

interface PlannedShift {
  clip: PremiereTrackItem;
  origStartSec: number;
  origEndSec: number;
  origStartTicks: string;
  origEndTicks: string;
  origInPointSec: number;
  origOutPointSec: number;
  origInPointTicks: string;
  origOutPointTicks: string;
  origDurationSec: number;
  newStartSec: number;
  newEndSec: number;
}

interface TrackPlan {
  track: PremiereTrack;
  mediaType: string;
  trackIndex: number;
  beforeCount: number;
  removals: PlannedRemoval[];
  shifts: PlannedShift[];
}

function readClipNodeId(clip: PremiereTrackItem): string {
  if (!clip.projectItem) {
    return "";
  }
  try {
    if (typeof clip.projectItem.nodeId === "string" && clip.projectItem.nodeId.length > 0) {
      return clip.projectItem.nodeId;
    }
  } catch (err) {
    void err;
  }
  return "";
}

function createTimeFromTicks(ticksStr: string, fallbackSec: number): PremiereTime {
  var safeTicks = /^\d+$/.test(ticksStr) ? ticksStr : "0";
  var secVal = ticksToSeconds(safeTicks);
  if (!isFinite(secVal) || secVal < 0) {
    secVal = fallbackSec >= 0 ? fallbackSec : 0;
  }
  if (typeof Time === "function") {
    var t = new Time();
    t.ticks = safeTicks;
    return t;
  }
  return {
    seconds: secVal,
    ticks: safeTicks,
  };
}

function readTrackItemOwnNodeId(clip: PremiereTrackItem): string {
  try {
    if (typeof clip.nodeId === "string" && clip.nodeId.length > 0) {
      return clip.nodeId;
    }
  } catch (err) {
    void err;
  }
  return "";
}

function readTrackItemMediaType(clip: PremiereTrackItem): string {
  try {
    if (typeof clip.mediaType === "string" && clip.mediaType.length > 0) {
      return clip.mediaType.toLowerCase();
    }
  } catch (err) {
    void err;
  }
  return "";
}

function isSameClipIdentity(
  cand: PremiereTrackItem,
  candStartTicks: string,
  candEndTicks: string,
  candNodeId: string,
  candOwnNodeId: string,
  candMediaType: string,
  ref: ClipIdentity,
): boolean {
  if (cand === ref.clip) {
    return true;
  }
  if (candOwnNodeId.length > 0 && ref.trackItemNodeId.length > 0) {
    return candOwnNodeId === ref.trackItemNodeId;
  }
  if (candMediaType.length > 0 && ref.mediaType.length > 0 && candMediaType !== ref.mediaType) {
    return false;
  }
  return (
    candStartTicks === ref.startTicks && candEndTicks === ref.endTicks && candNodeId === ref.nodeId
  );
}

function matchesAnyClipIdentity(
  list: ClipIdentity[],
  cand: PremiereTrackItem,
  candStartTicks: string,
  candEndTicks: string,
  candNodeId: string,
  candOwnNodeId: string,
  candMediaType: string,
): boolean {
  for (var i = 0; i < list.length; i += 1) {
    if (
      isSameClipIdentity(
        cand,
        candStartTicks,
        candEndTicks,
        candNodeId,
        candOwnNodeId,
        candMediaType,
        list[i]!,
      )
    ) {
      return true;
    }
  }
  return false;
}

function containsRemovalClip(
  list: PlannedRemoval[],
  cand: PremiereTrackItem,
  candStartTicks: string,
  candEndTicks: string,
  candNodeId: string,
  candOwnNodeId: string,
  candMediaType: string,
): boolean {
  for (var i = 0; i < list.length; i += 1) {
    var existing = list[i]!;
    if (
      isSameClipIdentity(
        cand,
        candStartTicks,
        candEndTicks,
        candNodeId,
        candOwnNodeId,
        candMediaType,
        {
          clip: existing.clip,
          startTicks: existing.origStartTicks,
          endTicks: existing.origEndTicks,
          nodeId: existing.nodeId,
          trackItemNodeId: existing.trackItemNodeId,
          mediaType: existing.mediaType,
        },
      )
    ) {
      return true;
    }
  }
  return false;
}

function collectLinkedItems(targetRef: ClipIdentity): LinkedItemsResult {
  var result: ClipIdentity[] = [];
  if (typeof targetRef.clip.getLinkedItems !== "function") {
    return { available: false, items: result };
  }
  var linked: PremiereTrackItemCollection | null | undefined = null;
  try {
    linked = targetRef.clip.getLinkedItems();
  } catch (err) {
    void err;
    return { available: false, items: result };
  }
  if (!linked) {
    return { available: false, items: result };
  }
  var count = 0;
  if (typeof linked.numItems === "number") {
    count = linked.numItems;
  } else if (typeof (linked as unknown as PremiereTrackItem[]).length === "number") {
    count = (linked as unknown as PremiereTrackItem[]).length;
  }
  var selfExcluded = false;
  for (var i = 0; i < count; i += 1) {
    var item = linked[i];
    if (!item) {
      continue;
    }
    if (item === targetRef.clip) {
      selfExcluded = true;
      continue;
    }
    var itemOwnNodeId = readTrackItemOwnNodeId(item);
    var hasOwnNodeIdPair = itemOwnNodeId.length > 0 && targetRef.trackItemNodeId.length > 0;
    var itemStartTicks = readTimeTicks(item.start);
    var itemEndTicks = readTimeTicks(item.end);
    var itemNodeId = readClipNodeId(item);
    var itemMediaType = readTrackItemMediaType(item);
    if (hasOwnNodeIdPair) {
      if (itemOwnNodeId === targetRef.trackItemNodeId) {
        selfExcluded = true;
        continue;
      }
    } else if (!selfExcluded) {
      var matchesTargetSpanAndNode =
        itemStartTicks === targetRef.startTicks &&
        itemEndTicks === targetRef.endTicks &&
        itemNodeId === targetRef.nodeId;
      if (
        matchesTargetSpanAndNode &&
        (itemMediaType.length === 0 || itemMediaType === targetRef.mediaType)
      ) {
        selfExcluded = true;
        continue;
      }
    }
    var itemAlreadyAdded = false;
    for (var j = 0; j < result.length; j += 1) {
      if (result[j]!.clip === item) {
        itemAlreadyAdded = true;
        break;
      }
      if (
        itemOwnNodeId.length > 0 &&
        result[j]!.trackItemNodeId.length > 0 &&
        itemOwnNodeId === result[j]!.trackItemNodeId
      ) {
        itemAlreadyAdded = true;
        break;
      }
    }
    if (!itemAlreadyAdded) {
      result.push({
        clip: item,
        startTicks: itemStartTicks,
        endTicks: itemEndTicks,
        nodeId: itemNodeId,
        trackItemNodeId: itemOwnNodeId,
        mediaType: itemMediaType,
      });
    }
  }
  return { available: true, items: result };
}

function assertTrackUnlocked(track: PremiereTrack, mediaType: string, trackIndex: number): void {
  if (typeof track.isLocked !== "function") {
    return;
  }
  var locked = false;
  try {
    locked = Boolean(track.isLocked());
  } catch (err) {
    void err;
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Cannot ripple-delete: unable to read lock state on " +
        mediaType +
        " track " +
        String(trackIndex),
    );
  }
  if (locked) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Cannot ripple-delete: " + mediaType + " track " + String(trackIndex) + " is locked",
    );
  }
}

function assertNoBlockingTransitions(
  track: PremiereTrack,
  mediaType: string,
  trackIndex: number,
  deleteStartSec: number,
  tol: number,
): void {
  if (!track.transitions || typeof track.transitions.numItems !== "number") {
    return;
  }
  var count = track.transitions.numItems;
  for (var i = 0; i < count; i += 1) {
    var tr = track.transitions[i];
    if (!tr || !tr.start) {
      continue;
    }
    var trName = String(tr.displayName || tr.name || "Transition");
    var trStart = readTimeSeconds(tr.start);
    var hasEnd = Boolean(tr.end);
    var trEnd = trStart;
    if (hasEnd) {
      trEnd = readTimeSeconds(tr.end);
    }
    if (hasEnd && trEnd > trStart) {
      if (trEnd >= deleteStartSec - tol) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "Cannot ripple-delete: transition '" +
            trName +
            "' on " +
            mediaType +
            " track " +
            String(trackIndex) +
            " touches the cut or downstream shift region [" +
            trStart.toFixed(3) +
            ", " +
            trEnd.toFixed(3) +
            "]",
        );
      }
    } else if (trStart >= deleteStartSec - tol) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Cannot ripple-delete: transition '" +
          trName +
          "' on " +
          mediaType +
          " track " +
          String(trackIndex) +
          " at " +
          trStart.toFixed(3) +
          "s touches the cut or downstream shift region",
      );
    }
  }
}

function sortShiftsAscending(shifts: PlannedShift[]): void {
  for (var i = 1; i < shifts.length; i += 1) {
    var key = shifts[i]!;
    var j = i - 1;
    while (j >= 0 && shifts[j]!.origStartSec > key.origStartSec) {
      shifts[j + 1] = shifts[j]!;
      j -= 1;
    }
    shifts[j + 1] = key;
  }
}

function findSurvivingClip(
  track: PremiereTrack,
  removal: PlannedRemoval,
  trackMediaType: string,
): PremiereTrackItem | null {
  if (!track.clips || typeof track.clips.numItems !== "number") {
    return null;
  }
  var count = track.clips.numItems;
  for (var i = 0; i < count; i += 1) {
    var cand = track.clips[i];
    if (cand === removal.clip) {
      return cand;
    }
  }
  var remRef: ClipIdentity = {
    clip: removal.clip,
    startTicks: removal.origStartTicks,
    endTicks: removal.origEndTicks,
    nodeId: removal.nodeId,
    trackItemNodeId: removal.trackItemNodeId,
    mediaType: removal.mediaType,
  };
  for (var j = 0; j < count; j += 1) {
    var bySpan = track.clips[j];
    if (!bySpan) {
      continue;
    }
    var bySpanMediaType = readTrackItemMediaType(bySpan);
    if (bySpanMediaType.length === 0) {
      bySpanMediaType = trackMediaType;
    }
    if (
      isSameClipIdentity(
        bySpan,
        readTimeTicks(bySpan.start),
        readTimeTicks(bySpan.end),
        readClipNodeId(bySpan),
        readTrackItemOwnNodeId(bySpan),
        bySpanMediaType,
        remRef,
      )
    ) {
      return bySpan;
    }
  }
  return null;
}

function collectParticipatingTracks(
  seq: PremiereSequence,
  resolved: ResolvedClip,
  alignToVideo: boolean,
): Array<{ track: PremiereTrack; mediaType: string; trackIndex: number }> {
  var list: Array<{ track: PremiereTrack; mediaType: string; trackIndex: number }> = [];
  if (!alignToVideo) {
    list.push({
      track: resolved.track,
      mediaType: resolved.mediaType,
      trackIndex: resolved.trackIndex,
    });
    return list;
  }
  var vCount = seq.videoTracks ? seq.videoTracks.numTracks : 0;
  for (var v = 0; v < vCount; v += 1) {
    var vt = seq.videoTracks[v];
    if (vt) {
      list.push({ track: vt, mediaType: "video", trackIndex: v });
    }
  }
  var aCount = seq.audioTracks ? seq.audioTracks.numTracks : 0;
  for (var a = 0; a < aCount; a += 1) {
    var at = seq.audioTracks[a];
    if (at) {
      list.push({ track: at, mediaType: "audio", trackIndex: a });
    }
  }
  return list;
}

function shiftsAlreadyApplied(shifts: PlannedShift[], verifyTol: number): boolean {
  for (var i = 0; i < shifts.length; i += 1) {
    var s = shifts[i]!;
    var curStart = readTimeSeconds(s.clip.start);
    var curEnd = readTimeSeconds(s.clip.end);
    if (Math.abs(curStart - s.newStartSec) > verifyTol) {
      return false;
    }
    if (Math.abs(curEnd - s.newEndSec) > verifyTol) {
      return false;
    }
  }
  return true;
}

function restoreInOutIfDrifted(shift: PlannedShift, verifyTol: number): void {
  var curIn = readTimeSeconds(shift.clip.inPoint);
  if (Math.abs(curIn - shift.origInPointSec) > verifyTol) {
    shift.clip.inPoint = createTimeFromTicks(shift.origInPointTicks, shift.origInPointSec);
  }
  var curOut = readTimeSeconds(shift.clip.outPoint);
  if (Math.abs(curOut - shift.origOutPointSec) > verifyTol) {
    shift.clip.outPoint = createTimeFromTicks(shift.origOutPointTicks, shift.origOutPointSec);
  }
}

export function planAndExecuteRippleDelete(
  seq: PremiereSequence,
  resolved: ResolvedClip,
  alignToVideo: boolean,
): Record<string, unknown> {
  var targetClip = resolved.clip;
  var targetTrack = resolved.track;
  var frameTicks = parseTimebaseTicks(seq.timebase);
  var frameSec = frameTicks / TICKS_PER_SECOND;
  var tol = frameSec * 0.5 + 0.0005;
  var verifyTol = frameSec * 0.5 + 0.001;
  var warnings: string[] = [];

  var deleteStartSec = readTimeSeconds(targetClip.start);
  var deleteEndSec = readTimeSeconds(targetClip.end);
  var gapSec = deleteEndSec - deleteStartSec;
  if (!isFinite(gapSec) || gapSec <= 0 || deleteStartSec < 0) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Cannot ripple-delete clip with invalid span [" +
        deleteStartSec.toFixed(3) +
        ", " +
        deleteEndSec.toFixed(3) +
        "]",
    );
  }

  var targetStartTicks = readTimeTicks(targetClip.start);
  var targetEndTicks = readTimeTicks(targetClip.end);
  var targetNodeId = readClipNodeId(targetClip);
  var targetMediaType = readTrackItemMediaType(targetClip);
  if (targetMediaType.length === 0) {
    targetMediaType = resolved.mediaType;
  }
  var targetRef: ClipIdentity = {
    clip: targetClip,
    startTicks: targetStartTicks,
    endTicks: targetEndTicks,
    nodeId: targetNodeId,
    trackItemNodeId: readTrackItemOwnNodeId(targetClip),
    mediaType: targetMediaType,
  };
  var linkedResult: LinkedItemsResult = alignToVideo
    ? collectLinkedItems(targetRef)
    : { available: false, items: [] };
  var participating = collectParticipatingTracks(seq, resolved, alignToVideo);
  var plans: TrackPlan[] = [];
  var targetPlan: TrackPlan | null = null;

  // Phase 1: Dry-run preflight (zero mutations before all tracks are validated)
  for (var pIdx = 0; pIdx < participating.length; pIdx += 1) {
    var entry = participating[pIdx]!;
    assertTrackUnlocked(entry.track, entry.mediaType, entry.trackIndex);
    assertNoBlockingTransitions(
      entry.track,
      entry.mediaType,
      entry.trackIndex,
      deleteStartSec,
      tol,
    );

    var clipCount = entry.track.clips ? entry.track.clips.numItems : 0;
    var plan: TrackPlan = {
      track: entry.track,
      mediaType: entry.mediaType,
      trackIndex: entry.trackIndex,
      beforeCount: clipCount,
      removals: [],
      shifts: [],
    };
    var isTargetTrack =
      entry.mediaType === resolved.mediaType && entry.trackIndex === resolved.trackIndex;
    var isOppositeMedia = entry.mediaType !== resolved.mediaType;

    for (var cIdx = 0; cIdx < clipCount; cIdx += 1) {
      var cand = entry.track.clips[cIdx];
      if (!cand) {
        continue;
      }
      var candStartSec = readTimeSeconds(cand.start);
      var candEndSec = readTimeSeconds(cand.end);
      var candStartTicks = readTimeTicks(cand.start);
      var candEndTicks = readTimeTicks(cand.end);
      var candNodeId = readClipNodeId(cand);
      var candOwnNodeId = readTrackItemOwnNodeId(cand);
      var candMediaType = readTrackItemMediaType(cand);
      if (candMediaType.length === 0) {
        candMediaType = entry.mediaType;
      }

      if (
        isTargetTrack &&
        isSameClipIdentity(
          cand,
          candStartTicks,
          candEndTicks,
          candNodeId,
          candOwnNodeId,
          candMediaType,
          targetRef,
        )
      ) {
        plan.removals.push({
          clip: cand,
          origStartTicks: candStartTicks,
          origEndTicks: candEndTicks,
          nodeId: candNodeId,
          trackItemNodeId: candOwnNodeId,
          mediaType: candMediaType,
        });
        continue;
      }

      if (
        alignToVideo &&
        matchesAnyClipIdentity(
          linkedResult.items,
          cand,
          candStartTicks,
          candEndTicks,
          candNodeId,
          candOwnNodeId,
          candMediaType,
        )
      ) {
        if (
          Math.abs(candStartSec - deleteStartSec) > tol ||
          Math.abs(candEndSec - deleteEndSec) > tol
        ) {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "Cannot ripple-delete: linked clip '" +
              String(cand.name || "") +
              "' on " +
              entry.mediaType +
              " track " +
              String(entry.trackIndex) +
              " has mismatched span [" +
              candStartSec.toFixed(3) +
              ", " +
              candEndSec.toFixed(3) +
              "] vs target [" +
              deleteStartSec.toFixed(3) +
              ", " +
              deleteEndSec.toFixed(3) +
              "]",
          );
        }
        if (
          !containsRemovalClip(
            plan.removals,
            cand,
            candStartTicks,
            candEndTicks,
            candNodeId,
            candOwnNodeId,
            candMediaType,
          )
        ) {
          plan.removals.push({
            clip: cand,
            origStartTicks: candStartTicks,
            origEndTicks: candEndTicks,
            nodeId: candNodeId,
            trackItemNodeId: candOwnNodeId,
            mediaType: candMediaType,
          });
        }
        continue;
      }

      if (candEndSec <= deleteStartSec + tol) {
        continue;
      }

      if (candStartSec >= deleteEndSec - tol) {
        var origDurationSec = candEndSec - candStartSec;
        if (!isFinite(origDurationSec) || origDurationSec <= 0) {
          continue;
        }
        var newStartSec = candStartSec - gapSec;
        if (newStartSec < -tol) {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "Cannot ripple-delete: shifting clip '" +
              String(cand.name || "") +
              "' on " +
              entry.mediaType +
              " track " +
              String(entry.trackIndex) +
              " would move it before 0s",
          );
        }
        if (newStartSec < 0) {
          newStartSec = 0;
        }
        plan.shifts.push({
          clip: cand,
          origStartSec: candStartSec,
          origEndSec: candEndSec,
          origStartTicks: candStartTicks,
          origEndTicks: candEndTicks,
          origInPointSec: readTimeSeconds(cand.inPoint),
          origOutPointSec: readTimeSeconds(cand.outPoint),
          origInPointTicks: readTimeTicks(cand.inPoint),
          origOutPointTicks: readTimeTicks(cand.outPoint),
          origDurationSec: origDurationSec,
          newStartSec: newStartSec,
          newEndSec: newStartSec + origDurationSec,
        });
        continue;
      }

      var matchesExactSpan =
        Math.abs(candStartSec - deleteStartSec) <= tol &&
        Math.abs(candEndSec - deleteEndSec) <= tol;
      if (
        alignToVideo &&
        !linkedResult.available &&
        isOppositeMedia &&
        matchesExactSpan &&
        targetNodeId.length > 0 &&
        candNodeId === targetNodeId
      ) {
        if (
          !containsRemovalClip(
            plan.removals,
            cand,
            candStartTicks,
            candEndTicks,
            candNodeId,
            candOwnNodeId,
            candMediaType,
          )
        ) {
          plan.removals.push({
            clip: cand,
            origStartTicks: candStartTicks,
            origEndTicks: candEndTicks,
            nodeId: candNodeId,
            trackItemNodeId: candOwnNodeId,
            mediaType: candMediaType,
          });
        }
        continue;
      }

      if (matchesExactSpan) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "Cannot ripple-delete: clip '" +
            String(cand.name || "") +
            "' on " +
            entry.mediaType +
            " track " +
            String(entry.trackIndex) +
            " overlaps the ripple-delete window [" +
            deleteStartSec.toFixed(3) +
            ", " +
            deleteEndSec.toFixed(3) +
            "]",
        );
      }

      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Cannot ripple-delete: clip '" +
          String(cand.name || "") +
          "' on " +
          entry.mediaType +
          " track " +
          String(entry.trackIndex) +
          " straddles the ripple-delete window [" +
          deleteStartSec.toFixed(3) +
          ", " +
          deleteEndSec.toFixed(3) +
          "]",
      );
    }

    sortShiftsAscending(plan.shifts);
    plans.push(plan);
    if (isTargetTrack) {
      targetPlan = plan;
    }
  }

  var targetBeforeCount = targetPlan ? targetPlan.beforeCount : 0;
  var rmUndoBefore = readUndoStackIndex();

  // Phase 2: Attempt native ripple delete on target clip first
  targetClip.remove(true, alignToVideo);

  var targetAfterCount = targetTrack.clips ? targetTrack.clips.numItems : 0;
  if (targetAfterCount >= targetBeforeCount) {
    var noopUndoAfter = readUndoStackIndex();
    warnings.push(
      "DOM clip count did not decrease after clip.remove() (" +
        String(targetBeforeCount) +
        " -> " +
        String(targetAfterCount) +
        ")",
    );
    return attachCommitReceipt(
      {
        sequenceId: String(seq.sequenceID || ""),
        action: "remove",
        verified: false,
        clip: null,
        warnings: warnings,
      },
      false,
      rmUndoBefore,
      noopUndoAfter,
    );
  }

  // Phase 3: Remove any linked partner clips that Premiere did not auto-remove
  for (var rTrack = 0; rTrack < plans.length; rTrack += 1) {
    var rPlan = plans[rTrack]!;
    if (rPlan === targetPlan || rPlan.removals.length === 0) {
      continue;
    }
    var expectedAfterRem = rPlan.beforeCount - rPlan.removals.length;
    var curAfterRem = rPlan.track.clips ? rPlan.track.clips.numItems : 0;
    if (curAfterRem <= expectedAfterRem) {
      continue;
    }
    for (var ri = 0; ri < rPlan.removals.length; ri += 1) {
      var rem = rPlan.removals[ri]!;
      var surviving = findSurvivingClip(rPlan.track, rem, rPlan.mediaType);
      if (surviving && typeof surviving.remove === "function") {
        surviving.remove(false, false);
      }
    }
  }

  // Phase 4: Apply explicit shifts only when no planned removal clip remains unremoved
  // (when alignToVideo is true, abort ALL track shifts so downstream A/V stays in sync).
  var blockedRemovalTrackLabel = "";
  for (var bTrack = 0; bTrack < plans.length; bTrack += 1) {
    var bPlan = plans[bTrack]!;
    if (bPlan.removals.length > 0) {
      var expectedBeforeShift = bPlan.beforeCount - bPlan.removals.length;
      var curBeforeShift = bPlan.track.clips ? bPlan.track.clips.numItems : 0;
      if (curBeforeShift > expectedBeforeShift) {
        blockedRemovalTrackLabel = bPlan.mediaType + " track " + String(bPlan.trackIndex);
        break;
      }
    }
  }
  if (alignToVideo && blockedRemovalTrackLabel.length > 0) {
    warnings.push(
      "Skipped explicit shifts across aligned tracks because a removed clip is still present on " +
        blockedRemovalTrackLabel +
        " (avoiding overwrite and A/V desync)",
    );
  } else {
    for (var sTrack = 0; sTrack < plans.length; sTrack += 1) {
      var sPlan = plans[sTrack]!;
      if (sPlan.shifts.length === 0) {
        continue;
      }
      if (!alignToVideo && sPlan.removals.length > 0) {
        var expSingle = sPlan.beforeCount - sPlan.removals.length;
        var curSingle = sPlan.track.clips ? sPlan.track.clips.numItems : 0;
        if (curSingle > expSingle) {
          warnings.push(
            "Skipped explicit shift on " +
              sPlan.mediaType +
              " track " +
              String(sPlan.trackIndex) +
              " because a removed clip is still present (avoiding overwrite)",
          );
          continue;
        }
      }
      if (shiftsAlreadyApplied(sPlan.shifts, verifyTol)) {
        continue;
      }
      // Ascending start order moves clips left into vacated space without overwriting neighbors
      for (var si = 0; si < sPlan.shifts.length; si += 1) {
        var sh = sPlan.shifts[si]!;
        writeClipSpan(sh.clip, sh.newStartSec, sh.newEndSec, frameTicks);
        restoreInOutIfDrifted(sh, verifyTol);
      }
      warnings.push(
        "Premiere did not natively ripple downstream clips on " +
          sPlan.mediaType +
          " track " +
          String(sPlan.trackIndex) +
          "; applied explicit shift to " +
          String(sPlan.shifts.length) +
          " clip(s)",
      );
    }
  }

  var rmUndoAfter = readUndoStackIndex();

  // Phase 5: Post-shift verification of removal counts, landed spans, durations, and in/out points
  var verified = true;
  for (var vTrack = 0; vTrack < plans.length; vTrack += 1) {
    var vPlan = plans[vTrack]!;
    var finalCount = vPlan.track.clips ? vPlan.track.clips.numItems : 0;
    var expectedFinalCount = vPlan.beforeCount - vPlan.removals.length;
    if (vPlan.removals.length > 0 && finalCount > expectedFinalCount) {
      verified = false;
      warnings.push(
        "Clip count mismatch after ripple delete on " +
          vPlan.mediaType +
          " track " +
          String(vPlan.trackIndex) +
          " (expected <= " +
          String(expectedFinalCount) +
          ", got " +
          String(finalCount) +
          ")",
      );
    }
    for (var vi = 0; vi < vPlan.shifts.length; vi += 1) {
      var vs = vPlan.shifts[vi]!;
      var actualStart = readTimeSeconds(vs.clip.start);
      var actualEnd = readTimeSeconds(vs.clip.end);
      var actualDuration = actualEnd - actualStart;
      var actualIn = readTimeSeconds(vs.clip.inPoint);
      var actualOut = readTimeSeconds(vs.clip.outPoint);
      if (
        Math.abs(actualStart - vs.newStartSec) > verifyTol ||
        Math.abs(actualEnd - vs.newEndSec) > verifyTol
      ) {
        verified = false;
        warnings.push(
          "Downstream clip '" +
            String(vs.clip.name || "") +
            "' on " +
            vPlan.mediaType +
            " track " +
            String(vPlan.trackIndex) +
            " landed at [" +
            actualStart.toFixed(3) +
            ", " +
            actualEnd.toFixed(3) +
            "] instead of [" +
            vs.newStartSec.toFixed(3) +
            ", " +
            vs.newEndSec.toFixed(3) +
            "]",
        );
      } else if (Math.abs(actualDuration - vs.origDurationSec) > verifyTol) {
        verified = false;
        warnings.push(
          "Downstream clip '" +
            String(vs.clip.name || "") +
            "' duration changed from " +
            vs.origDurationSec.toFixed(3) +
            "s to " +
            actualDuration.toFixed(3) +
            "s",
        );
      } else if (
        Math.abs(actualIn - vs.origInPointSec) > verifyTol ||
        Math.abs(actualOut - vs.origOutPointSec) > verifyTol
      ) {
        verified = false;
        warnings.push(
          "Downstream clip '" +
            String(vs.clip.name || "") +
            "' in/out points drifted after ripple shift",
        );
      }
    }
  }

  return attachCommitReceipt(
    {
      sequenceId: String(seq.sequenceID || ""),
      action: "remove",
      verified: verified,
      clip: null,
      warnings: warnings,
    },
    verified,
    rmUndoBefore,
    rmUndoAfter,
  );
}
