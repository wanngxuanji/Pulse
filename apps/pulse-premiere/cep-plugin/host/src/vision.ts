/* eslint-disable no-var */
import { resolveSequence } from "./introspect";
import { findQeSequence, makeHostError, readTimeSeconds, secondsToTimecode } from "./ticks";

function extractBasename(filePath: string): string {
  var lastSlash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return lastSlash >= 0 ? filePath.slice(lastSlash + 1) : filePath;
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
