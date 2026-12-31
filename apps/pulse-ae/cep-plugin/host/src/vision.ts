/* eslint-disable no-var */
import { handleEssentialGraphics, sanitizeTemplateName } from "./essential-graphics";
import {
  isArray,
  makeHostError,
  requireProject,
  resolveComp,
  type CompSelector,
} from "./introspect";

function trimEs3(value: string): string {
  return value.replace(/^\s+|\s+$/g, "");
}

function basenameFromPath(fsPath: string): string {
  var parts = fsPath.split(/[\\/]/);
  return parts.length > 0 ? String(parts[parts.length - 1] || "") : fsPath;
}

function parentDirFromPath(fsPath: string): string {
  var idxSlash = fsPath.lastIndexOf("/");
  var idxBack = fsPath.lastIndexOf("\\");
  var idx = idxSlash > idxBack ? idxSlash : idxBack;
  return idx >= 0 ? fsPath.slice(0, idx) : "";
}

function fallbackSafeCompTemplateName(rawName: string): string {
  var cleaned = rawName.replace(/[\\/\0]/g, "_").replace(/\.\./g, "_");
  var trimmed = trimEs3(cleaned);
  return trimmed.length > 0 ? trimmed : "Template";
}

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

    var mogrtProject = requireProject();
    var mogrtComp = resolveComp(params as CompSelector);
    if (typeof mogrtComp.exportAsMotionGraphicsTemplate !== "function") {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "After Effects host does not support comp.exportAsMotionGraphicsTemplate",
      );
    }

    // Fail fast before touching AE modal export traps
    if (!mogrtProject.file) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "After Effects project must be saved before exporting a Motion Graphics Template (.mogrt)",
      );
    }

    var mogrtWarnings: string[] = [];
    if (isArray(params.essentialProperties) && params.essentialProperties.length > 0) {
      var egParams: Record<string, unknown> = {
        compId: mogrtComp.id,
        action: "add_properties",
        properties: params.essentialProperties,
      };
      if (typeof params.templateName === "string") {
        egParams.templateName = params.templateName;
      }
      var egResult = handleEssentialGraphics(egParams);
      if (isArray(egResult.warnings)) {
        for (var w = 0; w < egResult.warnings.length; w += 1) {
          mogrtWarnings.push(String(egResult.warnings[w]));
        }
      }
    }

    var controllerCount = mogrtComp.motionGraphicsTemplateControllerCount;
    if (typeof controllerCount === "number" && controllerCount === 0) {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "Composition has 0 Essential Graphics controllers; add at least one controller via ae_essential_graphics or essentialProperties before exporting a .mogrt",
      );
    }

    var outFile = new File(outputPath);
    var destFolder = outFile.parent;
    if (destFolder && !destFolder.exists) {
      destFolder.create();
    }

    var destDirFsName =
      destFolder && typeof destFolder.fsName === "string" && destFolder.fsName.length > 0
        ? destFolder.fsName
        : parentDirFromPath(outFile.fsName);

    var desiredTemplateName = "";
    if (typeof params.templateName === "string") {
      desiredTemplateName = sanitizeTemplateName(params.templateName);
    } else {
      var unencodedBase =
        typeof outFile.fsName === "string" && outFile.fsName.length > 0
          ? basenameFromPath(outFile.fsName)
          : "";
      var rawBase =
        unencodedBase.length > 0
          ? unencodedBase
          : typeof outFile.name === "string"
            ? outFile.name
            : "";
      desiredTemplateName = trimEs3(rawBase.replace(/\.mogrt$/i, ""));
    }

    if (desiredTemplateName.length === 0 || desiredTemplateName.toLowerCase() === "untitled") {
      desiredTemplateName = fallbackSafeCompTemplateName(mogrtComp.name);
    }

    mogrtComp.motionGraphicsTemplateName = desiredTemplateName;

    // Save AFTER mutating motionGraphicsTemplateName because AE marks project dirty on change
    if (mogrtProject.dirty === true && typeof mogrtProject.save === "function") {
      mogrtProject.save();
    }

    var dirEndsWithSep =
      destDirFsName.length > 0 &&
      (destDirFsName.charAt(destDirFsName.length - 1) === "/" ||
        destDirFsName.charAt(destDirFsName.length - 1) === "\\");
    var expectedOutPath =
      destDirFsName + (dirEndsWithSep ? "" : "/") + desiredTemplateName + ".mogrt";
    var expectedOutFile = new File(expectedOutPath);

    // Capture ALL comp metadata BEFORE export because AE can invalidate the CompItem handle
    var savedCompId = mogrtComp.id;
    void savedCompId;
    var savedCompName = mogrtComp.name;
    var savedWidth = mogrtComp.width;
    var savedHeight = mogrtComp.height;
    var savedFps = mogrtComp.frameRate > 0 ? mogrtComp.frameRate : 30;
    var savedDuration = mogrtComp.duration;
    var startedAtMs = new Date().getTime();

    var overwrite = params.overwrite !== false;
    var exported = false;
    var hasSuppressDialogs = typeof app.beginSuppressDialogs === "function";
    try {
      if (hasSuppressDialogs && app.beginSuppressDialogs) {
        app.beginSuppressDialogs();
      }
      exported = mogrtComp.exportAsMotionGraphicsTemplate(overwrite, destDirFsName);
    } finally {
      if (hasSuppressDialogs && typeof app.endSuppressDialogs === "function") {
        app.endSuppressDialogs(false);
      }
    }

    // Re-stat the expected output path without touching mogrtComp
    expectedOutFile = new File(expectedOutPath);
    var isFresh = true;
    if (expectedOutFile.modified && typeof expectedOutFile.modified.getTime === "function") {
      isFresh = expectedOutFile.modified.getTime() >= startedAtMs - 2000;
    }
    var fileFreshAndNonEmpty =
      Boolean(expectedOutFile.exists) &&
      typeof expectedOutFile.length === "number" &&
      expectedOutFile.length > 0 &&
      isFresh;

    if (!exported) {
      if (!fileFreshAndNonEmpty) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "After Effects failed to export Motion Graphics Template: " + expectedOutFile.fsName,
        );
      }
      mogrtWarnings.push(
        "exportAsMotionGraphicsTemplate returned false, but a fresh non-empty .mogrt file was written at " +
          expectedOutFile.fsName,
      );
    }

    return {
      compName: savedCompName,
      templateName: desiredTemplateName,
      outputPath: expectedOutFile.fsName,
      width: savedWidth,
      height: savedHeight,
      fps: savedFps,
      durationSec: savedDuration,
      exported: true,
      warnings: mogrtWarnings,
    };
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.render_overlay host mode: " + mode);
}
