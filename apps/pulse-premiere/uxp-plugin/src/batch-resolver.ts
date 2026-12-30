import { PREMIERE_METHODS, PulseError } from "@pulse/protocol";

export interface CompletedBatchStep {
  id?: string;
  result: unknown;
  failed?: boolean;
}

interface PathToken {
  kind: "prop" | "index";
  key: string;
  index: number;
}

interface ParsedStepRef {
  raw: string;
  targetKind: "index" | "id";
  stepIndex: number;
  stepId: string;
  tokens: PathToken[];
}

const NON_NEG_INT_RE = /^\d+$/;
const STEP_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SHORTHAND_REF_RE = /^\$([A-Za-z_][A-Za-z0-9_-]*)\.(.*)$/;
const PROP_CHAR_RE = /^[A-Za-z0-9_]$/;

function isForbiddenKey(key: string): boolean {
  return key === "__proto__" || key === "prototype" || key === "constructor";
}

function readPropSegment(pathStr: string, startPos: number): { prop: string; nextPos: number } {
  let pos = startPos;
  while (pos < pathStr.length && PROP_CHAR_RE.test(pathStr.charAt(pos))) {
    pos += 1;
  }
  return {
    prop: pathStr.slice(startPos, pos),
    nextPos: pos,
  };
}

function parseFieldPath(pathStr: string, rawRef: string): PathToken[] {
  if (pathStr.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${rawRef}`);
  }

  const tokens: PathToken[] = [];
  const first = readPropSegment(pathStr, 0);
  if (first.prop.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${rawRef}`);
  }
  if (isForbiddenKey(first.prop)) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Forbidden property key '${first.prop}' in step reference: ${rawRef}`,
    );
  }
  tokens.push({ kind: "prop", key: first.prop, index: -1 });

  let pos = first.nextPos;
  while (pos < pathStr.length) {
    const ch = pathStr.charAt(pos);
    if (ch === "[") {
      const closePos = pathStr.indexOf("]", pos + 1);
      if (closePos < 0) {
        throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${rawRef}`);
      }
      const idxStr = pathStr.slice(pos + 1, closePos);
      if (!NON_NEG_INT_RE.test(idxStr)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Invalid array index in step reference: ${rawRef}`,
        );
      }
      const idxNum = Number.parseInt(idxStr, 10);
      if (!Number.isFinite(idxNum) || idxNum < 0) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Invalid array index in step reference: ${rawRef}`,
        );
      }
      tokens.push({ kind: "index", key: idxStr, index: idxNum });
      pos = closePos + 1;
    } else if (ch === ".") {
      const seg = readPropSegment(pathStr, pos + 1);
      if (seg.prop.length === 0) {
        throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${rawRef}`);
      }
      if (isForbiddenKey(seg.prop)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Forbidden property key '${seg.prop}' in step reference: ${rawRef}`,
        );
      }
      tokens.push({ kind: "prop", key: seg.prop, index: -1 });
      pos = seg.nextPos;
    } else {
      throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${rawRef}`);
    }
  }

  return tokens;
}

function parseStepRef(value: string): ParsedStepRef | null {
  if (value.length === 0 || value.charAt(0) !== "$") {
    return null;
  }

  if (value === "$steps") {
    throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${value}`);
  }

  if (value.startsWith("$steps[")) {
    const closeBracket = value.indexOf("]", 7);
    if (closeBracket < 0) {
      throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${value}`);
    }
    const idxStr = value.slice(7, closeBracket);
    if (!NON_NEG_INT_RE.test(idxStr)) {
      throw new PulseError("ERR_INVALID_PARAMS", `Invalid step index in step reference: ${value}`);
    }
    const stepIndex = Number.parseInt(idxStr, 10);
    if (!Number.isFinite(stepIndex) || stepIndex < 0) {
      throw new PulseError("ERR_INVALID_PARAMS", `Invalid step index in step reference: ${value}`);
    }
    if (closeBracket + 1 >= value.length || value.charAt(closeBracket + 1) !== ".") {
      throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${value}`);
    }
    const indexedFieldPath = value.slice(closeBracket + 2);
    return {
      raw: value,
      targetKind: "index",
      stepIndex,
      stepId: "",
      tokens: parseFieldPath(indexedFieldPath, value),
    };
  }

  if (value.startsWith("$steps.")) {
    const dotPos = value.indexOf(".", 7);
    if (dotPos < 0) {
      throw new PulseError("ERR_INVALID_PARAMS", `Malformed step reference: ${value}`);
    }
    const namedId = value.slice(7, dotPos);
    if (!STEP_ID_RE.test(namedId) || isForbiddenKey(namedId)) {
      throw new PulseError("ERR_INVALID_PARAMS", `Invalid step id in step reference: ${value}`);
    }
    const namedFieldPath = value.slice(dotPos + 1);
    return {
      raw: value,
      targetKind: "id",
      stepIndex: -1,
      stepId: namedId,
      tokens: parseFieldPath(namedFieldPath, value),
    };
  }

  const shorthandMatch = SHORTHAND_REF_RE.exec(value);
  if (shorthandMatch?.[1]) {
    const shortId = shorthandMatch[1];
    if (isForbiddenKey(shortId)) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Forbidden property key '${shortId}' in step reference: ${value}`,
      );
    }
    const shortFieldPath = shorthandMatch[2] ?? "";
    return {
      raw: value,
      targetKind: "id",
      stepIndex: -1,
      stepId: shortId,
      tokens: parseFieldPath(shortFieldPath, value),
    };
  }

  return null;
}

function validateRefsInValue(value: unknown, definedIds: Set<string>, stepIndex: number): void {
  if (typeof value === "string") {
    const parsed = parseStepRef(value);
    if (!parsed) {
      return;
    }
    if (parsed.targetKind === "index") {
      if (parsed.stepIndex >= stepIndex) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Forward or self step reference '${value}' in batch step ${stepIndex}`,
        );
      }
    } else if (!definedIds.has(parsed.stepId)) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Unknown or forward step reference '${value}' in batch step ${stepIndex}`,
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      validateRefsInValue(item, definedIds, stepIndex);
    }
    return;
  }

  if (value !== null && typeof value === "object") {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Forbidden parameter key '${key}' in batch step ${stepIndex}`,
        );
      }
      validateRefsInValue(val, definedIds, stepIndex);
    }
  }
}

function resolveParsedRef(parsed: ParsedStepRef, completedSteps: CompletedBatchStep[]): unknown {
  let targetStep: CompletedBatchStep | undefined;

  if (parsed.targetKind === "index") {
    if (parsed.stepIndex < 0 || parsed.stepIndex >= completedSteps.length) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Referenced prior step [${parsed.stepIndex}] has no result for '${parsed.raw}'`,
      );
    }
    targetStep = completedSteps[parsed.stepIndex];
  } else {
    targetStep = completedSteps.find((s) => s.id === parsed.stepId);
    if (!targetStep) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Referenced prior step '${parsed.stepId}' has no result for '${parsed.raw}'`,
      );
    }
  }

  if (!targetStep || targetStep.failed) {
    throw new PulseError("ERR_HOST_EXECUTION", `Referenced prior step failed for '${parsed.raw}'`);
  }

  let current: unknown = targetStep.result;
  for (const token of parsed.tokens) {
    if (token.kind === "index") {
      if (!Array.isArray(current) || token.index < 0 || token.index >= current.length) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Step reference array index out of bounds: ${parsed.raw}`,
        );
      }
      current = current[token.index];
    } else {
      if (isForbiddenKey(token.key)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Forbidden property key '${token.key}' in step reference: ${parsed.raw}`,
        );
      }
      if (
        current === null ||
        typeof current !== "object" ||
        !Object.prototype.hasOwnProperty.call(current, token.key)
      ) {
        throw new PulseError("ERR_INVALID_PARAMS", `Step reference field not found: ${parsed.raw}`);
      }
      current = (current as Record<string, unknown>)[token.key];
    }
  }

  if (current === undefined) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Step reference resolved to undefined: ${parsed.raw}`,
    );
  }

  return current;
}

function substituteValue(value: unknown, completedSteps: CompletedBatchStep[]): unknown {
  if (typeof value === "string") {
    const parsed = parseStepRef(value);
    if (parsed) {
      return resolveParsedRef(parsed, completedSteps);
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => substituteValue(item, completedSteps));
  }

  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenKey(key)) {
        throw new PulseError("ERR_INVALID_PARAMS", `Forbidden parameter key '${key}'`);
      }
      out[key] = substituteValue(val, completedSteps);
    }
    return out;
  }

  return value;
}

/**
 * Validates all batch steps upfront before starting any checkpoint or Premiere transaction.
 * Rejects nested `premiere.batch_execute`, dynamic `$...` indirection in `params.action`,
 * prototype-pollution path segments, duplicate/invalid step IDs, and forward/self references.
 */
export function validateBatchStepsUpfront(
  steps: Array<{ id?: string; method: string; params: Record<string, unknown> }>,
): void {
  const definedIds = new Set<string>();

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.method === PREMIERE_METHODS.BATCH_EXECUTE) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Nested ${PREMIERE_METHODS.BATCH_EXECUTE} is not allowed (step index ${i})`,
      );
    }
    if (typeof step.params.action === "string" && step.params.action.startsWith("$")) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Step references are not permitted in 'action' parameter (step index ${i})`,
      );
    }

    validateRefsInValue(step.params, definedIds, i);

    if (step.id !== undefined) {
      if (step.id === "steps" || isForbiddenKey(step.id) || !STEP_ID_RE.test(step.id)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Invalid batch step id '${step.id}' at index ${i}`,
        );
      }
      if (definedIds.has(step.id)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Duplicate batch step id '${step.id}' at index ${i}`,
        );
      }
      definedIds.add(step.id);
    }
  }
}

/**
 * Resolves `$steps[i].<path>`, `$steps.<id>.<path>`, and `$<id>.<path>` references
 * across a batch step's params against prior completed step results.
 * Blocks `__proto__`/`prototype`/`constructor` path segments and any `$...` in `params.action`.
 */
export function resolveBatchStepParams(
  params: unknown,
  completedSteps: CompletedBatchStep[],
): unknown {
  if (params !== null && typeof params === "object" && !Array.isArray(params)) {
    const actionVal = (params as Record<string, unknown>).action;
    if (typeof actionVal === "string" && actionVal.startsWith("$")) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "Step references are not permitted in 'action' parameter",
      );
    }
  }

  return substituteValue(params, completedSteps);
}
