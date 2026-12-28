/* eslint-disable no-var */
import {
  countSequenceClips,
  readUndoStackIndex,
  requireProject,
  resolveSequence,
} from "./introspect";
import { ensureQe, makeHostError } from "./ticks";

function pad2(n: number): string {
  return n < 10 ? "0" + String(n) : String(n);
}

function formatUtcStamp(): string {
  var d = new Date();
  return (
    String(d.getUTCFullYear()) +
    "-" +
    pad2(d.getUTCMonth() + 1) +
    "-" +
    pad2(d.getUTCDate()) +
    "T" +
    pad2(d.getUTCHours()) +
    "-" +
    pad2(d.getUTCMinutes()) +
    "-" +
    pad2(d.getUTCSeconds()) +
    "Z"
  );
}

export function cloneSequenceAndFind(sourceSeq: PremiereSequence): PremiereSequence {
  var project = requireProject();
  var beforeIds: Record<string, boolean> = {};
  var beforeCount = project.sequences ? project.sequences.numSequences : 0;
  for (var i = 0; i < beforeCount; i += 1) {
    var existing = project.sequences[i];
    if (existing && typeof existing.sequenceID === "string" && existing.sequenceID.length > 0) {
      beforeIds[existing.sequenceID] = true;
    }
  }

  if (typeof sourceSeq.clone !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "Sequence does not support clone()");
  }
  sourceSeq.clone();

  var afterCount = project.sequences ? project.sequences.numSequences : 0;
  var cloned: PremiereSequence | null = null;
  for (var j = 0; j < afterCount; j += 1) {
    var cand = project.sequences[j];
    if (cand && typeof cand.sequenceID === "string" && !beforeIds[cand.sequenceID]) {
      cloned = cand;
      break;
    }
  }

  if (!cloned) {
    throw makeHostError(
      "ERR_HOST_EXECUTION",
      "Failed to locate cloned sequence by sequenceID diff after clone()",
    );
  }
  return cloned;
}

export function handleCheckpointSequence(params: Record<string, unknown>): Record<string, unknown> {
  var action = typeof params.action === "string" ? params.action : "";

  if (action === "create") {
    var project = requireProject();
    var origSeq = resolveSequence(params.sequenceId);
    var origId = String(origSeq.sequenceID || "");
    var origName = String(origSeq.name || "Sequence");
    var expectedVideoTracks = origSeq.videoTracks ? origSeq.videoTracks.numTracks : 0;
    var expectedAudioTracks = origSeq.audioTracks ? origSeq.audioTracks.numTracks : 0;
    var expectedClips = countSequenceClips(origSeq);

    var cloned = cloneSequenceAndFind(origSeq);
    var label =
      typeof params.label === "string" && params.label.length > 0 ? params.label : "snapshot";
    var checkpointName = "[checkpoint] " + origName + " - " + label + " - " + formatUtcStamp();
    cloned.name = checkpointName;

    var actualVideoTracks = cloned.videoTracks ? cloned.videoTracks.numTracks : 0;
    var actualAudioTracks = cloned.audioTracks ? cloned.audioTracks.numTracks : 0;
    var actualClips = countSequenceClips(cloned);

    if (
      actualVideoTracks !== expectedVideoTracks ||
      actualAudioTracks !== expectedAudioTracks ||
      actualClips !== expectedClips
    ) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Checkpoint verification failed: cloned sequence track/clip counts do not match source",
      );
    }

    if (typeof project.openSequence === "function" && origId.length > 0) {
      project.openSequence(origId);
    }

    return {
      action: "create",
      sourceSequenceId: origId,
      checkpointSequenceId: String(cloned.sequenceID || ""),
      checkpointName: checkpointName,
      videoTrackCount: actualVideoTracks,
      audioTrackCount: actualAudioTracks,
      clipCount: actualClips,
      undoStackIndex: readUndoStackIndex(),
    };
  }

  if (action === "undo") {
    var q = ensureQe();
    var qeProj = q.project!;
    if (typeof qeProj.undoStackIndex !== "function" || typeof qeProj.undo !== "function") {
      throw makeHostError("ERR_HOST_EXECUTION", "QE project undo API is not available");
    }
    var expectedIdx =
      typeof params.expectedUndoStackIndex === "number" ? params.expectedUndoStackIndex : -1;
    var currentIdx = qeProj.undoStackIndex();
    if (currentIdx !== expectedIdx) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Undo stack index mismatch: expected " +
          String(expectedIdx) +
          ", actual " +
          String(currentIdx),
      );
    }

    var steps =
      typeof params.steps === "number" && params.steps >= 1 ? Math.floor(params.steps) : 1;
    var undoneSteps = 0;
    for (var k = 0; k < steps; k += 1) {
      qeProj.undo();
      undoneSteps += 1;
    }
    var afterIdx = qeProj.undoStackIndex();
    return {
      action: "undo",
      undoneSteps: undoneSteps,
      previousUndoStackIndex: currentIdx,
      currentUndoStackIndex: afterIdx,
    };
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported checkpoint_sequence action: " + action);
}
