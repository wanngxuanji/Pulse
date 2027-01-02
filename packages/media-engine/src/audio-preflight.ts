import { PulseError, type LoudnessReport } from "@pulse/protocol";
import { analyzeLoudness, type AnalyzeLoudnessOptions } from "./analysis.js";
import type { FfmpegRunner } from "./ffmpeg-runner.js";
import type { MediaProber } from "./probe.js";

export interface AudioMixTrackInput {
  id?: string;
  path: string;
  volume?: number; // linear gain; default 1.0
  startSec?: number; // timeline start in seconds; default 0
  durationSec?: number; // optional clip duration in seconds
}

export interface AudioMixPreflightOptions {
  targetDurationSec?: number; // composition/sequence duration in seconds
  maxSafeVolume?: number; // default 1.0
  requireAtLeastOneTrack?: boolean; // default true
}

export interface AudioMixPreflightResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const DEFAULT_MAX_SAFE_VOLUME = 1.0;

/**
 * Validates multi-track audio mix inputs fail-closed before rendering.
 * Hard errors fail validation (`valid: false`); clipping and out-of-range
 * start times emit explicit warnings while preserving `valid: true`.
 */
export function validateAudioMixInputs(
  tracks: AudioMixTrackInput[],
  opts: AudioMixPreflightOptions = {},
): AudioMixPreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const requireAtLeastOneTrack = opts.requireAtLeastOneTrack ?? true;
  const maxSafeVolume = opts.maxSafeVolume ?? DEFAULT_MAX_SAFE_VOLUME;
  const hasValidMaxSafeVolume =
    typeof maxSafeVolume === "number" && Number.isFinite(maxSafeVolume) && maxSafeVolume > 0;

  if (!hasValidMaxSafeVolume) {
    errors.push("maxSafeVolume must be a positive finite number");
  }

  let hasValidTargetDuration = false;
  if (opts.targetDurationSec !== undefined) {
    if (
      typeof opts.targetDurationSec !== "number" ||
      !Number.isFinite(opts.targetDurationSec) ||
      opts.targetDurationSec < 0
    ) {
      errors.push("targetDurationSec must be a non-negative finite number");
    } else {
      hasValidTargetDuration = true;
    }
  }

  if (!Array.isArray(tracks)) {
    errors.push("tracks must be an array");
    return { valid: false, errors, warnings };
  }

  if (tracks.length === 0 && requireAtLeastOneTrack) {
    errors.push("At least one audio track is required");
  }

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    if (track === null || typeof track !== "object") {
      errors.push(`Track #${i}: must be an object`);
      continue;
    }

    const label = typeof track.id === "string" && track.id.trim().length > 0 ? track.id : `#${i}`;

    if (typeof track.path !== "string" || track.path.trim().length === 0) {
      errors.push(`Track ${label}: path must be a non-empty string`);
    } else if (track.path.includes("\0")) {
      errors.push(`Track ${label}: path must not contain NUL bytes`);
    }

    if (track.volume !== undefined) {
      if (typeof track.volume !== "number" || !Number.isFinite(track.volume)) {
        errors.push(`Track ${label}: volume must be a finite number`);
      } else if (track.volume < 0) {
        errors.push(`Track ${label}: volume must be >= 0 (got ${track.volume})`);
      } else if (hasValidMaxSafeVolume && track.volume > maxSafeVolume) {
        warnings.push(
          `Track ${label}: volume ${track.volume} exceeds maxSafeVolume (${maxSafeVolume}); clipping risk`,
        );
      }
    }

    if (track.startSec !== undefined) {
      if (
        typeof track.startSec !== "number" ||
        !Number.isFinite(track.startSec) ||
        track.startSec < 0
      ) {
        errors.push(`Track ${label}: startSec must be a non-negative finite number`);
      } else if (
        hasValidTargetDuration &&
        opts.targetDurationSec !== undefined &&
        track.startSec > opts.targetDurationSec
      ) {
        warnings.push(
          `Track ${label}: startSec (${track.startSec}s) exceeds targetDurationSec (${opts.targetDurationSec}s)`,
        );
      }
    }

    if (track.durationSec !== undefined) {
      if (
        typeof track.durationSec !== "number" ||
        !Number.isFinite(track.durationSec) ||
        track.durationSec <= 0
      ) {
        errors.push(`Track ${label}: durationSec must be a positive finite number`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Validates multi-track audio mix inputs and throws `PulseError("ERR_INVALID_PARAMS")`
 * if any hard validation error is detected.
 */
export function assertValidAudioMixInputs(
  tracks: AudioMixTrackInput[],
  opts: AudioMixPreflightOptions = {},
): AudioMixPreflightResult {
  const result = validateAudioMixInputs(tracks, opts);
  if (!result.valid) {
    throw new PulseError("ERR_INVALID_PARAMS", result.errors.join("; "), {
      errors: result.errors,
      warnings: result.warnings,
    });
  }
  return result;
}

/**
 * Runs fail-closed audio stream preflight via `analyzeLoudness`, rejecting missing
 * audio streams (`ERR_INVALID_PARAMS`) and silent / `-inf LUFS` audio (`ERR_HOST_EXECUTION`).
 */
export async function preflightAudioStream(
  runner: FfmpegRunner,
  prober: MediaProber,
  filePath: string,
  opts: AnalyzeLoudnessOptions = {},
): Promise<LoudnessReport> {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "filePath must be a non-empty string without NUL bytes",
    );
  }
  return analyzeLoudness(runner, prober, filePath, opts);
}
