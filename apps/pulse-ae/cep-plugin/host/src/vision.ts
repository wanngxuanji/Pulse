/* eslint-disable no-var */
import { makeHostError, resolveComp, type CompSelector } from "./introspect";

function resolutionFactorForScale(scale: number): [number, number] {
  if (scale <= 0.25) {
    return [4, 4];
  }
  if (scale <= 0.34) {
    return [3, 3];
  }
  if (scale <= 0.5) {
    return [2, 2];
  }
  return [1, 1];
}

export function handleCaptureFrame(params: Record<string, unknown>): Record<string, unknown> {
  var outputPath = typeof params.outputPath === "string" ? params.outputPath : "";
  if (outputPath.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "outputPath is required for frame capture");
  }

  var comp = resolveComp(params as CompSelector);
  var scale = typeof params.scale === "number" ? params.scale : 0.5;
  var rawTime = typeof params.time === "number" ? params.time : comp.time;
  var maxCaptureTime =
    comp.duration > 0
      ? Math.max(0, comp.duration - (comp.frameRate > 0 ? 1 / comp.frameRate : 0))
      : 0;
  var captureTime = rawTime;
  if (captureTime < 0) {
    captureTime = 0;
  } else if (captureTime > maxCaptureTime) {
    captureTime = maxCaptureTime;
  }

  var factor = resolutionFactorForScale(scale);
  var origRes: [number, number] = [comp.resolutionFactor[0], comp.resolutionFactor[1]];

  try {
    comp.resolutionFactor = factor;
    var outFile = new File(outputPath);
    comp.saveFrameToPng(captureTime, outFile);
  } finally {
    comp.resolutionFactor = origRes;
  }

  return {
    width: Math.max(1, Math.round(comp.width / factor[0])),
    height: Math.max(1, Math.round(comp.height / factor[1])),
    time: captureTime,
    compName: comp.name,
  };
}
