/* eslint-disable no-var */
var TICKS_PER_SECOND_LITERAL = "254016000000";
export var TICKS_PER_SECOND = Number(TICKS_PER_SECOND_LITERAL);

export interface HostError extends Error {
  pulseCode: string;
}

export function makeHostError(code: string, message: string): HostError {
  var err = new Error(message) as HostError;
  err.pulseCode = code;
  return err;
}

export function normalizeFrameRate(rawFps: number): number {
  if (!isFinite(rawFps) || rawFps <= 0) {
    return 30;
  }
  if (Math.abs(rawFps - 23.976) < 0.02) {
    return 24000 / 1001;
  }
  if (Math.abs(rawFps - 29.97) < 0.02) {
    return 30000 / 1001;
  }
  if (Math.abs(rawFps - 59.94) < 0.02) {
    return 60000 / 1001;
  }
  var nearestInt = Math.round(rawFps);
  if (nearestInt > 0 && Math.abs(rawFps - nearestInt) < 0.001) {
    return nearestInt;
  }
  return rawFps;
}

export function parseTimebaseTicks(timebase: string | number | undefined): number {
  var num = Number(timebase);
  if (!isFinite(num) || num <= 0) {
    return 8467200000;
  }
  return Math.round(num);
}

export function timebaseToFrameRate(timebase: string | number | undefined): number {
  var frameTicks = parseTimebaseTicks(timebase);
  return normalizeFrameRate(TICKS_PER_SECOND / frameTicks);
}

export function secondsToTicksString(seconds: number, frameTicks?: number): string {
  var safeSec = isFinite(seconds) && seconds > 0 ? seconds : 0;
  var ticks: number;
  if (typeof frameTicks === "number" && isFinite(frameTicks) && frameTicks > 0) {
    var frameIndex = Math.round((safeSec * TICKS_PER_SECOND) / frameTicks);
    ticks = frameIndex * frameTicks;
  } else {
    ticks = Math.round(safeSec * TICKS_PER_SECOND);
  }
  if (!isFinite(ticks) || ticks < 0) {
    return "0";
  }
  return Math.round(ticks).toFixed(0);
}

export function ticksToSeconds(ticksStr: string | number | undefined): number {
  var num = Number(ticksStr);
  if (!isFinite(num) || num <= 0) {
    return 0;
  }
  return num / TICKS_PER_SECOND;
}

export function readTimeSeconds(timeObj: PremiereTime | null | undefined): number {
  if (!timeObj) {
    return 0;
  }
  try {
    if (typeof timeObj.ticks === "string" && timeObj.ticks.length > 0) {
      var fromTicks = ticksToSeconds(timeObj.ticks);
      if (isFinite(fromTicks) && fromTicks >= 0) {
        return fromTicks;
      }
    }
  } catch (err) {
    void err;
  }
  try {
    if (typeof timeObj.seconds === "number" && isFinite(timeObj.seconds) && timeObj.seconds >= 0) {
      return timeObj.seconds;
    }
  } catch (err2) {
    void err2;
  }
  return 0;
}

export function readTimeTicks(timeObj: PremiereTime | null | undefined): string {
  if (!timeObj) {
    return "0";
  }
  try {
    if (typeof timeObj.ticks === "string" && /^\d+$/.test(timeObj.ticks)) {
      return timeObj.ticks;
    }
  } catch (err) {
    void err;
  }
  return secondsToTicksString(readTimeSeconds(timeObj));
}

export function createTimeFromSeconds(seconds: number, frameTicks?: number): PremiereTime {
  var ticksStr = secondsToTicksString(seconds, frameTicks);
  var secVal = ticksToSeconds(ticksStr);
  if (typeof Time === "function") {
    var t = new Time();
    t.ticks = ticksStr;
    return t;
  }
  return {
    seconds: secVal,
    ticks: ticksStr,
  };
}

function pad2(value: number): string {
  var n = Math.floor(Math.max(0, value));
  return n < 10 ? "0" + String(n) : String(n);
}

export function secondsToTimecode(
  seconds: number,
  timebaseTicks: string | number | undefined,
): string {
  var frameTicks = parseTimebaseTicks(timebaseTicks);
  var rawFps = TICKS_PER_SECOND / frameTicks;
  var nominalFps = Math.max(1, Math.round(rawFps));
  var safeSec = isFinite(seconds) && seconds > 0 ? seconds : 0;
  var totalFrames = Math.max(0, Math.round((safeSec * TICKS_PER_SECOND) / frameTicks));

  var frames = totalFrames % nominalFps;
  var totalSecs = Math.floor(totalFrames / nominalFps);
  var secs = totalSecs % 60;
  var totalMins = Math.floor(totalSecs / 60);
  var mins = totalMins % 60;
  var hours = Math.floor(totalMins / 60);

  return pad2(hours) + ":" + pad2(mins) + ":" + pad2(secs) + ":" + pad2(frames);
}

export function alignDurationToFrameGrid(
  seconds: number,
  timebaseTicks: string | number | undefined,
): { frames: number; durationSec: number; timecode: string } {
  var frameTicks = parseTimebaseTicks(timebaseTicks);
  var rawFrames = Math.round((seconds * TICKS_PER_SECOND) / frameTicks);
  var frames = rawFrames >= 1 ? rawFrames : 1;
  var alignedSec = (frames * frameTicks) / TICKS_PER_SECOND;
  return {
    frames: frames,
    durationSec: alignedSec,
    timecode: secondsToTimecode(alignedSec, frameTicks),
  };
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

export function attachCommitReceipt(
  result: Record<string, unknown>,
  verified: boolean,
  undoBefore: number | null,
  undoAfter: number | null,
): Record<string, unknown> {
  if (undoBefore !== null) {
    result.undoStackBefore = undoBefore;
  }
  if (undoAfter !== null) {
    result.undoStackAfter = undoAfter;
  }
  var commitState = "not_applied";
  if (verified) {
    commitState = "verified";
  } else if (undoBefore !== null && undoAfter !== null && undoAfter > undoBefore) {
    commitState = "committed_unverified";
  }
  result.commitState = commitState;
  return result;
}

export function writeClipSpan(
  clip: PremiereTrackItem,
  wantedStartSec: number,
  wantedEndSec: number,
  frameTicks?: number,
): void {
  if (wantedEndSec <= wantedStartSec) {
    throw makeHostError("ERR_INVALID_PARAMS", "Clip endSec must be greater than startSec");
  }
  var currentStartSec = readTimeSeconds(clip.start);
  var startTime = createTimeFromSeconds(wantedStartSec, frameTicks);
  var endTime = createTimeFromSeconds(wantedEndSec, frameTicks);

  // Moving right: write end BEFORE start to avoid Premiere collapsing start >= end
  if (wantedStartSec > currentStartSec) {
    clip.end = endTime;
    clip.start = startTime;
  } else {
    clip.start = startTime;
    clip.end = endTime;
  }
}

export function tryEnableQe(): PremiereQeNamespace | null {
  try {
    if (typeof app !== "undefined" && app && typeof app.enableQE === "function") {
      app.enableQE();
    }
  } catch (err) {
    void err;
  }
  if (typeof qe !== "undefined" && qe && qe.project) {
    return qe;
  }
  return null;
}

export function ensureQe(): PremiereQeNamespace {
  var q = tryEnableQe();
  if (!q || !q.project) {
    throw makeHostError("ERR_HOST_EXECUTION", "Premiere Pro QE DOM is not available");
  }
  return q;
}

export function findQeSequence(domSeq: PremiereSequence): PremiereQeSequence {
  var q = ensureQe();
  var qeProj = q.project!;
  var targetId = String(domSeq.sequenceID || "");

  if (typeof qeProj.numSequences === "function" && typeof qeProj.getSequenceAt === "function") {
    var count = 0;
    try {
      count = qeProj.numSequences();
    } catch (countErr) {
      void countErr;
      count = 0;
    }
    for (var i = 0; i < count; i += 1) {
      try {
        var cand = qeProj.getSequenceAt(i);
        if (cand && String(cand.guid || "") === targetId && targetId.length > 0) {
          return cand;
        }
      } catch (seqErr) {
        void seqErr;
      }
    }
  }

  // Fallback: activate target sequence via DOM and fetch QE active sequence
  if (app && app.project && typeof app.project.openSequence === "function" && targetId.length > 0) {
    try {
      app.project.openSequence(targetId);
    } catch (openErr) {
      void openErr;
    }
  }
  if (typeof qeProj.getActiveSequence === "function") {
    var active: PremiereQeSequence | null | undefined = null;
    try {
      active = qeProj.getActiveSequence();
    } catch (activeErr) {
      void activeErr;
      active = null;
    }
    if (active && targetId.length > 0) {
      var activeGuid = "";
      try {
        activeGuid = String(active.guid || "");
      } catch (guidErr) {
        void guidErr;
        activeGuid = "";
      }
      if (activeGuid === targetId) {
        return active;
      }
      var reportedGuid = activeGuid.length > 0 ? activeGuid : "<missing>";
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "QE active sequence GUID mismatch: expected " + targetId + ", got " + reportedGuid,
      );
    }
  }
  throw makeHostError("ERR_HOST_EXECUTION", "Unable to resolve QE sequence for " + targetId);
}

export function findQeTrackItemByTicks(
  qeTrack: PremiereQeTrack,
  startTicks: string,
): PremiereQeTrackItem | null {
  if (!qeTrack || typeof qeTrack.getItemAt !== "function") {
    return null;
  }
  var count = typeof qeTrack.numItems === "number" ? qeTrack.numItems : 0;
  var targetTicks = String(startTicks);
  for (var i = 0; i < count; i += 1) {
    var item: PremiereQeTrackItem | null | undefined = null;
    try {
      item = qeTrack.getItemAt(i);
    } catch (itemErr) {
      void itemErr;
      continue;
    }
    if (!item) {
      continue;
    }
    var itemType = "";
    try {
      itemType = String(item.type || "");
    } catch (typeErr) {
      void typeErr;
      continue;
    }
    if (itemType !== "Clip") {
      continue;
    }
    var itemTicks = "";
    try {
      if (item.start && typeof item.start.ticks !== "undefined") {
        itemTicks = String(item.start.ticks);
      }
    } catch (ticksErr) {
      void ticksErr;
      continue;
    }
    if (itemTicks === targetTicks) {
      return item;
    }
  }
  return null;
}
