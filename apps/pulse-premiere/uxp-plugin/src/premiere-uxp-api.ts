import { PulseError } from "@pulse/protocol";

export type MaybePromise<T> = T | Promise<T>;

/** Opaque action token returned by Premiere Pro 25.6+ UXP `create*Action` methods. */
export interface UxpAction {
  readonly __uxpActionBrand?: unique symbol;
}

export interface UxpCompoundAction {
  addAction(action: UxpAction): void;
}

export interface UxpTickTime {
  ticks?: string | number;
  ticksNumber?: number;
  seconds?: number;
}

export interface UxpTickTimeFactory {
  createWithSeconds(seconds: number): UxpTickTime;
  createWithTicks?(ticks: string): UxpTickTime;
  TIME_ZERO?: UxpTickTime;
}

export interface UxpComponentParam {
  displayName?: string;
  matchName?: string;
  getDisplayName?(): MaybePromise<string>;
  getMatchName?(): MaybePromise<string>;
  getValue?(): MaybePromise<unknown>;
  getStartValue?(): MaybePromise<unknown>;
  isTimeVarying?(): MaybePromise<boolean>;
  isColor?(): MaybePromise<boolean>;
  createSetValueAction?(value: unknown, updateUI?: boolean): UxpAction;
  createSetTimeVaryingAction?(timeVarying: boolean): UxpAction;
  createAddKeyframeAction?(time: UxpTickTime, value: unknown, interpolation?: string): UxpAction;
  createSetInterpolationAtKeyframeAction?(time: UxpTickTime, interpolation: string): UxpAction;
}

export interface UxpComponent {
  displayName?: string;
  matchName?: string;
  getDisplayName?(): MaybePromise<string>;
  getMatchName?(): MaybePromise<string>;
  getParamList?(): MaybePromise<UxpComponentParam[]>;
  getParamCount?(): MaybePromise<number>;
  getParam?(index: number): MaybePromise<UxpComponentParam | null>;
}

export interface UxpComponentChain {
  getComponentCount?(): MaybePromise<number>;
  getComponentAtIndex?(index: number): MaybePromise<UxpComponent | null>;
  getComponents?(): MaybePromise<UxpComponent[]>;
  createAppendComponentAction?(component: UxpComponent): UxpAction;
  createAddVideoFilterAction?(component: UxpComponent): UxpAction;
  createRemoveComponentAction?(component: UxpComponent): UxpAction;
}

export interface UxpProjectItem {
  name: string;
  nodeId?: string;
  treePath?: string;
  type?: number | "clip" | "bin" | "sequence" | "root" | "file" | "unknown";
  isBin?: boolean;
  getName?(): MaybePromise<string>;
  getNodeId?(): MaybePromise<string>;
  getMediaPath?(): MaybePromise<string | null | undefined>;
  getMediaFilePath?(): MaybePromise<string | null | undefined>;
  getItems?(): MaybePromise<UxpProjectItem[]>;
  createBinAction?(name: string, makeUnique?: boolean): UxpAction;
  createBin?(name: string): MaybePromise<UxpProjectItem>;
  createMoveItemAction?(item: UxpProjectItem, destinationBin: UxpProjectItem): UxpAction;
  createRemoveItemAction?(item: UxpProjectItem): UxpAction;
  createSetInPointAction?(time: UxpTickTime, mediaType?: number): UxpAction;
  createSetOutPointAction?(time: UxpTickTime, mediaType?: number): UxpAction;
  setInPoint?(time: UxpTickTime): MaybePromise<void>;
  setOutPoint?(time: UxpTickTime): MaybePromise<void>;
}

export interface UxpTrackItem {
  name?: string;
  getName?(): MaybePromise<string>;
  getProjectItem?(): MaybePromise<UxpProjectItem | null | undefined>;
  getStartTime?(): MaybePromise<UxpTickTime>;
  getEndTime?(): MaybePromise<UxpTickTime>;
  getInPoint?(): MaybePromise<UxpTickTime>;
  getOutPoint?(): MaybePromise<UxpTickTime>;
  isDisabled?(): MaybePromise<boolean>;
  isSelected?(): MaybePromise<boolean>;
  getComponentChain?(): MaybePromise<UxpComponentChain | null | undefined>;
  createSetStartAction?(time: UxpTickTime): UxpAction;
  createSetEndAction?(time: UxpTickTime): UxpAction;
  createSetInPointAction?(time: UxpTickTime): UxpAction;
  createSetOutPointAction?(time: UxpTickTime): UxpAction;
  createSetDisabledAction?(disabled: boolean): UxpAction;
  createAddVideoTransitionAction?(transition: unknown, isStart?: boolean): UxpAction;
  createRemoveVideoTransitionAction?(name?: string): UxpAction;
}

export interface UxpTrack {
  name?: string;
  index?: number;
  getName?(): MaybePromise<string>;
  getTrackItems?(itemType?: number, includeEmpty?: boolean): MaybePromise<UxpTrackItem[]>;
  isMuted?(): MaybePromise<boolean>;
  isLocked?(): MaybePromise<boolean>;
  createSetMutedAction?(muted: boolean): UxpAction;
  createSetLockedAction?(locked: boolean): UxpAction;
  getTransitions?(): MaybePromise<
    Array<{ name?: string; displayName?: string; start?: UxpTickTime }>
  >;
}

export interface UxpMarker {
  guid: string;
  start?: UxpTickTime;
  duration?: UxpTickTime;
  name?: string;
  comments?: string;
  colorIndex?: number;
  getStart?(): MaybePromise<UxpTickTime>;
  getDuration?(): MaybePromise<UxpTickTime>;
  getName?(): MaybePromise<string>;
  getComments?(): MaybePromise<string>;
  getColorIndex?(): MaybePromise<number | undefined>;
  createSetNameAction?(name: string): UxpAction;
  createSetCommentsAction?(comments: string): UxpAction;
  createSetDurationAction?(duration: UxpTickTime): UxpAction;
  createSetColorByIndexAction?(colorIndex: number): UxpAction;
}

export interface UxpMarkersContainer {
  getMarkers(): MaybePromise<UxpMarker[]>;
  createAddMarkerAction(
    name: string,
    type: string,
    start: UxpTickTime,
    duration?: UxpTickTime,
    comments?: string,
    colorIndex?: number,
  ): UxpAction;
  createRemoveMarkerAction(marker: UxpMarker): UxpAction;
  createUpdateMarkerAction?(
    marker: UxpMarker,
    updates: {
      name?: string;
      comments?: string;
      duration?: UxpTickTime;
      colorIndex?: number;
    },
  ): UxpAction;
}

export interface UxpSequence {
  guid: string;
  name: string;
  getName?(): MaybePromise<string>;
  getFrameSize?(): MaybePromise<{ width: number; height: number }>;
  getTimebase?(): MaybePromise<string | number>;
  getEndTime?(): MaybePromise<UxpTickTime>;
  getPlayerPosition?(): MaybePromise<UxpTickTime>;
  getVideoTrackCount?(): MaybePromise<number>;
  getAudioTrackCount?(): MaybePromise<number>;
  getVideoTracks?(): MaybePromise<UxpTrack[]>;
  getAudioTracks?(): MaybePromise<UxpTrack[]>;
  getVideoTrack?(index: number): MaybePromise<UxpTrack | null>;
  getAudioTrack?(index: number): MaybePromise<UxpTrack | null>;
  getSelection?(): MaybePromise<
    Array<{
      mediaType: "video" | "audio";
      trackIndex: number;
      clipIndex: number;
      clip: UxpTrackItem;
    }>
  >;
  getProjectItem?(): MaybePromise<UxpProjectItem | null | undefined>;
  createCloneAction?(): UxpAction;
  createRenameAction?(name: string): UxpAction;
}

export interface UxpSequenceEditor {
  createOverwriteItemAction?(
    projectItem: UxpProjectItem,
    time: UxpTickTime,
    videoTrackIndex: number,
    audioTrackIndex: number,
  ): UxpAction;
  createInsertProjectItemAction?(
    projectItem: UxpProjectItem,
    time: UxpTickTime,
    videoTrackIndex: number,
    audioTrackIndex: number,
  ): UxpAction;
  createRemoveItemsAction?(
    items: UxpTrackItem[],
    ripple?: boolean,
    alignToVideo?: boolean,
  ): UxpAction;
  createAddTracksAction?(
    mediaType: "video" | "audio",
    count: number,
    insertIndex?: number,
  ): UxpAction;
  createRemoveTracksAction?(mediaType: "video" | "audio", trackIndex: number): UxpAction;
  createSplitItemAction?(item: UxpTrackItem, time: UxpTickTime): UxpAction;
  createRazorAction?(
    mediaType: "video" | "audio",
    trackIndex: number,
    time: UxpTickTime,
  ): UxpAction;
}

export interface UxpProject {
  name?: string;
  path?: string;
  getName?(): MaybePromise<string>;
  getPath?(): MaybePromise<string>;
  getActiveSequence(): MaybePromise<UxpSequence | null | undefined>;
  setActiveSequence?(sequence: UxpSequence): MaybePromise<void>;
  getSequences(): MaybePromise<UxpSequence[]>;
  getRootItem(): MaybePromise<UxpProjectItem>;
  lockedAccess<T>(callback: () => T): MaybePromise<T>;
  executeTransaction(
    callback: (compoundAction: UxpCompoundAction) => void,
    undoLabel?: string,
  ): MaybePromise<boolean | void>;
  importFiles(
    files: string[],
    suppressUI: boolean,
    targetBin: UxpProjectItem,
    importAsNumberedStills: boolean,
  ): MaybePromise<boolean>;
  createSequenceFromPreset?(name: string, presetPath: string): MaybePromise<UxpSequence | null>;
  createSequenceFromMedia?(
    name: string,
    items: UxpProjectItem[],
    destinationBin?: UxpProjectItem,
  ): MaybePromise<UxpSequence | null>;
  deleteSequence?(sequence: UxpSequence): MaybePromise<boolean>;
  getUndoStackIndex?(): MaybePromise<number | null | undefined>;
  undo?(steps?: number): MaybePromise<number | void>;
}

export interface UxpVideoFilterFactory {
  getDisplayNames?(): MaybePromise<string[]>;
  getMatchNames?(): MaybePromise<string[]>;
  createComponent?(matchName: string): MaybePromise<UxpComponent | null>;
}

export interface UxpTransitionFactory {
  getVideoTransitionDisplayNames?(): MaybePromise<string[]>;
  getVideoTransitionMatchNames?(): MaybePromise<string[]>;
  createVideoTransition?(matchName: string): MaybePromise<unknown>;
}

export interface UxpExportSequenceResult {
  jobId?: string;
  queued?: boolean;
  batchStarted?: boolean;
}

export interface UxpEncoderManager {
  getManager?(): MaybePromise<UxpEncoderManager>;
  exportSequence?(
    sequence: UxpSequence,
    outputPath: string,
    presetPath: string,
    range: "entire" | "in_to_out" | "work_area",
    options?: { removeOnCompletion?: boolean; startBatch?: boolean },
  ): MaybePromise<UxpExportSequenceResult | boolean>;
}

export interface UxpExporter {
  exportFramePNG?(
    sequence: UxpSequence,
    time: UxpTickTime,
    outputPath?: string,
  ): MaybePromise<Uint8Array | string | { bytes: Uint8Array; width?: number; height?: number }>;
  exportSequence?(
    sequence: UxpSequence,
    outputPath: string,
    presetPath: string,
    range: "entire" | "in_to_out" | "work_area",
    options?: { removeOnCompletion?: boolean; startBatch?: boolean },
  ): MaybePromise<UxpExportSequenceResult | boolean>;
}

export interface PremiereUxpApi {
  appVersion?: string;
  Project: {
    getActiveProject(): MaybePromise<UxpProject | null | undefined>;
  };
  TickTime: UxpTickTimeFactory;
  SequenceEditor?: {
    getEditor(sequence: UxpSequence): MaybePromise<UxpSequenceEditor>;
  };
  Markers?: {
    getMarkers(sequence: UxpSequence): MaybePromise<UxpMarkersContainer>;
  };
  VideoFilterFactory?: UxpVideoFilterFactory;
  TransitionFactory?: UxpTransitionFactory;
  EncoderManager?: UxpEncoderManager;
  Exporter?: UxpExporter;
  readFileBytes?(filePath: string): MaybePromise<Uint8Array>;
}

declare const require: ((moduleId: string) => unknown) | undefined;

type UxpRequireFn = (moduleId: string) => unknown;

function findUxpRequire(): UxpRequireFn | null {
  if (typeof require === "function") {
    return require;
  }
  const g = globalThis as Record<string, unknown>;
  if (typeof g.require === "function") {
    return g.require as UxpRequireFn;
  }
  return null;
}

function isPremiereUxpApi(candidate: unknown): candidate is PremiereUxpApi {
  if (typeof candidate !== "object" || candidate === null) {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  const project = obj.Project as Record<string, unknown> | undefined;
  const tickTime = obj.TickTime as Record<string, unknown> | undefined;
  return (
    typeof project?.getActiveProject === "function" &&
    typeof tickTime?.createWithSeconds === "function"
  );
}

/**
 * Dynamically loads Adobe Premiere Pro 25.6+'s native UXP module (`require("premierepro")`).
 * Throws `PulseError("ERR_HOST_UNREACHABLE")` when called outside Premiere Pro's UXP sandbox.
 */
export function loadPremiereUxpApi(): PremiereUxpApi {
  const uxpRequire = findUxpRequire();
  if (!uxpRequire) {
    throw new PulseError(
      "ERR_HOST_UNREACHABLE",
      "Premiere Pro UXP runtime (require('premierepro')) is not available in this environment. Load the plugin inside Adobe Premiere Pro >= 25.6.0 or switch to CEP 12 (pulse setup --runtime cep).",
    );
  }

  let loaded: unknown;
  try {
    loaded = uxpRequire("premierepro");
  } catch (err) {
    throw new PulseError(
      "ERR_HOST_UNREACHABLE",
      "Failed to load Adobe Premiere Pro UXP module 'premierepro'. Ensure Premiere Pro >= 25.6.0 is running or switch to CEP 12 (pulse setup --runtime cep).",
      undefined,
      { cause: err },
    );
  }

  if (!isPremiereUxpApi(loaded)) {
    throw new PulseError(
      "ERR_HOST_UNREACHABLE",
      "Loaded 'premierepro' module does not expose required Premiere Pro 25.6+ UXP APIs (Project.getActiveProject, TickTime.createWithSeconds).",
    );
  }

  return loaded;
}
