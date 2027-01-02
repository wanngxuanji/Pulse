export {
  FfmpegRunner,
  defaultKillProcessTree,
  escapeFfmpegFilterPath,
  sanitizeFfmpegNumber,
  type FfmpegRunnerOptions,
  type KillTreeFn,
  type RunOptions,
  type RunResult,
  type SpawnFn,
} from "./ffmpeg-runner.js";

export {
  MediaProber,
  computePartialSha256,
  parseRationalFrameRate,
  type ParsedRationalFrameRate,
} from "./probe.js";

export {
  analyzeLoudness,
  detectBeats,
  detectBeatsFromPcm,
  detectScenes,
  detectSilences,
  detectSilencesFromPcm,
  type AnalyzeLoudnessOptions,
  type DetectBeatsOptions,
  type DetectScenesOptions,
  type DetectSilencesOptions,
} from "./analysis.js";

export {
  VISUAL_QA_FILTERGRAPH,
  VISUAL_QA_THRESHOLDS,
  analyzeClipQa,
  analyzeVideoVisualQa,
  clearClipQaCache,
  parseVisualQaStderr,
  type ClipQaOptions,
  type VisualQaMetrics,
} from "./clip-qa.js";

export { validateEditPlan } from "./plan-validator.js";

export { transcribeAudio, type TranscribeAudioOptions } from "./whisper-sidecar.js";

export { compositePngOverBackground } from "./png-utils.js";

export { stageAndPublishFile, type StageAndPublishOptions } from "./atomic-publish.js";

export {
  SfxCatalog,
  mapFreesoundLicense,
  type SfxCatalogOptions,
  type SfxDownloadOptions,
  type SfxSearchInput,
} from "./sfx.js";

export {
  PREMIERE_TICKS_PER_SECOND,
  dbToPremiereLinearLevel,
  extractSpeechRegions,
  mergeSpeechRegions,
  planMusicDucking,
  premiereTicksToSeconds,
  secondsToPremiereTicks,
  sequenceTicksToSourceTicks,
  type DuckingClipBounds,
  type DuckingPlanResult,
  type DuckingTrapezoid,
  type PlanMusicDuckingOptions,
  type PlannedDuckKeyframe,
  type SpeechRegion,
} from "./ducking-planner.js";
