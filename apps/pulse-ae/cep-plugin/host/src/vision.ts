/* eslint-disable no-var */
import { makeHostError, resolveComp, type CompSelector } from "./introspect";

function readResolutionFactor(comp: AeCompItem): [number, number] {
  var raw = comp.resolutionFactor as unknown as number[] | null | undefined;
  var rxVal = raw ? raw[0] : undefined;
  var ryVal = raw ? raw[1] : undefined;
  var rx = typeof rxVal === "number" && isFinite(rxVal) && rxVal > 0 ? rxVal : 1;
  var ry = typeof ryVal === "number" && isFinite(ryVal) && ryVal > 0 ? ryVal : 1;
  return [rx, ry];
}

export function handleCaptureFrame(params: Record<string, unknown>): Record<string, unknown> {
  var outputPath = typeof params.outputPath === "string" ? params.outputPath : "";
  if (outputPath.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "outputPath is required for frame capture");
  }

  var comp = resolveComp(params as CompSelector);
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

  var outFile = new File(outputPath);
  comp.saveFrameToPng(captureTime, outFile);

  var factor = readResolutionFactor(comp);
  return {
    width: Math.max(1, Math.round(comp.width / factor[0])),
    height: Math.max(1, Math.round(comp.height / factor[1])),
    time: captureTime,
    compName: comp.name,
  };
}
