import { lstat } from "node:fs/promises";
import path from "node:path";
import { PulseError } from "@pulse/protocol";

export const MAX_JSON_PLAN_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface ParseBoundedJsonPlanOptions<T = unknown> {
  maxBytes?: number;
  validate?: (value: unknown) => T;
}

export interface CanvasResolution {
  width: number;
  height: number;
}

export interface MediaResolutionSource {
  id?: string;
  path: string;
  width: number;
  height: number;
}

export interface ResolutionMatchOptions {
  aspectRatioTolerance?: number; // default 0.02 (2% relative diff)
  maxUpscaleFactor?: number; // default 2.0 (warn or error if target/source > 2x)
  strict?: boolean; // default false: mismatches emit warnings; if true, mismatches become errors
}

export interface ResolutionMatchResult {
  valid: boolean;
  matched: boolean;
  errors: string[];
  warnings: string[];
}

export interface AssertNoClobberOptions {
  overwrite?: boolean;
}

export interface ResolveNoClobberOptions {
  maxAttempts?: number;
}

const DEFAULT_ASPECT_RATIO_TOLERANCE = 0.02;
const DEFAULT_MAX_UPSCALE_FACTOR = 2.0;
const DEFAULT_NO_CLOBBER_MAX_ATTEMPTS = 100;

function assertValidOutputPath(outputPath: string): void {
  if (typeof outputPath !== "string" || outputPath.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "outputPath must be a non-empty string");
  }
  if (outputPath.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "outputPath must not contain NUL bytes");
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function tryLstat(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Decodes raw bytes strictly as UTF-8, stripping a single leading UTF-8 BOM if present,
 * rejecting any invalid UTF-8 byte sequence and any embedded NUL byte.
 */
export function decodeStrictUtf8(input: Uint8Array | Buffer): string {
  if (!(input instanceof Uint8Array)) {
    throw new PulseError("ERR_INVALID_PARAMS", "Input must be a Uint8Array or Buffer");
  }

  let decoded: string;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    decoded = decoder.decode(input);
  } catch (err) {
    throw new PulseError("ERR_INVALID_PARAMS", "Input is not valid UTF-8", undefined, {
      cause: err,
    });
  }

  if (decoded.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "Input must not contain embedded NUL bytes");
  }

  return decoded;
}

/**
 * Enforces a hard byte cap (default 2 MiB) BEFORE UTF-8 decoding and JSON parsing,
 * then strictly decodes UTF-8, rejects NUL bytes, parses JSON, and runs an optional validator.
 */
export function parseBoundedJsonPlan<T = unknown>(
  input: string | Uint8Array | Buffer,
  opts: ParseBoundedJsonPlanOptions<T> = {},
): T {
  const maxBytes = opts.maxBytes ?? MAX_JSON_PLAN_BYTES;
  if (!isPositiveInteger(maxBytes)) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxBytes must be a positive finite integer");
  }

  let byteLength: number;
  if (typeof input === "string") {
    byteLength = Buffer.byteLength(input, "utf8");
  } else if (input instanceof Uint8Array) {
    byteLength = input.byteLength;
  } else {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "JSON plan input must be a string, Uint8Array, or Buffer",
    );
  }

  if (byteLength > maxBytes) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `JSON plan exceeds maximum allowed size (${byteLength} bytes > ${maxBytes} bytes)`,
      { byteLength, maxBytes },
    );
  }

  let text: string;
  if (typeof input === "string") {
    if (input.includes("\0")) {
      throw new PulseError("ERR_INVALID_PARAMS", "Input must not contain embedded NUL bytes");
    }
    text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  } else {
    text = decodeStrictUtf8(input);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid JSON plan: ${detail}`, undefined, {
      cause: err,
    });
  }

  if (opts.validate !== undefined) {
    if (typeof opts.validate !== "function") {
      throw new PulseError("ERR_INVALID_PARAMS", "validate must be a function");
    }
    return opts.validate(parsed);
  }

  return parsed as T;
}

/**
 * Preflights media source resolutions against a target canvas resolution.
 * Invalid dimensions or empty/NUL paths always produce errors. Aspect-ratio
 * mismatches and excessive upscaling produce warnings by default, or errors when `strict: true`.
 */
export function validateResolutionMatch(
  target: CanvasResolution,
  sources: MediaResolutionSource[],
  opts: ResolutionMatchOptions = {},
): ResolutionMatchResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let matched = true;

  const aspectRatioTolerance = opts.aspectRatioTolerance ?? DEFAULT_ASPECT_RATIO_TOLERANCE;
  const maxUpscaleFactor = opts.maxUpscaleFactor ?? DEFAULT_MAX_UPSCALE_FACTOR;
  const strict = opts.strict === true;

  const hasValidTolerance =
    typeof aspectRatioTolerance === "number" &&
    Number.isFinite(aspectRatioTolerance) &&
    aspectRatioTolerance >= 0;
  if (!hasValidTolerance) {
    errors.push("aspectRatioTolerance must be a non-negative finite number");
  }

  const hasValidMaxUpscale =
    typeof maxUpscaleFactor === "number" &&
    Number.isFinite(maxUpscaleFactor) &&
    maxUpscaleFactor > 0;
  if (!hasValidMaxUpscale) {
    errors.push("maxUpscaleFactor must be a positive finite number");
  }

  let hasValidTarget = false;
  if (target === null || typeof target !== "object") {
    errors.push("Target resolution must be an object with positive integer width and height");
    matched = false;
  } else {
    const validW = isPositiveInteger(target.width);
    const validH = isPositiveInteger(target.height);
    if (!validW) {
      errors.push(`Target width must be a positive finite integer (got ${String(target.width)})`);
      matched = false;
    }
    if (!validH) {
      errors.push(`Target height must be a positive finite integer (got ${String(target.height)})`);
      matched = false;
    }
    hasValidTarget = validW && validH;
  }

  if (!Array.isArray(sources)) {
    errors.push("sources must be an array");
    return { valid: false, matched: false, errors, warnings };
  }

  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i];
    if (source === null || typeof source !== "object") {
      errors.push(`Source #${i}: must be an object`);
      matched = false;
      continue;
    }

    const label =
      typeof source.id === "string" && source.id.trim().length > 0 ? source.id : `#${i}`;

    if (typeof source.path !== "string" || source.path.trim().length === 0) {
      errors.push(`Source ${label}: path must be a non-empty string`);
    } else if (source.path.includes("\0")) {
      errors.push(`Source ${label}: path must not contain NUL bytes`);
    }

    const validSourceW = isPositiveInteger(source.width);
    const validSourceH = isPositiveInteger(source.height);
    if (!validSourceW) {
      errors.push(
        `Source ${label}: width must be a positive finite integer (got ${String(source.width)})`,
      );
      matched = false;
    }
    if (!validSourceH) {
      errors.push(
        `Source ${label}: height must be a positive finite integer (got ${String(source.height)})`,
      );
      matched = false;
    }

    if (!hasValidTarget || !validSourceW || !validSourceH) {
      continue;
    }

    if (source.width !== target.width || source.height !== target.height) {
      matched = false;
    }

    if (hasValidTolerance) {
      const targetAr = target.width / target.height;
      const sourceAr = source.width / source.height;
      const relativeDiff = Math.abs(sourceAr - targetAr) / targetAr;
      if (relativeDiff > aspectRatioTolerance) {
        const message = `Source ${label} (${source.width}x${source.height}): aspect ratio ${sourceAr.toFixed(4)} differs from target (${target.width}x${target.height}, AR ${targetAr.toFixed(4)}) by ${(relativeDiff * 100).toFixed(2)}% (tolerance ${(aspectRatioTolerance * 100).toFixed(2)}%)`;
        if (strict) {
          errors.push(message);
        } else {
          warnings.push(message);
        }
      }
    }

    if (hasValidMaxUpscale) {
      const widthUpscale = target.width / source.width;
      const heightUpscale = target.height / source.height;
      const maxAxisUpscale = Math.max(widthUpscale, heightUpscale);
      if (widthUpscale > maxUpscaleFactor || heightUpscale > maxUpscaleFactor) {
        const message = `Source ${label} (${source.width}x${source.height}): requires ${maxAxisUpscale.toFixed(2)}x upscale to fit target (${target.width}x${target.height}), exceeding maxUpscaleFactor (${maxUpscaleFactor}x)`;
        if (strict) {
          errors.push(message);
        } else {
          warnings.push(message);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    matched: errors.length === 0 && matched,
    errors,
    warnings,
  };
}

/**
 * Validates that an output path does not clobber an existing file by default (`overwrite: false`).
 * Symlinks and directories are ALWAYS refused even when `overwrite: true`.
 */
export async function assertNoClobberOutputPath(
  outputPath: string,
  opts: AssertNoClobberOptions = {},
): Promise<string> {
  assertValidOutputPath(outputPath);

  const overwrite = opts.overwrite === true;
  const resolved = path.resolve(outputPath);
  const stat = await tryLstat(resolved);

  if (stat !== null) {
    if (stat.isSymbolicLink()) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Refusing to write to symbolic link output path: ${resolved}`,
        { outputPath: resolved },
      );
    }
    if (stat.isDirectory()) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Refusing to write to directory output path: ${resolved}`,
        { outputPath: resolved },
      );
    }
    if (!overwrite) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Refusing to overwrite existing output file (no-clobber default): ${resolved}`,
        { outputPath: resolved },
      );
    }
  }

  return resolved;
}

/**
 * Resolves a non-clobbering output path. Returns the resolved original path if absent,
 * otherwise tries `<stem>_1<ext>`, `<stem>_2<ext>`, ... up to `maxAttempts` (default 100).
 * Always refuses symlink or directory targets.
 */
export async function resolveNoClobberOutputPath(
  outputPath: string,
  opts: ResolveNoClobberOptions = {},
): Promise<string> {
  assertValidOutputPath(outputPath);

  const maxAttempts = opts.maxAttempts ?? DEFAULT_NO_CLOBBER_MAX_ATTEMPTS;
  if (!isPositiveInteger(maxAttempts)) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxAttempts must be a positive finite integer");
  }

  const resolved = path.resolve(outputPath);
  const initialStat = await tryLstat(resolved);
  if (initialStat === null) {
    return resolved;
  }
  if (initialStat.isSymbolicLink()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to resolve output path targeting symbolic link: ${resolved}`,
      { outputPath: resolved },
    );
  }
  if (initialStat.isDirectory()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to resolve output path targeting directory: ${resolved}`,
      { outputPath: resolved },
    );
  }

  const parsed = path.parse(resolved);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidate = path.join(parsed.dir, `${parsed.name}_${attempt}${parsed.ext}`);
    const existing = await tryLstat(candidate);
    if (existing === null) {
      return candidate;
    }
  }

  throw new PulseError(
    "ERR_HOST_EXECUTION",
    `Exhausted ${maxAttempts} attempts trying to find a non-clobbering output path for: ${resolved}`,
    { outputPath: resolved, maxAttempts },
  );
}
