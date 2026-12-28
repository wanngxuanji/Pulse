/* eslint-disable no-var */
import { resolveSequence } from "./introspect";
import {
  findQeSequence,
  makeHostError,
  readTimeSeconds,
  secondsToTimecode,
  ticksToSeconds,
} from "./ticks";

function extractBasename(filePath: string): string {
  var lastSlash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
}

function trimEs3(str: string): string {
  return str.replace(/^\s+|\s+$/g, "");
}

function readSequenceInOutPoint(reader: (() => string | number) | undefined): {
  hasValue: boolean;
  raw: string | number;
  numeric: number;
} {
  if (typeof reader !== "function") {
    return { hasValue: false, raw: 0, numeric: 0 };
  }
  try {
    var val = reader();
    if (typeof val === "number" && isFinite(val)) {
      return { hasValue: true, raw: val, numeric: val };
    }
    if (typeof val === "string" && val.length > 0) {
      var parsed = Number(val);
      if (isFinite(parsed)) {
        return { hasValue: true, raw: val, numeric: parsed };
      }
    }
  } catch (err) {
    void err;
  }
  return { hasValue: false, raw: 0, numeric: 0 };
}

export function handleCaptureFrame(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var outputStem = typeof params.outputStem === "string" ? params.outputStem : "";
  if (outputStem.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "outputStem is required for capture_frame");
  }

  var baseName = extractBasename(outputStem);
  if (baseName.length === 0 || baseName.indexOf(".") !== -1) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "outputStem basename must not contain '.' characters (Premiere exportFramePNG appends .png): " +
        baseName,
    );
  }

  var timeSec =
    typeof params.timeSec === "number" && isFinite(params.timeSec) && params.timeSec >= 0
      ? params.timeSec
      : readTimeSeconds(
          typeof seq.getPlayerPosition === "function" ? seq.getPlayerPosition() : null,
        );

  var timecode = secondsToTimecode(timeSec, seq.timebase);
  var qeSeq = findQeSequence(seq);
  if (typeof qeSeq.exportFramePNG !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "QE sequence does not support exportFramePNG()");
  }

  qeSeq.exportFramePNG(timecode, outputStem);

  var width =
    typeof seq.frameSizeHorizontal === "number" && seq.frameSizeHorizontal > 0
      ? Math.round(seq.frameSizeHorizontal)
      : 1920;
  var height =
    typeof seq.frameSizeVertical === "number" && seq.frameSizeVertical > 0
      ? Math.round(seq.frameSizeVertical)
      : 1080;

  return {
    outputPath: outputStem + ".png",
    timeSec: timeSec,
    timecode: timecode,
    sequenceName: String(seq.name || "Untitled"),
    width: width,
    height: height,
  };
}

export function handleCaptureClip(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var outputPath = typeof params.outputPath === "string" ? params.outputPath : "";
  var presetPath = typeof params.presetPath === "string" ? params.presetPath : "";
  if (outputPath.length === 0 || presetPath.length === 0) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "outputPath and presetPath are required for capture_clip",
    );
  }

  var lowerPreset = presetPath.toLowerCase();
  if (lowerPreset.length < 4 || lowerPreset.slice(lowerPreset.length - 4) !== ".epr") {
    throw makeHostError("ERR_INVALID_PARAMS", "presetPath must end with .epr");
  }

  var presetFile = new File(presetPath);
  if (!presetFile.exists) {
    throw makeHostError("ERR_INVALID_PARAMS", "Export preset file does not exist: " + presetPath);
  }

  if (typeof seq.exportAsMediaDirect !== "function") {
    throw makeHostError("ERR_HOST_EXECUTION", "Sequence does not support exportAsMediaDirect()");
  }

  var seqDurationSec = ticksToSeconds(seq.end);
  var playheadSec = readTimeSeconds(
    typeof seq.getPlayerPosition === "function" ? seq.getPlayerPosition() : null,
  );
  var requestedDuration =
    typeof params.durationSec === "number" && isFinite(params.durationSec) && params.durationSec > 0
      ? Math.min(30, params.durationSec)
      : 5;

  var hasStart =
    typeof params.startSec === "number" && isFinite(params.startSec) && params.startSec >= 0;
  var hasEnd = typeof params.endSec === "number" && isFinite(params.endSec) && params.endSec > 0;

  var startSec = 0;
  var endSec = requestedDuration;

  if (hasStart) {
    startSec = params.startSec as number;
    endSec = hasEnd ? (params.endSec as number) : startSec + requestedDuration;
  } else if (hasEnd) {
    endSec = params.endSec as number;
    startSec = Math.max(0, endSec - requestedDuration);
  } else {
    startSec = Math.max(0, playheadSec);
    endSec = startSec + requestedDuration;
  }

  var warnings: string[] = [];

  if (seqDurationSec > 0) {
    if (startSec > seqDurationSec) {
      startSec = Math.max(0, seqDurationSec - requestedDuration);
      warnings.push("Clamped startSec to sequence duration");
    }
    if (endSec > seqDurationSec) {
      endSec = seqDurationSec;
      warnings.push("Clamped endSec to sequence duration");
    }
    if (endSec <= startSec) {
      startSec = Math.max(0, seqDurationSec - requestedDuration);
      endSec = seqDurationSec;
    }
  } else {
    warnings.push("Sequence duration is zero");
  }

  if (endSec - startSec > 30) {
    endSec = startSec + 30;
    warnings.push("Clamped capture clip window to 30 seconds maximum");
  }

  var durationSec = Math.max(0, endSec - startSec);
  var origIn = readSequenceInOutPoint(
    typeof seq.getInPoint === "function"
      ? function () {
          return seq.getInPoint!();
        }
      : undefined,
  );
  var origOut = readSequenceInOutPoint(
    typeof seq.getOutPoint === "function"
      ? function () {
          return seq.getOutPoint!();
        }
      : undefined,
  );

  var workAreaInToOut =
    typeof app !== "undefined" &&
    app &&
    app.encoder &&
    typeof app.encoder.ENCODE_IN_TO_OUT === "number"
      ? app.encoder.ENCODE_IN_TO_OUT
      : 1;

  var exported = false;
  try {
    if (typeof seq.setInPoint === "function" && typeof seq.setOutPoint === "function") {
      if (origOut.hasValue && origOut.numeric >= 0 && startSec >= origOut.numeric) {
        seq.setOutPoint(endSec);
        seq.setInPoint(startSec);
      } else {
        seq.setInPoint(startSec);
        seq.setOutPoint(endSec);
      }
    } else {
      warnings.push("Sequence setInPoint/setOutPoint unavailable; exporting current range");
    }

    var rawExportResult = seq.exportAsMediaDirect(outputPath, presetPath, workAreaInToOut);
    if (rawExportResult === true || rawExportResult === 1) {
      exported = true;
    } else if (typeof rawExportResult === "string") {
      var trimmedRes = trimEs3(rawExportResult);
      var lowerRes = trimmedRes.toLowerCase();
      if (lowerRes === "no error" || lowerRes === "ok") {
        exported = true;
      } else {
        exported = false;
        if (trimmedRes.length > 0) {
          warnings.push("exportAsMediaDirect failed: " + trimmedRes);
        }
      }
    } else {
      exported = false;
    }
  } finally {
    if (
      origIn.hasValue &&
      origOut.hasValue &&
      typeof seq.setInPoint === "function" &&
      typeof seq.setOutPoint === "function"
    ) {
      if (origIn.numeric >= endSec) {
        try {
          seq.setOutPoint(origOut.raw);
        } catch (restoreOutErr) {
          void restoreOutErr;
        }
        try {
          seq.setInPoint(origIn.raw);
        } catch (restoreInErr) {
          void restoreInErr;
        }
      } else {
        try {
          seq.setInPoint(origIn.raw);
        } catch (restoreInErr2) {
          void restoreInErr2;
        }
        try {
          seq.setOutPoint(origOut.raw);
        } catch (restoreOutErr2) {
          void restoreOutErr2;
        }
      }
    } else {
      if (origIn.hasValue && typeof seq.setInPoint === "function") {
        try {
          seq.setInPoint(origIn.raw);
        } catch (restoreInOnlyErr) {
          void restoreInOnlyErr;
        }
      }
      if (origOut.hasValue && typeof seq.setOutPoint === "function") {
        try {
          seq.setOutPoint(origOut.raw);
        } catch (restoreOutOnlyErr) {
          void restoreOutOnlyErr;
        }
      }
    }
  }

  var width =
    typeof seq.frameSizeHorizontal === "number" && seq.frameSizeHorizontal > 0
      ? Math.round(seq.frameSizeHorizontal)
      : 1920;
  var height =
    typeof seq.frameSizeVertical === "number" && seq.frameSizeVertical > 0
      ? Math.round(seq.frameSizeVertical)
      : 1080;

  return {
    exported: exported,
    outputPath: outputPath,
    startSec: startSec,
    endSec: endSec,
    durationSec: durationSec,
    width: width,
    height: height,
    sequenceName: String(seq.name || "Untitled"),
    warnings: warnings,
  };
}

export function handleExportSequence(params: Record<string, unknown>): Record<string, unknown> {
  var seq = resolveSequence(params.sequenceId);
  var outputPath = typeof params.outputPath === "string" ? params.outputPath : "";
  var presetPath = typeof params.presetPath === "string" ? params.presetPath : "";
  if (outputPath.length === 0 || presetPath.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "outputPath and presetPath are required");
  }

  var lowerPreset = presetPath.toLowerCase();
  if (lowerPreset.length < 4 || lowerPreset.slice(lowerPreset.length - 4) !== ".epr") {
    throw makeHostError("ERR_INVALID_PARAMS", "presetPath must end with .epr");
  }

  var presetFile = new File(presetPath);
  if (!presetFile.exists) {
    throw makeHostError("ERR_INVALID_PARAMS", "Export preset file does not exist: " + presetPath);
  }

  if (typeof app === "undefined" || !app || !app.encoder) {
    throw makeHostError("ERR_HOST_EXECUTION", "Premiere Pro app.encoder is unavailable");
  }

  var range = typeof params.range === "string" ? params.range : "entire";
  var rangeConst = typeof app.encoder.ENCODE_ENTIRE === "number" ? app.encoder.ENCODE_ENTIRE : 0;
  if (range === "in_to_out") {
    rangeConst =
      typeof app.encoder.ENCODE_IN_TO_OUT === "number" ? app.encoder.ENCODE_IN_TO_OUT : 1;
  } else if (range === "work_area") {
    rangeConst = typeof app.encoder.ENCODE_WORKAREA === "number" ? app.encoder.ENCODE_WORKAREA : 2;
  }

  var removeOnCompletion = params.removeOnCompletion === true ? 1 : 0;
  var encodeResult = app.encoder.encodeSequence(
    seq,
    outputPath,
    presetPath,
    rangeConst,
    removeOnCompletion,
  );

  var batchStarted = false;
  var warnings: string[] = [];
  if (params.startBatch === true) {
    if (typeof app.encoder.startBatch === "function") {
      app.encoder.startBatch();
      batchStarted = true;
    } else {
      warnings.push("app.encoder.startBatch() is unavailable in this Premiere Pro build");
    }
  }

  var res: Record<string, unknown> = {
    sequenceId: String(seq.sequenceID || ""),
    outputPath: outputPath,
    presetPath: presetPath,
    queued: Boolean(encodeResult),
    batchStarted: batchStarted,
    warnings: warnings,
  };
  if (typeof encodeResult === "string" && encodeResult.length > 0) {
    res.jobId = encodeResult;
  }
  return res;
}
