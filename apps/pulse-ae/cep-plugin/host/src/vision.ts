/* eslint-disable no-var */
import { handleEssentialGraphics, sanitizeTemplateName } from "./essential-graphics";
import {
  enterSuppressDialogs,
  exitSuppressDialogs,
  isArray,
  isCompItem,
  makeHostError,
  requireProject,
  resolveComp,
  type CompSelector,
} from "./introspect";

function trimEs3(value: string): string {
  return value.replace(/^\s+|\s+$/g, "");
}

function basenameFromPath(fsPath: string): string {
  var idxSlash = fsPath.lastIndexOf("/");
  var idxBack = fsPath.lastIndexOf("\\");
  var idx = idxSlash > idxBack ? idxSlash : idxBack;
  return idx >= 0 ? fsPath.slice(idx + 1) : fsPath;
}

function parentDirFromPath(fsPath: string): string {
  var idxSlash = fsPath.lastIndexOf("/");
  var idxBack = fsPath.lastIndexOf("\\");
  var idx = idxSlash > idxBack ? idxSlash : idxBack;
  return idx >= 0 ? fsPath.slice(0, idx) : "";
}

function fallbackSafeCompTemplateName(rawName: string): string {
  var cleaned = "";
  for (var i = 0; i < rawName.length; i += 1) {
    var ch = rawName.charAt(i);
    var code = rawName.charCodeAt(i);
    if (ch === "\\" || ch === "/" || code === 0) {
      cleaned += "_";
    } else {
      cleaned += ch;
    }
  }
  cleaned = cleaned.replace(/\.\./g, "_");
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

function normalizeFsPathForCompare(rawPath: string): string {
  var s = rawPath.replace(/\\/g, "/");
  var hasDrive = /^[A-Za-z]:\//.test(s);
  var hasBackslash = rawPath.indexOf("\\") !== -1;
  if (s.indexOf("//") === 0) {
    s = "//" + s.slice(2).replace(/\/+/g, "/");
  } else {
    s = s.replace(/\/+/g, "/");
  }
  if (hasDrive || hasBackslash) {
    return s.toLowerCase();
  }
  return s;
}

function readMissingFootagePath(source: AeSourceItem): string {
  if (source.file && typeof source.file.fsName === "string") {
    return source.file.fsName;
  }
  if (
    source.mainSource &&
    source.mainSource.file &&
    typeof source.mainSource.file.fsName === "string"
  ) {
    return source.mainSource.file.fsName;
  }
  return "";
}

function collectMissingFootage(
  comp: AeCompItem,
  out: Array<Record<string, unknown>>,
  depth: number,
): void {
  var count = typeof comp.numLayers === "number" && isFinite(comp.numLayers) ? comp.numLayers : 0;
  for (var i = 1; i <= count; i += 1) {
    var layer = comp.layer(i);
    if (!layer || !layer.enabled) {
      continue;
    }
    var source = layer.source;
    if (!source) {
      continue;
    }
    if (source.footageMissing === true) {
      out.push({
        layerName: String(layer.name || ""),
        itemName: typeof source.name === "string" ? source.name : "",
        path: readMissingFootagePath(source),
      });
      continue;
    }
    if (depth === 0 && isCompItem(source as unknown as AeItem)) {
      collectMissingFootage(source as unknown as AeCompItem, out, depth + 1);
    }
  }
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

function selectH264OutputModuleTemplate(templates: string[]): string | null {
  var h264Re = /h\.?264/i;
  var matchSettingsRe = /match render settings/i;
  var mp4Re = /\bmp4\b/i;

  for (var i = 0; i < templates.length; i += 1) {
    var tpl = templates[i]!;
    if (h264Re.test(tpl) && matchSettingsRe.test(tpl)) {
      return tpl;
    }
  }
  for (var j = 0; j < templates.length; j += 1) {
    var tpl2 = templates[j]!;
    if (h264Re.test(tpl2)) {
      return tpl2;
    }
  }
  for (var k = 0; k < templates.length; k += 1) {
    var tpl3 = templates[k]!;
    if (mp4Re.test(tpl3)) {
      return tpl3;
    }
  }
  return null;
}

export function handleRenderOverlay(params: Record<string, unknown>): Record<string, unknown> {
  var mode = typeof params.mode === "string" ? params.mode : "";

  if (mode === "preflight_render") {
    var preflightComp = resolveComp(params as CompSelector);
    var missingFootage: Array<Record<string, unknown>> = [];
    collectMissingFootage(preflightComp, missingFootage, 0);

    var rqCollisions: Array<Record<string, unknown>> = [];
    var targetOutputPath = typeof params.outputPath === "string" ? params.outputPath : "";
    if (targetOutputPath.length > 0) {
      var rqProject = requireProject();
      var rq = rqProject.renderQueue;
      if (rq) {
        var normTarget = normalizeFsPathForCompare(targetOutputPath);
        var doneStatus: number | null = null;
        if (
          typeof RQItemStatus !== "undefined" &&
          RQItemStatus &&
          typeof RQItemStatus.DONE === "number"
        ) {
          doneStatus = RQItemStatus.DONE;
        }
        var numRqItems = typeof rq.numItems === "number" && isFinite(rq.numItems) ? rq.numItems : 0;
        for (var r = 1; r <= numRqItems; r += 1) {
          var rqEntry: AeRenderQueueItem | null | undefined = null;
          if (typeof rq.item === "function") {
            rqEntry = rq.item(r);
          } else if (rq.items) {
            rqEntry = rq.items[r];
          }
          if (!rqEntry) {
            continue;
          }
          if (doneStatus !== null && rqEntry.status === doneStatus) {
            continue;
          }
          var numOms = 1;
          if (typeof rqEntry.numOutputModules === "number" && isFinite(rqEntry.numOutputModules)) {
            numOms = rqEntry.numOutputModules;
          }
          for (var m = 1; m <= numOms; m += 1) {
            var outMod: AeOutputModule | null | undefined = null;
            try {
              outMod = rqEntry.outputModule(m);
            } catch (omErr) {
              void omErr;
              outMod = null;
            }
            if (!outMod || !outMod.file || typeof outMod.file.fsName !== "string") {
              continue;
            }
            if (outMod.file.fsName.length === 0) {
              continue;
            }
            if (normalizeFsPathForCompare(outMod.file.fsName) === normTarget) {
              rqCollisions.push({
                rqIndex: r,
                status: typeof rqEntry.status === "number" ? rqEntry.status : null,
                outputModuleIndex: m,
                outputPath: outMod.file.fsName,
              });
            }
          }
        }
      }
    }

    return {
      compName: preflightComp.name,
      missingFootage: missingFootage,
      rqCollisions: rqCollisions,
    };
  }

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
      var rawBase = unencodedBase;
      if (rawBase.length === 0 && typeof outFile.name === "string") {
        rawBase = outFile.name;
      }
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
    var suppressedHere = enterSuppressDialogs();
    try {
      exported = mogrtComp.exportAsMotionGraphicsTemplate(overwrite, destDirFsName);
    } finally {
      exitSuppressDialogs(suppressedHere);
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

  if (mode === "render_preview_clip") {
    var previewOutputPath = typeof params.outputPath === "string" ? params.outputPath : "";
    if (previewOutputPath.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "outputPath is required for render_preview_clip");
    }
    var startSec =
      typeof params.startSec === "number" && isFinite(params.startSec) && params.startSec >= 0
        ? params.startSec
        : 0;
    var durationSec =
      typeof params.durationSec === "number" &&
      isFinite(params.durationSec) &&
      params.durationSec > 0
        ? params.durationSec
        : 0;
    if (durationSec <= 0) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "durationSec must be a positive finite number for render_preview_clip",
      );
    }

    var previewProject = requireProject();
    var previewComp = resolveComp(params as CompSelector);
    var previewRq = previewProject.renderQueue;
    if (
      !previewRq ||
      !previewRq.items ||
      typeof previewRq.items.add !== "function" ||
      typeof previewRq.render !== "function"
    ) {
      throw makeHostError("ERR_HOST_EXECUTION", "After Effects renderQueue is unavailable");
    }

    var previewQueuedStatus: number | null = null;
    var previewDoneStatus: number | null = null;
    if (typeof RQItemStatus !== "undefined" && RQItemStatus) {
      if (typeof RQItemStatus.QUEUED === "number") {
        previewQueuedStatus = RQItemStatus.QUEUED;
      }
      if (typeof RQItemStatus.DONE === "number") {
        previewDoneStatus = RQItemStatus.DONE;
      }
    }

    var compDur =
      typeof previewComp.duration === "number" &&
      isFinite(previewComp.duration) &&
      previewComp.duration > 0
        ? previewComp.duration
        : 0;
    var compFrameDur =
      typeof previewComp.frameRate === "number" &&
      isFinite(previewComp.frameRate) &&
      previewComp.frameRate > 0
        ? 1 / previewComp.frameRate
        : 0;
    if (compDur > 0) {
      if (startSec >= compDur) {
        if (compFrameDur > 0 && compDur > compFrameDur) {
          startSec = compDur - compFrameDur;
        } else {
          startSec = 0;
        }
      }
      var maxAllowedDur = compDur - startSec;
      if (durationSec > maxAllowedDur) {
        durationSec = maxAllowedDur;
      }
    }

    var savedRenderFlags: Array<{ item: AeRenderQueueItem; prevRender: boolean }> = [];
    var tempRqItem: AeRenderQueueItem | null = null;
    try {
      var existingRqCount =
        typeof previewRq.numItems === "number" && isFinite(previewRq.numItems)
          ? previewRq.numItems
          : 0;
      for (var pIdx = 1; pIdx <= existingRqCount; pIdx += 1) {
        var existingEntry: AeRenderQueueItem | null | undefined = null;
        if (typeof previewRq.item === "function") {
          existingEntry = previewRq.item(pIdx);
        } else if (previewRq.items) {
          existingEntry = previewRq.items[pIdx];
        }
        if (!existingEntry) {
          continue;
        }
        if (previewDoneStatus !== null && existingEntry.status === previewDoneStatus) {
          continue;
        }
        var hasQueuedStatus =
          previewQueuedStatus !== null && existingEntry.status === previewQueuedStatus;
        var isQueued = existingEntry.render === true || hasQueuedStatus;
        if (isQueued) {
          savedRenderFlags.push({
            item: existingEntry,
            prevRender: existingEntry.render === true,
          });
          try {
            existingEntry.render = false;
          } catch (disableErr) {
            void disableErr;
          }
        }
      }

      tempRqItem = previewRq.items.add(previewComp);
      tempRqItem.timeSpanStart = startSec;
      tempRqItem.timeSpanDuration = durationSec;

      var previewOm = tempRqItem.outputModule(1);
      var omTemplates: string[] = [];
      var rawOmTemplates = previewOm && previewOm.templates ? previewOm.templates : null;
      if (rawOmTemplates && typeof rawOmTemplates.length === "number") {
        for (var ti = 0; ti < rawOmTemplates.length; ti += 1) {
          var omTpl = rawOmTemplates[ti];
          if (typeof omTpl === "string" && omTpl.length > 0) {
            omTemplates.push(omTpl);
          }
        }
      }

      var chosenTemplate = selectH264OutputModuleTemplate(omTemplates);
      if (!chosenTemplate) {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "No H.264 output module template available in After Effects Render Queue for unsaved/dirty preview capture",
        );
      }
      if (typeof previewOm.applyTemplate !== "function") {
        throw makeHostError(
          "ERR_HOST_EXECUTION",
          "After Effects output module does not support applyTemplate()",
        );
      }
      previewOm.applyTemplate(chosenTemplate);

      var previewOutFile = new File(previewOutputPath);
      var previewDestFolder = previewOutFile.parent;
      if (previewDestFolder && !previewDestFolder.exists) {
        previewDestFolder.create();
      }
      previewOm.file = previewOutFile;

      var previewSuppressed = enterSuppressDialogs();
      try {
        previewRq.render();
      } finally {
        exitSuppressDialogs(previewSuppressed);
      }

      var finalPreviewPath =
        typeof previewOutFile.fsName === "string" && previewOutFile.fsName.length > 0
          ? previewOutFile.fsName
          : previewOutputPath;

      return {
        compName: previewComp.name,
        outputPath: finalPreviewPath,
        outputModuleTemplate: chosenTemplate,
        width: previewComp.width,
        height: previewComp.height,
        startSec: startSec,
        durationSec: durationSec,
        rendered: true,
      };
    } finally {
      if (tempRqItem && typeof tempRqItem.remove === "function") {
        try {
          tempRqItem.remove();
        } catch (removeTempErr) {
          void removeTempErr;
        }
      }
      for (var ri = 0; ri < savedRenderFlags.length; ri += 1) {
        var saved = savedRenderFlags[ri]!;
        try {
          saved.item.render = saved.prevRender;
        } catch (restoreErr) {
          void restoreErr;
        }
      }
    }
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.render_overlay host mode: " + mode);
}
