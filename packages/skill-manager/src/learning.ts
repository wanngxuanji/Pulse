import {
  FfmpegRunner,
  MediaProber,
  analyzeLoudness,
  detectBeats,
  detectScenes,
} from "@pulse/media-engine";
import {
  ProjectStyleTelemetrySchema,
  PulseError,
  ReferenceBreakdownTelemetrySchema,
  type AeCompDetailResult,
  type AeLayerPropertiesResult,
  type AeProjectState,
  type AePropertyNode,
  type BeatGridAnalysis,
  type EffectFrequencyEntry,
  type LoudnessReport,
  type MediaProbeResult,
  type PremiereGetProjectStateResult,
  type PremiereGetTimelineStateResult,
  type PremiereInspectClipEffectsResult,
  type ProjectStyleTelemetry,
  type ReferenceBreakdownTelemetry,
  type SceneAnalysis,
} from "@pulse/protocol";

export interface ReferenceBreakdownMediaServices {
  probe(filePath: string): Promise<MediaProbeResult>;
  detectScenes(
    filePath: string,
    opts?: { threshold?: number; minSceneDurationSec?: number },
  ): Promise<SceneAnalysis>;
  detectBeats(
    filePath: string,
    opts?: { bpmHint?: number; beatsPerBar?: number },
  ): Promise<BeatGridAnalysis>;
  analyzeLoudness(
    filePath: string,
    opts?: { blackLeadLookaheadSec?: number },
  ): Promise<LoudnessReport>;
}

export interface ExtractPremiereProjectStyleInput {
  projectState: PremiereGetProjectStateResult;
  timelineState: PremiereGetTimelineStateResult;
  clipEffects?: PremiereInspectClipEffectsResult[];
}

export interface ExtractAeProjectStyleInput {
  projectState: AeProjectState;
  compDetail: AeCompDetailResult;
  layerProperties?: AeLayerPropertiesResult[];
}

export interface ExtractReferenceBreakdownInput {
  mediaPath: string;
  mediaServices: ReferenceBreakdownMediaServices;
  sceneThreshold?: number;
  minSceneDurationSec?: number;
  bpmHint?: number;
  beatsPerBar?: number;
  blackLeadLookaheadSec?: number;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function computeMedian(sortedValues: number[]): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const mid = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return sortedValues[mid]!;
  }
  return (sortedValues[mid - 1]! + sortedValues[mid]!) / 2;
}

function sortEffectFrequencies(
  tally: Map<string, { name: string; matchName?: string; count: number }>,
): EffectFrequencyEntry[] {
  const list: EffectFrequencyEntry[] = [];
  for (const item of tally.values()) {
    list.push({
      name: item.name,
      ...(item.matchName !== undefined ? { matchName: item.matchName } : {}),
      count: item.count,
    });
  }
  list.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    const am = a.matchName ?? "";
    const bm = b.matchName ?? "";
    return am < bm ? -1 : am > bm ? 1 : 0;
  });
  return list;
}

/**
 * Pure deterministic extractor for Adobe Premiere Pro sequence style telemetry
 * (resolution, shot pacing, markers, tracks, and effect frequencies).
 */
export function extractPremiereProjectStyle(
  input: ExtractPremiereProjectStyleInput,
): ProjectStyleTelemetry {
  const { projectState, timelineState, clipEffects = [] } = input;
  const seq = timelineState.sequence;
  const warnings: string[] = [];

  const videoClips = timelineState.videoTracks.flatMap((t) => t.clips);
  const audioClips = timelineState.audioTracks.flatMap((t) => t.clips);
  const enabledVideoClips = videoClips.filter((c) => !c.disabled);
  const enabledAudioClips = audioClips.filter((c) => !c.disabled);

  const pacingClips =
    enabledVideoClips.length > 0
      ? enabledVideoClips
      : videoClips.length > 0
        ? videoClips
        : enabledAudioClips.length > 0
          ? enabledAudioClips
          : audioClips;

  const shotLengths = pacingClips
    .map((clip) => clip.endSec - clip.startSec)
    .filter((len) => Number.isFinite(len) && len > 0)
    .sort((a, b) => a - b);

  const maxClipEndSec = [...videoClips, ...audioClips].reduce(
    (max, clip) => (clip.endSec > max ? clip.endSec : max),
    0,
  );
  const durationSec = seq.durationSec > 0 ? seq.durationSec : maxClipEndSec;

  const clipCount = shotLengths.length;
  const sumLength = shotLengths.reduce((acc, v) => acc + v, 0);
  const averageShotLengthSec = clipCount > 0 ? round3(sumLength / clipCount) : 0;
  const medianShotLengthSec = clipCount > 0 ? round3(computeMedian(shotLengths)) : 0;
  const minShotLengthSec = clipCount > 0 ? round3(shotLengths[0]!) : 0;
  const maxShotLengthSec = clipCount > 0 ? round3(shotLengths[shotLengths.length - 1]!) : 0;
  const cutCount = clipCount > 1 ? clipCount - 1 : 0;
  const cutsPerMinute = durationSec > 0 ? round3((cutCount / durationSec) * 60) : 0;

  const markerCount = timelineState.markers.length;
  const markersPerMinute = durationSec > 0 ? round3((markerCount / durationSec) * 60) : 0;

  if (clipCount === 0) {
    warnings.push("No active clips with positive duration found on timeline.");
  }

  // Tally effect frequencies without double-counting clips that appear in clipEffects
  const inspectedClipKeys = new Set<string>();
  const effectTally = new Map<string, { name: string; matchName?: string; count: number }>();

  const recordEffect = (displayName: string, matchName?: string): void => {
    const cleanName = displayName.trim();
    const cleanMatch = matchName?.trim() || undefined;
    if (cleanName.length === 0 && !cleanMatch) {
      return;
    }
    const name = cleanName.length > 0 ? cleanName : cleanMatch!;
    // Merge by lowercase display name when one source lacks matchName
    const key = name.toLowerCase();
    const existing = effectTally.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.matchName === undefined && cleanMatch !== undefined) {
        existing.matchName = cleanMatch;
      }
    } else {
      effectTally.set(key, {
        name,
        ...(cleanMatch !== undefined ? { matchName: cleanMatch } : {}),
        count: 1,
      });
    }
  };

  for (const inspected of clipEffects) {
    const clipKey = `${inspected.mediaType}:${inspected.trackIndex}:${inspected.clipIndex}`;
    inspectedClipKeys.add(clipKey);
    for (const component of inspected.components) {
      recordEffect(component.displayName, component.matchName);
    }
    for (const w of inspected.warnings) {
      warnings.push(w);
    }
  }

  for (const track of [...timelineState.videoTracks, ...timelineState.audioTracks]) {
    for (const clip of track.clips) {
      const clipKey = `${track.mediaType}:${track.index}:${clip.clipIndex}`;
      if (inspectedClipKeys.has(clipKey)) {
        continue;
      }
      for (const effectName of clip.effects) {
        recordEffect(effectName);
      }
    }
  }

  const videoTrackCount = Math.max(timelineState.videoTracks.length, seq.videoTrackCount);
  const audioTrackCount = Math.max(timelineState.audioTracks.length, seq.audioTrackCount);

  return ProjectStyleTelemetrySchema.parse({
    schemaVersion: 1,
    app: "premiere",
    projectName: projectState.projectName ?? null,
    extractedAt: new Date().toISOString(),
    resolution: {
      width: seq.width,
      height: seq.height,
      frameRate: seq.frameRate,
    },
    durationSec: round3(durationSec),
    pacing: {
      clipCount,
      averageShotLengthSec,
      medianShotLengthSec,
      minShotLengthSec,
      maxShotLengthSec,
      cutsPerMinute,
      markerCount,
      markersPerMinute,
    },
    tracks: {
      videoTrackCount,
      audioTrackCount,
    },
    effectFrequencies: sortEffectFrequencies(effectTally),
    warnings,
  });
}

function walkAePropertyNodes(
  nodes: AePropertyNode[],
  stats: {
    expressionCount: number;
    keyframedPropertyCount: number;
    effectDisplayNames: Map<string, string>;
  },
  inEffectParade = false,
): void {
  for (const node of nodes) {
    if (node.expressionEnabled) {
      stats.expressionCount += 1;
    }
    if (node.numKeys > 0) {
      stats.keyframedPropertyCount += 1;
    }

    const isParade = node.matchName === "ADBE Effect Parade";
    if (inEffectParade && node.matchName.length > 0 && node.name.length > 0) {
      if (!stats.effectDisplayNames.has(node.matchName)) {
        stats.effectDisplayNames.set(node.matchName, node.name);
      }
    }

    if (node.children && node.children.length > 0) {
      walkAePropertyNodes(node.children, stats, isParade);
    }
  }
}

/**
 * Pure deterministic extractor for Adobe After Effects composition style telemetry
 * (resolution, layer composition breakdown, expressions, keyframed properties, effect frequencies).
 */
export function extractAeProjectStyle(input: ExtractAeProjectStyleInput): ProjectStyleTelemetry {
  const { projectState, compDetail, layerProperties = [] } = input;
  const comp = compDetail.comp;
  const warnings: string[] = [];

  if (compDetail.layers.length === 0) {
    warnings.push("Composition contains no layers.");
  }
  if (compDetail.nextOffset !== null) {
    warnings.push("Layer list is paginated; style telemetry reflects the fetched slice of layers.");
  }

  const rawLayerTypes = new Map<string, number>();
  for (const layer of compDetail.layers) {
    rawLayerTypes.set(layer.layerType, (rawLayerTypes.get(layer.layerType) ?? 0) + 1);
  }
  const layerTypes: Record<string, number> = {};
  for (const key of [...rawLayerTypes.keys()].sort()) {
    layerTypes[key] = rawLayerTypes.get(key)!;
  }

  const propStats = {
    expressionCount: 0,
    keyframedPropertyCount: 0,
    effectDisplayNames: new Map<string, string>(),
  };
  for (const lp of layerProperties) {
    walkAePropertyNodes(lp.properties, propStats, false);
  }

  const effectTally = new Map<string, { name: string; matchName?: string; count: number }>();
  for (const layer of compDetail.layers) {
    for (const rawMatchName of layer.effectMatchNames) {
      const matchName = rawMatchName.trim();
      if (matchName.length === 0) {
        continue;
      }
      const displayName = propStats.effectDisplayNames.get(matchName) ?? matchName;
      const existing = effectTally.get(matchName);
      if (existing) {
        existing.count += 1;
      } else {
        effectTally.set(matchName, {
          name: displayName,
          matchName,
          count: 1,
        });
      }
    }
  }

  const compCount = Math.max(projectState.comps.length, 1);
  const layerCount = Math.max(compDetail.totalLayers, compDetail.layers.length);

  return ProjectStyleTelemetrySchema.parse({
    schemaVersion: 1,
    app: "ae",
    projectName: projectState.projectName ?? null,
    extractedAt: new Date().toISOString(),
    resolution: {
      width: comp.width,
      height: comp.height,
      frameRate: comp.frameRate,
    },
    durationSec: round3(comp.duration),
    composition: {
      compCount,
      layerCount,
      layerTypes,
      expressionCount: propStats.expressionCount,
      keyframedPropertyCount: propStats.keyframedPropertyCount,
    },
    effectFrequencies: sortEffectFrequencies(effectTally),
    warnings,
  });
}

/**
 * Runs deterministic local FFmpeg/FFprobe telemetry extraction (`probe`, `detectScenes`,
 * `detectBeats`, `analyzeLoudness`) on a reference video/audio file using injected services.
 */
export async function extractReferenceBreakdown(
  input: ExtractReferenceBreakdownInput,
): Promise<ReferenceBreakdownTelemetry> {
  if (typeof input.mediaPath !== "string" || input.mediaPath.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "mediaPath must be a non-empty string");
  }

  const { mediaPath, mediaServices } = input;
  const probe = await mediaServices.probe(mediaPath);
  const warnings: string[] = [...probe.warnings];
  const durationSec = probe.provenance.durationSec;

  let scenes: ReferenceBreakdownTelemetry["scenes"];
  if (probe.hasVideo) {
    const sceneOpts = {
      ...(input.sceneThreshold !== undefined ? { threshold: input.sceneThreshold } : {}),
      ...(input.minSceneDurationSec !== undefined
        ? { minSceneDurationSec: input.minSceneDurationSec }
        : {}),
    };
    const sceneAnalysis = await mediaServices.detectScenes(mediaPath, sceneOpts);
    warnings.push(...sceneAnalysis.warnings);

    const cutCount = sceneAnalysis.cuts.length;
    const shotCount = sceneAnalysis.shots.length;
    const totalShotSec = sceneAnalysis.shots.reduce((acc, s) => acc + (s.endSec - s.startSec), 0);
    const averageShotLengthSec =
      shotCount > 0 ? round3(totalShotSec / shotCount) : durationSec > 0 ? round3(durationSec) : 0;
    const cutsPerMinute = durationSec > 0 ? round3((cutCount / durationSec) * 60) : 0;

    scenes = {
      cutCount,
      shotCount,
      averageShotLengthSec,
      cutsPerMinute,
      cutTimestampsSec: sceneAnalysis.cuts.map((c) => round3(c.timestampSec)),
    };
  } else {
    warnings.push("No video stream present; skipped scene detection.");
  }

  let rhythm: ReferenceBreakdownTelemetry["rhythm"];
  let loudness: ReferenceBreakdownTelemetry["loudness"];

  if (probe.hasAudio) {
    const beatOpts = {
      ...(input.bpmHint !== undefined ? { bpmHint: input.bpmHint } : {}),
      ...(input.beatsPerBar !== undefined ? { beatsPerBar: input.beatsPerBar } : {}),
    };
    const loudnessOpts = {
      ...(input.blackLeadLookaheadSec !== undefined
        ? { blackLeadLookaheadSec: input.blackLeadLookaheadSec }
        : {}),
    };

    const [beatAnalysis, loudnessReport] = await Promise.all([
      mediaServices.detectBeats(mediaPath, beatOpts),
      mediaServices.analyzeLoudness(mediaPath, loudnessOpts),
    ]);

    warnings.push(...beatAnalysis.warnings, ...loudnessReport.warnings);

    rhythm = {
      bpm: round3(beatAnalysis.bpm),
      beatsPerBar: beatAnalysis.beatsPerBar,
      beatCount: beatAnalysis.beats.length,
      offsetSec: round3(beatAnalysis.offsetSec),
    };

    loudness = {
      integratedLufs: round3(loudnessReport.integratedLufs),
      truePeakDbtp: round3(loudnessReport.truePeakDbtp),
      loudnessRangeLu: round3(loudnessReport.loudnessRangeLu),
      isClipping: loudnessReport.isClipping,
      blackLeadSec: round3(loudnessReport.blackLeadSec),
    };
  } else {
    warnings.push("No audio stream present; skipped beat and loudness analysis.");
  }

  return ReferenceBreakdownTelemetrySchema.parse({
    schemaVersion: 1,
    provenance: probe.provenance,
    formatName: probe.formatName,
    ...(probe.width !== undefined ? { width: probe.width } : {}),
    ...(probe.height !== undefined ? { height: probe.height } : {}),
    hasVideo: probe.hasVideo,
    hasAudio: probe.hasAudio,
    ...(scenes !== undefined ? { scenes } : {}),
    ...(rhythm !== undefined ? { rhythm } : {}),
    ...(loudness !== undefined ? { loudness } : {}),
    warnings,
  });
}

/**
 * Convenience factory creating default local FFmpeg/FFprobe-backed
 * `ReferenceBreakdownMediaServices` via `@pulse/media-engine`.
 */
export function createDefaultReferenceBreakdownMediaServices(opts?: {
  ffmpegPath?: string;
  ffprobePath?: string;
}): ReferenceBreakdownMediaServices {
  const runner = new FfmpegRunner({
    ...(opts?.ffmpegPath !== undefined ? { ffmpegPath: opts.ffmpegPath } : {}),
    ...(opts?.ffprobePath !== undefined ? { ffprobePath: opts.ffprobePath } : {}),
  });
  const prober = new MediaProber(runner);

  return {
    probe: (filePath) => prober.probe(filePath),
    detectScenes: (filePath, sceneOpts) => detectScenes(runner, prober, filePath, sceneOpts),
    detectBeats: (filePath, beatOpts) => detectBeats(runner, prober, filePath, beatOpts),
    analyzeLoudness: (filePath, loudOpts) => analyzeLoudness(runner, prober, filePath, loudOpts),
  };
}
