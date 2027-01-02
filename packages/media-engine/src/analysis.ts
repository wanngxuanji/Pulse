import {
  BeatGridAnalysisSchema,
  LoudnessReportSchema,
  PulseError,
  SceneAnalysisSchema,
  SilenceAnalysisSchema,
  type BeatEvent,
  type BeatGridAnalysis,
  type KeepSegment,
  type LoudnessReport,
  type MediaProvenance,
  type SceneAnalysis,
  type SceneCut,
  type ShotInterval,
  type SilenceAnalysis,
  type SilenceRegion,
} from "@pulse/protocol";
import { sanitizeFfmpegNumber, type FfmpegRunner } from "./ffmpeg-runner.js";
import type { MediaProber } from "./probe.js";

export interface DetectSilencesOptions {
  thresholdDb?: number;
  minDurationSec?: number;
  keepMarginSec?: number;
  windowMs?: number;
}

export interface DetectBeatsOptions {
  bpmHint?: number;
  beatsPerBar?: number;
  minPeakSpacingSec?: number;
}

export interface DetectScenesOptions {
  threshold?: number;
  minSceneDurationSec?: number;
}

export interface AnalyzeLoudnessOptions {
  blackLeadLookaheadSec?: number;
}

const PCM_SAMPLE_RATE = 8000;
const SILENCE_FLOOR_DB = -120;

function bufferToFloat32LE(buf: Buffer): Float32Array {
  const count = Math.floor(buf.byteLength / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

function secondsToFrame(seconds: number, provenance: MediaProvenance): number {
  if (provenance.fps <= 0) {
    return 0;
  }
  const { numerator, denominator } = provenance.timebase;
  const timebaseFps = numerator / denominator;
  if (Math.abs(timebaseFps - provenance.fps) < 0.05) {
    return Math.max(0, Math.round((seconds * numerator) / denominator));
  }
  return Math.max(0, Math.round(seconds * provenance.fps));
}

function snapSecondsRationally(
  nominalSec: number,
  fps: number,
  numerator: number,
  denominator: number,
): { frame: number; snappedSec: number; residualMs: number } {
  const frame = Math.max(0, Math.round((nominalSec * numerator) / denominator));
  const snappedSec = (frame * denominator) / numerator;
  const residualMs = (snappedSec - nominalSec) * 1000;
  // Sanity fallback if fps is non-matching
  if (!Number.isFinite(snappedSec)) {
    const f = Math.max(0, Math.round(nominalSec * fps));
    const s = f / fps;
    return { frame: f, snappedSec: s, residualMs: (s - nominalSec) * 1000 };
  }
  return { frame, snappedSec, residualMs };
}

function rmsToDb(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 1e-6) {
    return SILENCE_FLOOR_DB;
  }
  const db = 20 * Math.log10(rms);
  return Math.max(SILENCE_FLOOR_DB, db);
}

/**
 * Detects silent regions and non-silent keep segments directly from mono floating-point PCM.
 */
export function detectSilencesFromPcm(
  samples: Float32Array,
  sampleRate: number,
  provenance: MediaProvenance,
  opts: DetectSilencesOptions = {},
): SilenceAnalysis {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "sampleRate must be a positive finite number");
  }
  const thresholdDb = opts.thresholdDb ?? -35;
  const minDurationSec = opts.minDurationSec ?? 0.4;
  const keepMarginSec = opts.keepMarginSec ?? 0.1;
  const windowMs = opts.windowMs ?? 20;

  if (!Number.isFinite(thresholdDb)) {
    throw new PulseError("ERR_INVALID_PARAMS", "thresholdDb must be finite");
  }
  if (!Number.isFinite(minDurationSec) || minDurationSec <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "minDurationSec must be a positive finite number");
  }
  if (!Number.isFinite(keepMarginSec) || keepMarginSec < 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "keepMarginSec must be a non-negative finite number",
    );
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "windowMs must be a positive finite number");
  }

  const totalDurationSec = samples.length / sampleRate;
  const warnings: string[] = [];
  if (samples.length === 0) {
    warnings.push("PCM buffer is empty; no silence or keep segments produced");
    return SilenceAnalysisSchema.parse({
      provenance,
      thresholdDb,
      minDurationSec,
      keepMarginSec,
      silenceRegions: [],
      keepSegments: [],
      warnings,
    });
  }

  const windowSamples = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const silenceRegions: SilenceRegion[] = [];

  let inSilence = false;
  let regionStartSample = 0;
  let regionSumSq = 0;
  let regionSampleCount = 0;

  const flushSilence = (endSample: number): void => {
    const startSec = regionStartSample / sampleRate;
    const endSec = endSample / sampleRate;
    const durationSec = endSec - startSec;
    if (durationSec >= minDurationSec && endSec > startSec) {
      const avgRms = regionSampleCount > 0 ? Math.sqrt(regionSumSq / regionSampleCount) : 0;
      silenceRegions.push({
        startSec,
        endSec,
        durationSec,
        avgDb: rmsToDb(avgRms),
      });
    }
  };

  for (let offset = 0; offset < samples.length; offset += windowSamples) {
    const end = Math.min(samples.length, offset + windowSamples);
    let sumSq = 0;
    for (let i = offset; i < end; i += 1) {
      const s = samples[i] ?? 0;
      sumSq += s * s;
    }
    const count = end - offset;
    const rms = Math.sqrt(sumSq / count);
    const db = rmsToDb(rms);

    if (db <= thresholdDb) {
      if (!inSilence) {
        inSilence = true;
        regionStartSample = offset;
        regionSumSq = sumSq;
        regionSampleCount = count;
      } else {
        regionSumSq += sumSq;
        regionSampleCount += count;
      }
    } else if (inSilence) {
      flushSilence(offset);
      inSilence = false;
      regionSumSq = 0;
      regionSampleCount = 0;
    }
  }

  if (inSilence) {
    flushSilence(samples.length);
  }

  // Derive raw speech intervals as the complement of silenceRegions in [0, totalDurationSec]
  const rawSpeech: { startSec: number; endSec: number }[] = [];
  let cursor = 0;
  for (const silence of silenceRegions) {
    if (silence.startSec > cursor) {
      rawSpeech.push({ startSec: cursor, endSec: silence.startSec });
    }
    cursor = Math.max(cursor, silence.endSec);
  }
  if (totalDurationSec > cursor) {
    rawSpeech.push({ startSec: cursor, endSec: totalDurationSec });
  }

  // Expand each speech interval by keepMarginSec, clamped to [0, totalDurationSec], and merge overlaps
  const mergedKeep: { startSec: number; endSec: number }[] = [];
  for (const seg of rawSpeech) {
    const expandedStart = Math.max(0, seg.startSec - keepMarginSec);
    const expandedEnd = Math.min(totalDurationSec, seg.endSec + keepMarginSec);
    if (expandedEnd <= expandedStart) {
      continue;
    }
    const prev = mergedKeep[mergedKeep.length - 1];
    if (prev !== undefined && expandedStart <= prev.endSec) {
      prev.endSec = Math.max(prev.endSec, expandedEnd);
    } else {
      mergedKeep.push({ startSec: expandedStart, endSec: expandedEnd });
    }
  }

  const keepSegments: KeepSegment[] = mergedKeep
    .filter((seg) => seg.endSec > seg.startSec)
    .map((seg) => {
      const startFrame = secondsToFrame(seg.startSec, provenance);
      const endFrame = Math.max(startFrame, secondsToFrame(seg.endSec, provenance));
      return {
        startSec: seg.startSec,
        endSec: seg.endSec,
        startFrame,
        endFrame,
      };
    });

  return SilenceAnalysisSchema.parse({
    provenance,
    thresholdDb,
    minDurationSec,
    keepMarginSec,
    silenceRegions,
    keepSegments,
    warnings,
  });
}

async function extractMonoPcm8k(runner: FfmpegRunner, resolvedPath: string): Promise<Float32Array> {
  const result = await runner.runFfmpeg([
    "-i",
    resolvedPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    String(PCM_SAMPLE_RATE),
    "-f",
    "f32le",
    "pipe:1",
  ]);
  return bufferToFloat32LE(result.stdout);
}

/**
 * Extracts 8 kHz mono PCM via FfmpegRunner and detects silence regions and keep segments.
 */
export async function detectSilences(
  runner: FfmpegRunner,
  prober: MediaProber,
  filePath: string,
  opts: DetectSilencesOptions = {},
): Promise<SilenceAnalysis> {
  const probe = await prober.probe(filePath);
  if (!probe.hasAudio) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Media file has no audio stream for silence detection",
      {
        path: probe.provenance.path,
      },
    );
  }
  const samples = await extractMonoPcm8k(runner, probe.provenance.path);
  return detectSilencesFromPcm(samples, PCM_SAMPLE_RATE, probe.provenance, opts);
}

/**
 * Computes an energy onset envelope, estimates BPM (unless `bpmHint` is provided),
 * and builds a rationally frame-snapped beat grid.
 */
export function detectBeatsFromPcm(
  samples: Float32Array,
  sampleRate: number,
  provenance: MediaProvenance,
  opts: DetectBeatsOptions = {},
): BeatGridAnalysis {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "sampleRate must be a positive finite number");
  }
  const beatsPerBar = opts.beatsPerBar ?? 4;
  const minPeakSpacingSec = opts.minPeakSpacingSec ?? 0.2;

  if (!Number.isSafeInteger(beatsPerBar) || beatsPerBar <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "beatsPerBar must be a positive integer");
  }
  if (!Number.isFinite(minPeakSpacingSec) || minPeakSpacingSec <= 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "minPeakSpacingSec must be a positive finite number",
    );
  }
  if (opts.bpmHint !== undefined && (!Number.isFinite(opts.bpmHint) || opts.bpmHint <= 0)) {
    throw new PulseError("ERR_INVALID_PARAMS", "bpmHint must be a positive finite number");
  }

  const warnings: string[] = [];
  let fps = provenance.fps;
  let tbNum = provenance.timebase.numerator;
  let tbDen = provenance.timebase.denominator;

  if (fps <= 0) {
    fps = 30;
    tbNum = 30;
    tbDen = 1;
    warnings.push("Audio-only source (fps=0); defaulted beat grid frame snapping to 30 fps");
  } else if (Math.abs(tbNum / tbDen - fps) >= 0.05) {
    tbNum = Math.round(fps * 1000);
    tbDen = 1000;
  }

  const totalDurationSec =
    samples.length > 0 ? samples.length / sampleRate : provenance.durationSec;
  const hopSec = 0.01; // 10 ms hop -> 100 Hz onset envelope
  const hopSamples = Math.max(1, Math.round(sampleRate * hopSec));
  const frameSamples = hopSamples * 2;
  const numFrames = Math.max(0, Math.floor((samples.length - frameSamples) / hopSamples) + 1);

  const energy = new Float32Array(numFrames);
  const onset = new Float32Array(numFrames);
  let maxOnset = 0;

  for (let f = 0; f < numFrames; f += 1) {
    const start = f * hopSamples;
    const end = Math.min(samples.length, start + frameSamples);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = samples[i] ?? 0;
      sumSq += s * s;
    }
    energy[f] = Math.sqrt(sumSq / Math.max(1, end - start));
    const flux = f === 0 ? energy[0]! : Math.max(0, energy[f]! - energy[f - 1]!);
    onset[f] = flux;
    if (flux > maxOnset) {
      maxOnset = flux;
    }
  }

  if (maxOnset > 0) {
    for (let f = 0; f < numFrames; f += 1) {
      onset[f] = onset[f]! / maxOnset;
    }
  }

  let bpm: number;
  if (opts.bpmHint !== undefined) {
    bpm = opts.bpmHint;
  } else if (maxOnset <= 1e-6 || numFrames < 10) {
    bpm = 120;
    warnings.push("No percussive onset energy detected; defaulted BPM to 120");
  } else {
    // Autocorrelation over tempo range [60, 200] BPM respecting minPeakSpacingSec
    const minLagSec = Math.max(60 / 200, minPeakSpacingSec);
    const maxLagSec = 60 / 60;
    const minLag = Math.max(1, Math.round(minLagSec / hopSec));
    const maxLag = Math.min(numFrames - 1, Math.round(maxLagSec / hopSec));

    if (maxLag <= minLag) {
      bpm = 120;
      warnings.push("Audio clip too short for reliable tempo estimation; defaulted BPM to 120");
    } else {
      const scores = new Float64Array(maxLag + 1);
      let bestLag = minLag;
      let bestScore = -1;

      for (let lag = minLag; lag <= maxLag; lag += 1) {
        let corr = 0;
        const limit = numFrames - lag;
        for (let t = 0; t < limit; t += 1) {
          corr += onset[t]! * onset[t + lag]!;
        }
        scores[lag] = corr;
        if (corr > bestScore) {
          bestScore = corr;
          bestLag = lag;
        }
      }

      if (bestScore <= 0) {
        bpm = 120;
        warnings.push("Autocorrelation found no rhythmic periodicity; defaulted BPM to 120");
      } else {
        // Parabolic interpolation around bestLag for sub-hop tempo accuracy
        let refinedLag = bestLag;
        if (bestLag > minLag && bestLag < maxLag) {
          const left = scores[bestLag - 1]!;
          const center = scores[bestLag]!;
          const right = scores[bestLag + 1]!;
          const denom = left - 2 * center + right;
          if (Math.abs(denom) > 1e-12) {
            const delta = (0.5 * (left - right)) / denom;
            if (Math.abs(delta) <= 1) {
              refinedLag = bestLag + delta;
            }
          }
        }
        bpm = 60 / (refinedLag * hopSec);
      }
    }
  }

  const periodSec = 60 / bpm;

  // Estimate phase offset in [0, periodSec) maximizing alignment with onset peaks
  let offsetSec = 0;
  if (maxOnset > 1e-6 && numFrames > 0) {
    const phaseSteps = Math.max(1, Math.round(periodSec / hopSec));
    let bestPhase = 0;
    let bestPhaseScore = -1;

    for (let step = 0; step < phaseSteps; step += 1) {
      const candidateOffset = step * hopSec;
      let score = 0;
      for (let t = candidateOffset; t < totalDurationSec; t += periodSec) {
        const idx = Math.round(t / hopSec);
        if (idx >= 0 && idx < numFrames) {
          score += onset[idx]!;
        }
      }
      if (score > bestPhaseScore) {
        bestPhaseScore = score;
        bestPhase = candidateOffset;
      }
    }
    offsetSec = Math.max(0, bestPhase);
  }

  // Generate beats across [offsetSec, totalDurationSec]
  const beats: BeatEvent[] = [];
  const searchRadiusFrames = Math.max(1, Math.round(Math.min(0.05, periodSec * 0.25) / hopSec));
  let index = 0;

  for (let nominalSec = offsetSec; nominalSec <= totalDurationSec + 1e-9; nominalSec += periodSec) {
    const clampedNominal = Math.max(0, nominalSec);
    const { frame, snappedSec, residualMs } = snapSecondsRationally(
      clampedNominal,
      fps,
      tbNum,
      tbDen,
    );

    let strength = 0;
    if (numFrames > 0) {
      const centerIdx = Math.round(clampedNominal / hopSec);
      const lo = Math.max(0, centerIdx - searchRadiusFrames);
      const hi = Math.min(numFrames - 1, centerIdx + searchRadiusFrames);
      for (let k = lo; k <= hi; k += 1) {
        if (onset[k]! > strength) {
          strength = onset[k]!;
        }
      }
    }

    const bar = Math.floor(index / beatsPerBar) + 1;
    const beat = (index % beatsPerBar) + 1;
    beats.push({
      index,
      bar,
      beat,
      nominalSec: clampedNominal,
      snappedSec,
      frame,
      residualMs,
      strength: Math.min(1, Math.max(0, strength)),
      isDownbeat: beat === 1,
    });
    index += 1;
  }

  return BeatGridAnalysisSchema.parse({
    provenance,
    bpm,
    fps,
    offsetSec,
    beatsPerBar,
    beats,
    warnings,
  });
}

/**
 * Extracts 8 kHz mono PCM via FfmpegRunner and generates a frame-snapped beat grid.
 */
export async function detectBeats(
  runner: FfmpegRunner,
  prober: MediaProber,
  filePath: string,
  opts: DetectBeatsOptions = {},
): Promise<BeatGridAnalysis> {
  const probe = await prober.probe(filePath);
  if (!probe.hasAudio) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Media file has no audio stream for beat detection",
      {
        path: probe.provenance.path,
      },
    );
  }
  const samples = await extractMonoPcm8k(runner, probe.provenance.path);
  return detectBeatsFromPcm(samples, PCM_SAMPLE_RATE, probe.provenance, opts);
}

/**
 * Detects visual scene cuts via FFmpeg `select='gt(scene,T)',metadata=print:file=-`
 * and partitions the clip duration into closed shot intervals.
 */
export async function detectScenes(
  runner: FfmpegRunner,
  prober: MediaProber,
  filePath: string,
  opts: DetectScenesOptions = {},
): Promise<SceneAnalysis> {
  const threshold = opts.threshold ?? 0.35;
  const minSceneDurationSec = opts.minSceneDurationSec ?? 0.5;

  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new PulseError("ERR_INVALID_PARAMS", "threshold must be a finite number in (0, 1]");
  }
  if (!Number.isFinite(minSceneDurationSec) || minSceneDurationSec < 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "minSceneDurationSec must be non-negative");
  }

  const probe = await prober.probe(filePath);
  if (!probe.hasVideo) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Media file has no video stream for scene detection",
      {
        path: probe.provenance.path,
      },
    );
  }

  const thresholdStr = sanitizeFfmpegNumber(threshold, "threshold");
  const result = await runner.runFfmpeg([
    "-i",
    probe.provenance.path,
    "-vf",
    `select='gt(scene,${thresholdStr})',metadata=print:file=-`,
    "-an",
    "-f",
    "null",
    "-",
  ]);

  const rawText = result.stdoutText.includes("pts_time:") ? result.stdoutText : result.stderrText;
  const lines = rawText.split(/\r?\n/);

  const rawEvents: { timestampSec: number; score: number }[] = [];
  let pendingPts: number | null = null;

  for (const line of lines) {
    const ptsMatch = /pts_time:([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (ptsMatch !== null) {
      const pts = Number(ptsMatch[1]);
      pendingPts = Number.isFinite(pts) ? pts : null;
      continue;
    }
    const scoreMatch = /lavfi\.scene_score=([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (scoreMatch !== null && pendingPts !== null) {
      const score = Number(scoreMatch[1]);
      if (Number.isFinite(score)) {
        rawEvents.push({ timestampSec: pendingPts, score });
      }
      pendingPts = null;
    }
  }

  rawEvents.sort((a, b) => a.timestampSec - b.timestampSec);

  const durationSec = probe.provenance.durationSec;
  const cuts: SceneCut[] = [];
  let lastCutSec = 0;

  for (const event of rawEvents) {
    if (event.timestampSec <= 0) continue;
    if (durationSec > 0 && event.timestampSec >= durationSec) continue;
    if (event.timestampSec - lastCutSec < minSceneDurationSec) continue;

    const frame = secondsToFrame(event.timestampSec, probe.provenance);
    cuts.push({
      timestampSec: event.timestampSec,
      frame,
      confidence: Math.min(1, Math.max(0, event.score)),
    });
    lastCutSec = event.timestampSec;
  }

  const shots: ShotInterval[] = [];
  if (durationSec > 0) {
    const boundaries = [0, ...cuts.map((c) => c.timestampSec), durationSec];
    let shotIndex = 0;
    for (let i = 0; i < boundaries.length - 1; i += 1) {
      const startSec = boundaries[i]!;
      const endSec = boundaries[i + 1]!;
      if (endSec <= startSec) continue;
      const startFrame = secondsToFrame(startSec, probe.provenance);
      const endFrame = Math.max(startFrame, secondsToFrame(endSec, probe.provenance));
      shots.push({
        index: shotIndex,
        startSec,
        endSec,
        startFrame,
        endFrame,
      });
      shotIndex += 1;
    }
  }

  return SceneAnalysisSchema.parse({
    provenance: probe.provenance,
    method: "ffmpeg-select-scene",
    threshold,
    cuts,
    shots,
    warnings: [],
  });
}

function extractLoudnormJson(stderrText: string): Record<string, unknown> | null {
  const keyIndex = stderrText.lastIndexOf('"input_i"');
  if (keyIndex === -1) {
    return null;
  }
  const openBrace = stderrText.lastIndexOf("{", keyIndex);
  const closeBrace = stderrText.indexOf("}", keyIndex);
  if (openBrace === -1 || closeBrace === -1 || closeBrace <= openBrace) {
    return null;
  }
  try {
    return JSON.parse(stderrText.slice(openBrace, closeBrace + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseFiniteLoudnormNumber(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const SILENT_LUFS_FLOOR = -99;

/**
 * Measures integrated loudness (LUFS), true peak (dBTP), loudness range (LU), clipping,
 * and optional leading black duration. Fails closed on missing or `-inf` silent measurements.
 */
export async function analyzeLoudness(
  runner: FfmpegRunner,
  prober: MediaProber,
  filePath: string,
  opts: AnalyzeLoudnessOptions = {},
): Promise<LoudnessReport> {
  if (
    opts.blackLeadLookaheadSec !== undefined &&
    (!Number.isFinite(opts.blackLeadLookaheadSec) || opts.blackLeadLookaheadSec < 0)
  ) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "blackLeadLookaheadSec must be a non-negative finite number",
    );
  }

  const probe = await prober.probe(filePath);
  if (!probe.hasAudio) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Media file has no audio stream for loudness analysis",
      {
        path: probe.provenance.path,
      },
    );
  }

  const loudnormResult = await runner.runFfmpeg([
    "-i",
    probe.provenance.path,
    "-vn",
    "-af",
    "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
    "-f",
    "null",
    "-",
  ]);

  const json = extractLoudnormJson(loudnormResult.stderrText);
  if (json === null) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "FFmpeg loudnorm did not emit a parseable JSON measurement block",
      { path: probe.provenance.path },
    );
  }

  const integratedLufs = parseFiniteLoudnormNumber(json.input_i);
  const truePeakDbtp = parseFiniteLoudnormNumber(json.input_tp);
  const loudnessRangeLu = parseFiniteLoudnormNumber(json.input_lra);

  if (
    integratedLufs === null ||
    truePeakDbtp === null ||
    loudnessRangeLu === null ||
    integratedLufs <= SILENT_LUFS_FLOOR ||
    loudnessRangeLu < 0
  ) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "FFmpeg loudnorm returned silent, -inf LUFS, or non-finite audio measurements",
      {
        path: probe.provenance.path,
        input_i: json.input_i ?? null,
        input_tp: json.input_tp ?? null,
        input_lra: json.input_lra ?? null,
      },
    );
  }

  const warnings: string[] = [];
  const isClipping = truePeakDbtp > -1;
  if (isClipping) {
    warnings.push(`True peak (${truePeakDbtp.toFixed(2)} dBTP) exceeds -1.0 dBTP clipping ceiling`);
  }

  let blackLeadSec = 0;
  if (
    opts.blackLeadLookaheadSec !== undefined &&
    opts.blackLeadLookaheadSec > 0 &&
    probe.hasVideo
  ) {
    const lookaheadStr = sanitizeFfmpegNumber(opts.blackLeadLookaheadSec, "blackLeadLookaheadSec");
    const blackResult = await runner.runFfmpeg([
      "-t",
      lookaheadStr,
      "-i",
      probe.provenance.path,
      "-vf",
      "blackdetect=d=0.1:pix_th=0.10",
      "-an",
      "-f",
      "null",
      "-",
    ]);

    const match =
      /black_start:([0-9]+(?:\.[0-9]+)?)\s+black_end:([0-9]+(?:\.[0-9]+)?)\s+black_duration:([0-9]+(?:\.[0-9]+)?)/.exec(
        blackResult.stderrText,
      );
    if (match !== null) {
      const blackStart = Number(match[1]);
      const blackDuration = Number(match[3]);
      if (Number.isFinite(blackStart) && Number.isFinite(blackDuration) && blackStart <= 0.05) {
        blackLeadSec = Math.min(opts.blackLeadLookaheadSec, Math.max(0, blackDuration));
      }
    }
  }

  return LoudnessReportSchema.parse({
    provenance: probe.provenance,
    integratedLufs,
    truePeakDbtp,
    loudnessRangeLu,
    isClipping,
    blackLeadSec,
    warnings,
  });
}
