/* eslint-disable no-var */
import {
  isArray,
  makeHostError,
  resolveComp,
  resolveLayer,
  type CompSelector,
  type LayerSelector,
} from "./introspect";
import { type UndoGroupOptions } from "./pro-motion";

var NUL_CHAR = String.fromCharCode(0);

function trimEs3(value: string): string {
  return value.replace(/^\s+|\s+$/g, "");
}

function readControllerCount(comp: AeCompItem): number {
  return typeof comp.motionGraphicsTemplateControllerCount === "number" &&
    comp.motionGraphicsTemplateControllerCount > 0
    ? comp.motionGraphicsTemplateControllerCount
    : 0;
}

function readTemplateName(comp: AeCompItem): string {
  return typeof comp.motionGraphicsTemplateName === "string" ? comp.motionGraphicsTemplateName : "";
}

function readControllers(comp: AeCompItem): Array<{ index: number; name: string }> {
  var count = readControllerCount(comp);
  var out: Array<{ index: number; name: string }> = [];
  for (var i = 1; i <= count; i += 1) {
    var name = "";
    if (typeof comp.getMotionGraphicsTemplateControllerName === "function") {
      try {
        name = String(comp.getMotionGraphicsTemplateControllerName(i));
      } catch (err) {
        void err;
        name = "";
      }
    }
    out.push({
      index: i,
      name: name,
    });
  }
  return out;
}

function hasControllerNamed(
  controllers: Array<{ index: number; name: string }>,
  targetName: string,
): boolean {
  for (var i = 0; i < controllers.length; i += 1) {
    if (controllers[i]!.name === targetName) {
      return true;
    }
  }
  return false;
}

function diffAddedControllerNames(
  beforeControllers: Array<{ index: number; name: string }>,
  afterControllers: Array<{ index: number; name: string }>,
): string[] {
  var counts: Record<string, number> = {};
  for (var b = 0; b < beforeControllers.length; b += 1) {
    var bName = beforeControllers[b]!.name;
    var prev = Object.prototype.hasOwnProperty.call(counts, bName) ? counts[bName]! : 0;
    counts[bName] = prev + 1;
  }

  var added: string[] = [];
  for (var a = 0; a < afterControllers.length; a += 1) {
    var aName = afterControllers[a]!.name;
    var remaining = Object.prototype.hasOwnProperty.call(counts, aName) ? counts[aName]! : 0;
    if (remaining > 0) {
      counts[aName] = remaining - 1;
    } else {
      added.push(aName);
    }
  }
  return added;
}

/**
 * Validates and trims a Motion Graphics Template name for ES3 host handlers.
 * Rejects empty strings, NUL bytes, path separators (`/` or `\`), and `..`.
 */
export function sanitizeTemplateName(raw: string): string {
  if (typeof raw !== "string") {
    throw makeHostError("ERR_INVALID_PARAMS", "templateName must be a string");
  }
  if (raw.indexOf(NUL_CHAR) !== -1) {
    throw makeHostError("ERR_INVALID_PARAMS", "templateName must not contain NUL bytes");
  }
  var trimmed = trimEs3(raw);
  if (trimmed.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "templateName must not be empty");
  }
  if (trimmed.indexOf("/") !== -1 || trimmed.indexOf("\\") !== -1 || trimmed.indexOf("..") !== -1) {
    throw makeHostError(
      "ERR_INVALID_PARAMS",
      "templateName must not contain path separators or '..'",
    );
  }
  return trimmed;
}

function resolvePropertyPathNode(layer: AeLayer, pathRaw: unknown): AePropertyBase {
  if (!isArray(pathRaw) || pathRaw.length === 0) {
    throw makeHostError("ERR_INVALID_PARAMS", "propertyPath must be a non-empty array");
  }
  var current: AePropertyBase | AeLayer | null = layer;
  for (var i = 0; i < pathRaw.length; i += 1) {
    var segment = pathRaw[i];
    if (typeof segment === "string" && segment.length > 0) {
      if (segment.indexOf(NUL_CHAR) !== -1) {
        throw makeHostError(
          "ERR_INVALID_PARAMS",
          "propertyPath segment must not contain NUL bytes",
        );
      }
      if (!current) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property segment not found: " + segment);
      }
      current = current.property(segment);
    } else if (
      typeof segment === "number" &&
      isFinite(segment) &&
      segment >= 1 &&
      Math.floor(segment) === segment
    ) {
      if (!current) {
        throw makeHostError("ERR_HOST_EXECUTION", "Property index not found: " + String(segment));
      }
      current = current.property(segment);
    } else {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "propertyPath segment must be a non-empty string or 1-based positive integer",
      );
    }
  }
  if (!current) {
    throw makeHostError("ERR_HOST_EXECUTION", "Target property path not found on layer");
  }
  return current as AePropertyBase;
}

function autoDrillEffectGroup(node: AePropertyBase, comp: AeCompItem): AePropertyBase {
  var isGroup = node.propertyType !== PropertyType.PROPERTY;
  if (!isGroup) {
    return node;
  }
  var canDirect =
    typeof node.canAddToMotionGraphicsTemplate === "function" &&
    node.canAddToMotionGraphicsTemplate(comp) === true;
  if (canDirect) {
    return node;
  }

  var group = node as AePropertyGroup;
  var count = typeof group.numProperties === "number" ? group.numProperties : 0;
  if (count <= 0) {
    return node;
  }

  var fallbackChild: AePropertyBase | null = null;
  for (var i = 1; i <= count; i += 1) {
    var child = group.property(i);
    if (!child || child.propertyType !== PropertyType.PROPERTY) {
      continue;
    }
    if (
      typeof child.canAddToMotionGraphicsTemplate === "function" &&
      child.canAddToMotionGraphicsTemplate(comp) === true
    ) {
      return child;
    }
    if (
      !fallbackChild &&
      (typeof child.addToMotionGraphicsTemplateAs === "function" ||
        typeof child.addToMotionGraphicsTemplate === "function")
    ) {
      fallbackChild = child;
    }
  }

  return fallbackChild ? fallbackChild : node;
}

function buildResultPayload(
  comp: AeCompItem,
  added: string[],
  warnings: string[],
): Record<string, unknown> {
  var controllers = readControllers(comp);
  return {
    compName: comp.name,
    templateName: readTemplateName(comp),
    controllerCount: controllers.length,
    controllers: controllers,
    added: added,
    warnings: warnings,
  };
}

/**
 * Handles `ae.essential_graphics` actions (`list`, `set_template_name`,
 * `rename_controller`, and `add_properties`) with ES3-safe undo scoping.
 */
export function handleEssentialGraphics(
  params: Record<string, unknown>,
  options?: UndoGroupOptions,
): Record<string, unknown> {
  var comp = resolveComp(params as CompSelector);
  var action = typeof params.action === "string" ? params.action : "list";

  if (action === "list") {
    return buildResultPayload(comp, [], []);
  }

  var manageUndo = !(options && options.skipUndoGroup);

  if (action === "set_template_name") {
    var nextTemplateName = sanitizeTemplateName(String(params.templateName || ""));
    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.essential_graphics");
    }
    try {
      comp.motionGraphicsTemplateName = nextTemplateName;
      return buildResultPayload(comp, [], []);
    } finally {
      if (manageUndo) {
        app.endUndoGroup();
      }
    }
  }

  if (action === "rename_controller") {
    var countNow = readControllerCount(comp);
    var controllerIndex = params.controllerIndex;
    if (
      typeof controllerIndex !== "number" ||
      !isFinite(controllerIndex) ||
      Math.floor(controllerIndex) !== controllerIndex ||
      controllerIndex < 1 ||
      controllerIndex > countNow
    ) {
      throw makeHostError(
        "ERR_INVALID_PARAMS",
        "controllerIndex out of range (1.." + String(countNow) + ")",
      );
    }
    if (typeof params.newName !== "string" || params.newName.indexOf(NUL_CHAR) !== -1) {
      throw makeHostError("ERR_INVALID_PARAMS", "newName must be a valid non-empty string");
    }
    var trimmedNewName = trimEs3(params.newName);
    if (trimmedNewName.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "newName must not be empty");
    }
    if (typeof comp.setMotionGraphicsControllerName !== "function") {
      throw makeHostError(
        "ERR_HOST_EXECUTION",
        "After Effects host does not support comp.setMotionGraphicsControllerName",
      );
    }

    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.essential_graphics");
    }
    try {
      comp.setMotionGraphicsControllerName(controllerIndex, trimmedNewName);
      return buildResultPayload(comp, [], []);
    } finally {
      if (manageUndo) {
        app.endUndoGroup();
      }
    }
  }

  if (action === "add_properties") {
    if (!isArray(params.properties) || params.properties.length === 0) {
      throw makeHostError("ERR_INVALID_PARAMS", "properties must be a non-empty array");
    }

    var hasTemplateOverride =
      Object.prototype.hasOwnProperty.call(params, "templateName") &&
      params.templateName !== undefined;
    var sanitizedOverride = "";
    if (hasTemplateOverride) {
      if (typeof params.templateName !== "string") {
        throw makeHostError("ERR_INVALID_PARAMS", "templateName must be a string");
      }
      sanitizedOverride = sanitizeTemplateName(params.templateName);
    }

    var props = params.properties;
    var warnings: string[] = [];

    if (manageUndo) {
      app.beginUndoGroup("Pulse: ae.essential_graphics");
    }
    try {
      if (hasTemplateOverride) {
        comp.motionGraphicsTemplateName = sanitizedOverride;
      }

      var beforeControllers = readControllers(comp);

      // Iterate in reverse order because AE prepends newly added controllers at index 1
      for (var i = props.length - 1; i >= 0; i -= 1) {
        var rawItem = props[i];
        if (!rawItem || typeof rawItem !== "object") {
          throw makeHostError(
            "ERR_INVALID_PARAMS",
            "Essential Graphics property entry at index " + String(i) + " must be an object",
          );
        }
        var item = rawItem as Record<string, unknown>;
        var layer = resolveLayer(comp, item as LayerSelector);

        var controllerName = "";
        if (typeof item.controllerName === "string") {
          if (item.controllerName.indexOf(NUL_CHAR) !== -1) {
            throw makeHostError("ERR_INVALID_PARAMS", "controllerName must not contain NUL bytes");
          }
          controllerName = trimEs3(item.controllerName);
        }

        if (item.mediaReplacement === true) {
          var countBeforeMedia = readControllerCount(comp);
          var mediaOk = false;
          var usedMediaFallback = false;
          if (
            controllerName.length > 0 &&
            typeof layer.addToMotionGraphicsTemplateAs === "function"
          ) {
            mediaOk = layer.addToMotionGraphicsTemplateAs(comp, controllerName);
          } else if (typeof layer.addToMotionGraphicsTemplate === "function") {
            mediaOk = layer.addToMotionGraphicsTemplate(comp);
            usedMediaFallback = true;
          } else {
            throw makeHostError(
              "ERR_HOST_EXECUTION",
              "Layer '" +
                layer.name +
                "' does not support Essential Graphics media replacement in this After Effects host",
            );
          }
          if (!mediaOk) {
            throw makeHostError(
              "ERR_HOST_EXECUTION",
              "Failed to add media replacement controller for layer '" + layer.name + "'",
            );
          }
          if (
            usedMediaFallback &&
            controllerName.length > 0 &&
            readControllerCount(comp) > countBeforeMedia &&
            typeof comp.setMotionGraphicsControllerName === "function"
          ) {
            comp.setMotionGraphicsControllerName(1, controllerName);
          }
          continue;
        }

        var resolvedNode = resolvePropertyPathNode(layer, item.propertyPath);
        var targetProp = autoDrillEffectGroup(resolvedNode, comp);
        var expectedName =
          controllerName.length > 0 ? controllerName : String(targetProp.name || "");

        if (
          typeof targetProp.canAddToMotionGraphicsTemplate === "function" &&
          !targetProp.canAddToMotionGraphicsTemplate(comp)
        ) {
          var currentControllers = readControllers(comp);
          if (hasControllerNamed(currentControllers, expectedName)) {
            warnings.push(
              "Property '" +
                expectedName +
                "' is already present in Essential Graphics; skipped duplicate add",
            );
            continue;
          }
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "Property '" +
              String(targetProp.name || targetProp.matchName) +
              "' cannot be added to Essential Graphics",
          );
        }

        var countBeforeItem = readControllerCount(comp);
        var addOk = false;
        var usedPlainAdd = false;

        if (
          controllerName.length > 0 &&
          typeof targetProp.addToMotionGraphicsTemplateAs === "function"
        ) {
          addOk = targetProp.addToMotionGraphicsTemplateAs(comp, controllerName);
        } else if (typeof targetProp.addToMotionGraphicsTemplate === "function") {
          addOk = targetProp.addToMotionGraphicsTemplate(comp);
          usedPlainAdd = true;
        } else if (typeof targetProp.addToMotionGraphicsTemplateAs === "function") {
          addOk = targetProp.addToMotionGraphicsTemplateAs(comp, expectedName);
        } else {
          throw makeHostError(
            "ERR_HOST_EXECUTION",
            "Property '" +
              String(targetProp.name || targetProp.matchName) +
              "' does not support addToMotionGraphicsTemplate in this After Effects host",
          );
        }

        var countAfterItem = readControllerCount(comp);
        if (!addOk && countAfterItem <= countBeforeItem) {
          var afterCheck = readControllers(comp);
          if (hasControllerNamed(afterCheck, expectedName)) {
            warnings.push(
              "Property '" + expectedName + "' appears to already be added to Essential Graphics",
            );
          } else {
            warnings.push("addToMotionGraphicsTemplate returned false for '" + expectedName + "'");
          }
          continue;
        }

        if (
          usedPlainAdd &&
          controllerName.length > 0 &&
          countAfterItem > countBeforeItem &&
          typeof comp.setMotionGraphicsControllerName === "function"
        ) {
          comp.setMotionGraphicsControllerName(1, controllerName);
        }
      }

      var afterControllers = readControllers(comp);
      var added = diffAddedControllerNames(beforeControllers, afterControllers);
      return {
        compName: comp.name,
        templateName: readTemplateName(comp),
        controllerCount: afterControllers.length,
        controllers: afterControllers,
        added: added,
        warnings: warnings,
      };
    } finally {
      if (manageUndo) {
        app.endUndoGroup();
      }
    }
  }

  throw makeHostError("ERR_INVALID_PARAMS", "Unsupported ae.essential_graphics action: " + action);
}
