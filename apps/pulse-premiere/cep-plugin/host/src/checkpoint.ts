/* eslint-disable no-var */
import {
  countSequenceClips,
  readUndoStackIndex,
  requireProject,
  resolveSequence,
} from "./introspect";
import { ensureQe, makeHostError } from "./ticks";

var CHECKPOINT_PREFIX = "[checkpoint]";
var UTC_STAMP_RE = /\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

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

function findChildBinByName(
  parent: PremiereProjectItem | null | undefined,
  binName: string,
): PremiereProjectItem | null {
  if (!parent || !parent.children || typeof parent.children.numItems !== "number") {
    return null;
  }
  for (var i = 0; i < parent.children.numItems; i += 1) {
    var child = parent.children[i];
    if (child && child.type === 2 && String(child.name || "") === binName) {
      return child;
    }
  }
  return null;
}

function ensureBackupBin(
  project: PremiereProject,
  backupBinName: string,
): PremiereProjectItem | null {
  var root = project.rootItem;
  if (!root) {
    return null;
  }
  var existing = findChildBinByName(root, backupBinName);
  if (existing) {
    return existing;
  }
  if (typeof root.createBin === "function") {
    try {
      var created = root.createBin(backupBinName);
      if (created) {
        return created;
      }
    } catch (createErr) {
      void createErr;
    }
    return findChildBinByName(root, backupBinName);
  }
  return null;
}

function findProjectItemByName(
  container: PremiereProjectItem | null | undefined,
  targetName: string,
  skipBin: PremiereProjectItem | null,
): PremiereProjectItem | null {
  if (!container || !container.children || typeof container.children.numItems !== "number") {
    return null;
  }
  for (var i = 0; i < container.children.numItems; i += 1) {
    var child = container.children[i];
    if (!child) {
      continue;
    }
    if (skipBin && child === skipBin) {
      continue;
    }
    if (child.type !== 2 && String(child.name || "") === targetName) {
      return child;
    }
    if (child.type === 2) {
      var nested = findProjectItemByName(child, targetName, skipBin);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function binContainsItem(bin: PremiereProjectItem, item: PremiereProjectItem): boolean {
  if (!bin.children || typeof bin.children.numItems !== "number") {
    return false;
  }
  var targetNodeId = String(item.nodeId || "");
  for (var i = 0; i < bin.children.numItems; i += 1) {
    var child = bin.children[i];
    if (!child) {
      continue;
    }
    if (child === item) {
      return true;
    }
    if (targetNodeId.length > 0 && String(child.nodeId || "") === targetNodeId) {
      return true;
    }
  }
  return false;
}

function extractCheckpointStamp(name: string): string {
  var match = UTC_STAMP_RE.exec(name);
  return match && match[0] ? match[0] : "";
}

function findMatchingSequenceForItem(
  project: PremiereProject,
  item: PremiereProjectItem,
  origSeqId: string,
  currentCheckpointSeqId: string,
): PremiereSequence | null {
  var count = project.sequences ? project.sequences.numSequences : 0;
  var itemName = String(item.name || "");
  var itemNodeId = String(item.nodeId || "");
  for (var i = 0; i < count; i += 1) {
    var seq = project.sequences[i];
    if (!seq) {
      continue;
    }
    var seqId = String(seq.sequenceID || "");
    if (seqId === origSeqId || seqId === currentCheckpointSeqId) {
      continue;
    }
    if (seq.projectItem) {
      var sameItemRef = seq.projectItem === item;
      var sameItemNode =
        itemNodeId.length > 0 && String(seq.projectItem.nodeId || "") === itemNodeId;
      if (sameItemRef || sameItemNode) {
        return seq;
      }
    }
    if (itemName.length > 0 && String(seq.name || "") === itemName) {
      return seq;
    }
  }
  return null;
}

function deleteCheckpointItem(
  project: PremiereProject,
  backupBin: PremiereProjectItem,
  item: PremiereProjectItem,
  origSeqId: string,
  currentCheckpointSeqId: string,
): boolean {
  var removed = false;
  var matchedSeq = findMatchingSequenceForItem(project, item, origSeqId, currentCheckpointSeqId);

  if (matchedSeq && typeof project.deleteSequence === "function") {
    try {
      var delSeqRes = project.deleteSequence(matchedSeq);
      if (delSeqRes !== false) {
        removed = true;
      }
    } catch (delSeqErr) {
      void delSeqErr;
    }
  }

  if ((!removed || binContainsItem(backupBin, item)) && typeof project.deleteItem === "function") {
    try {
      var delItemRes = project.deleteItem(item);
      if (delItemRes !== false) {
        removed = true;
      }
    } catch (delItemErr) {
      void delItemErr;
    }
  }

  if ((!removed || binContainsItem(backupBin, item)) && typeof item.deleteBin === "function") {
    try {
      var delBinRes = item.deleteBin();
      if (delBinRes !== false) {
        removed = true;
      }
    } catch (delBinErr) {
      void delBinErr;
    }
  }

  return removed;
}

function pruneBackupBin(
  project: PremiereProject,
  backupBin: PremiereProjectItem,
  maxBackups: number,
  currentItem: PremiereProjectItem | null,
  origSeqId: string,
  currentCheckpointSeqId: string,
): number {
  if (!backupBin.children || typeof backupBin.children.numItems !== "number") {
    return 0;
  }

  var entries: Array<{
    item: PremiereProjectItem;
    stamp: string;
    order: number;
    isCurrent: boolean;
  }> = [];
  var currentNodeId = currentItem ? String(currentItem.nodeId || "") : "";

  for (var i = 0; i < backupBin.children.numItems; i += 1) {
    var child = backupBin.children[i];
    if (!child || child.type === 2) {
      continue;
    }
    var childName = String(child.name || "");
    if (childName.slice(0, CHECKPOINT_PREFIX.length) !== CHECKPOINT_PREFIX) {
      continue;
    }
    var isCurrent = false;
    if (currentItem !== null) {
      var sameCurrentRef = child === currentItem;
      var sameCurrentNode =
        currentNodeId.length > 0 && String(child.nodeId || "") === currentNodeId;
      isCurrent = sameCurrentRef || sameCurrentNode;
    }
    entries.push({
      item: child,
      stamp: extractCheckpointStamp(childName),
      order: i,
      isCurrent: isCurrent,
    });
  }

  if (entries.length <= maxBackups) {
    return 0;
  }

  entries.sort(function (a, b) {
    if (a.isCurrent !== b.isCurrent) {
      return a.isCurrent ? 1 : -1;
    }
    if (a.stamp.length > 0 && b.stamp.length > 0 && a.stamp !== b.stamp) {
      return a.stamp < b.stamp ? -1 : 1;
    }
    return a.order - b.order;
  });

  var toPruneCount = entries.length - maxBackups;
  var prunedCount = 0;
  for (var p = 0; p < toPruneCount; p += 1) {
    var entry = entries[p];
    if (!entry || entry.isCurrent) {
      continue;
    }
    if (deleteCheckpointItem(project, backupBin, entry.item, origSeqId, currentCheckpointSeqId)) {
      prunedCount += 1;
    }
  }

  return prunedCount;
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

    var backupBinName =
      typeof params.backupBinName === "string" && params.backupBinName.length > 0
        ? params.backupBinName
        : "_Pulse_Backups";
    var maxBackups =
      typeof params.maxBackups === "number" && isFinite(params.maxBackups) && params.maxBackups >= 1
        ? Math.floor(params.maxBackups)
        : 10;

    var cloned: PremiereSequence;
    var checkpointName = "";
    var actualVideoTracks = 0;
    var actualAudioTracks = 0;
    var actualClips = 0;
    var prunedCount = 0;
    var backupBinPath = "/" + backupBinName;

    try {
      cloned = cloneSequenceAndFind(origSeq);
      var label =
        typeof params.label === "string" && params.label.length > 0 ? params.label : "snapshot";
      checkpointName =
        CHECKPOINT_PREFIX + " " + origName + " - " + label + " - " + formatUtcStamp();
      cloned.name = checkpointName;

      actualVideoTracks = cloned.videoTracks ? cloned.videoTracks.numTracks : 0;
      actualAudioTracks = cloned.audioTracks ? cloned.audioTracks.numTracks : 0;
      actualClips = countSequenceClips(cloned);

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

      var clonedSeqId = String(cloned.sequenceID || "");
      var backupBin = ensureBackupBin(project, backupBinName);
      if (backupBin) {
        var clonedItem: PremiereProjectItem | null = cloned.projectItem ? cloned.projectItem : null;
        if (!clonedItem) {
          clonedItem = findProjectItemByName(project.rootItem, checkpointName, backupBin);
        }
        if (
          clonedItem &&
          !binContainsItem(backupBin, clonedItem) &&
          typeof clonedItem.moveBin === "function"
        ) {
          try {
            clonedItem.moveBin(backupBin);
          } catch (moveErr) {
            void moveErr;
          }
        }
        prunedCount = pruneBackupBin(
          project,
          backupBin,
          maxBackups,
          clonedItem,
          origId,
          clonedSeqId,
        );
      }
    } finally {
      if (typeof project.openSequence === "function" && origId.length > 0) {
        try {
          project.openSequence(origId);
        } catch (openErr) {
          void openErr;
        }
      }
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
      backupBinPath: backupBinPath,
      prunedCount: prunedCount,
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
