/* eslint-disable no-var */
import { makeHostError, requireProject, resolveComp, type CompSelector } from "./introspect";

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

export function handleRenderOverlay(params: Record<string, unknown>): Record<string, unknown> {
  var mode = typeof params.mode === "string" ? params.mode : "";

  if (mode === "probe_templates") {
    var probeComp = resolveComp(params as CompSelector);
    var project = requireProject();
    if (
      !project.renderQueue ||
      !project.renderQueue.items ||
      typeof project.renderQueue.items.add !== "function"
    ) {
      throw makeHostError("ERR_HOST_EXECUTION", "After Effects renderQueue is unavailable");
    }

    var rqItem = project.renderQueue.items.add(probeComp);
    var templates: string[] = [];
    try {
      var om = rqItem.outputModule(1);
      var rawTemplates = om && om.templates ? om.templates : null;
      if (rawTemplates && typeof rawTemplates.length === "number") {
        for (var i = 0; i < rawTemplates.length; i += 1) {
          var tpl = rawTemplates[i];
          if (typeof tpl === "string" && tpl.length > 0) {
            templates.push(tpl);
          }
        }
      }
    } finally {
      if (rqItem && typeof rqItem.remove === "function") {
        try {
          rqItem.remove();
        } catch {
          // Ignore renderQueue cleanup failure so primary error is preserved
        }
      }
    }

    return {
      compName: probeComp.name,
      outputModuleTemplates: templates,
    };
  }

  if (mode === "export_mogrt") {
    var outputPath = typeof params.outputPath === "string" ? params.outputPath : "";
    if (outputPath.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "outputPath is required for MOGRT export");
    }

    var mogrtComp = resolveComp(params as CompSelector);
    if (typeof mogrtComp.exportAsMotionGraphicsTemplate !== "function") {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "After Effects host does not support comp.exportAsMotionGraphicsTemplate",
      );
    }

    var outFile = new File(outputPath);
    if (outFile.parent && !outFile.parent.exists) {
      outFile.parent.create();
    }

    var overwrite = params.overwrite !== false;
    var exported = mogrtComp.exportAsMotionGraphicsTemplate(overwrite, outFile.fsName);
    if (!exported) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "After Effects failed to export Motion Graphics Template: " + outFile.fsName,
      );
    }

    return {
      compName: mogrtComp.name,
      outputPath: outFile.fsName,
      width: mogrtComp.width,
      height: mogrtComp.height,
      fps: mogrtComp.frameRate > 0 ? mogrtComp.frameRate : 30,
      durationSec: mogrtComp.duration,
      exported: true,
    };
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.render_overlay host mode: " + mode);
}
