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
