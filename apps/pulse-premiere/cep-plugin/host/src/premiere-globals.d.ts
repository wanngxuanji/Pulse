interface PremiereTime {
  seconds: number;
  ticks: string;
}

interface PremiereFile {
  fsName: string;
  exists: boolean;
}

interface PremiereComponentParam {
  displayName: string;
  matchName?: string;
  isColor?: boolean | (() => boolean);
  getValue(): unknown;
  setValue(value: unknown, updateUI?: boolean): boolean | void;
  isTimeVarying?(): boolean;
  setTimeVarying?(varying: boolean): boolean | void;
  addKey?(time: number): boolean | void;
  setValueAtKey?(time: number, value: unknown, updateUI?: boolean): boolean | void;
  setInterpolationTypeAtKey?(
    time: number,
    interpolationType: number,
    updateUI?: boolean,
  ): boolean | void;
}

interface PremiereComponentParamCollection {
  numItems: number;
  [index: number]: PremiereComponentParam | undefined;
}

interface PremiereComponent {
  displayName: string;
  matchName?: string;
  properties: PremiereComponentParamCollection;
}

interface PremiereComponentCollection {
  numItems: number;
  [index: number]: PremiereComponent | undefined;
}

interface PremiereProjectItem {
  nodeId: string;
  name: string;
  type: number;
  children?: PremiereProjectItemCollection;
  getMediaPath?(): string;
  createBin?(name: string): PremiereProjectItem;
  moveBin?(destinationBin: PremiereProjectItem): boolean | number | void;
  deleteBin?(): boolean | void;
  isSequence?(): boolean;
  setInPoint?(time: string | number, mediaType?: number): boolean | void;
  setOutPoint?(time: string | number, mediaType?: number): boolean | void;
  getInPoint?(mediaType?: number): PremiereTime | undefined;
  getOutPoint?(mediaType?: number): PremiereTime | undefined;
  duration?: PremiereTime;
}

interface PremiereProjectItemCollection {
  numItems: number;
  [index: number]: PremiereProjectItem | undefined;
}

interface PremiereTrackItem {
  name: string;
  nodeId?: string;
  mediaType?: string;
  start: PremiereTime;
  end: PremiereTime;
  inPoint: PremiereTime;
  outPoint: PremiereTime;
  disabled?: boolean;
  projectItem?: PremiereProjectItem | null;
  components?: PremiereComponentCollection;
  isSelected?(): boolean;
  getLinkedItems?(): PremiereTrackItemCollection;
  getMGTComponent?(): PremiereComponent | null | undefined;
  remove(inRipple?: boolean, inAlignToVideo?: boolean): boolean | void;
}

interface PremiereTrackItemCollection {
  numItems: number;
  [index: number]: PremiereTrackItem | undefined;
}

interface PremiereTransition {
  name?: string;
  displayName?: string;
  start?: PremiereTime;
  end?: PremiereTime;
  remove(inRipple?: boolean, inAlignToVideo?: boolean): boolean | void;
}

interface PremiereTransitionCollection {
  numItems: number;
  [index: number]: PremiereTransition | undefined;
}

interface PremiereTrack {
  name: string;
  clips: PremiereTrackItemCollection;
  transitions?: PremiereTransitionCollection;
  isMuted(): boolean;
  setMute(mute: number): boolean | void;
  isLocked(): boolean;
  setLocked(locked: number): boolean | void;
  overwriteClip(item: PremiereProjectItem, time: PremiereTime | number): boolean | void;
  insertClip(item: PremiereProjectItem, time: PremiereTime | number): boolean | void;
}

interface PremiereTrackCollection {
  numTracks: number;
  [index: number]: PremiereTrack | undefined;
}

interface PremiereMarkerObj {
  guid: string;
  name: string;
  comments: string;
  start: PremiereTime;
  end: PremiereTime;
  getColorByIndex?(): number;
  setColorByIndex?(index: number): void;
}

interface PremiereMarkerCollection {
  numMarkers?: number | (() => number);
  getFirstMarker(): PremiereMarkerObj | undefined;
  getNextMarker(current: PremiereMarkerObj): PremiereMarkerObj | undefined;
  createMarker(time: number): PremiereMarkerObj;
  deleteMarker(marker: PremiereMarkerObj): void;
}

interface PremiereSequence {
  sequenceID: string;
  name: string;
  timebase: string | number;
  frameSizeHorizontal: number;
  frameSizeVertical: number;
  end: string | number;
  projectItem?: PremiereProjectItem | null;
  videoTracks: PremiereTrackCollection;
  audioTracks: PremiereTrackCollection;
  markers?: PremiereMarkerCollection;
  getPlayerPosition(): PremiereTime;
  setPlayerPosition?(ticks: string): void;
  getInPoint?(): string | number;
  getOutPoint?(): string | number;
  setInPoint?(timeInSeconds: number | string): boolean | void;
  setOutPoint?(timeInSeconds: number | string): boolean | void;
  exportAsMediaDirect?(
    outputPath: string,
    presetPath: string,
    workAreaType: number,
  ): boolean | number | string | void;
  clone(): boolean | void;
  insertVideoTrackAt?(index: number): boolean | void;
  insertAudioTrackAt?(index: number): boolean | void;
  createCaptionTrack?(
    projectItem: PremiereProjectItem,
    startTimeInSeconds: number,
    captionFormat?: number,
  ): boolean;
  importMGT?(
    path: string,
    timeInTicks: string,
    videoTrackOffset: number,
    audioTrackOffset: number,
  ): PremiereTrackItem | null | undefined;
}

interface PremiereSequenceCollection {
  numSequences: number;
  [index: number]: PremiereSequence | undefined;
}

interface PremiereProject {
  name?: string;
  path?: string;
  rootItem: PremiereProjectItem;
  sequences: PremiereSequenceCollection;
  activeSequence: PremiereSequence | null;
  openSequence(sequenceId: string): boolean;
  deleteSequence?(sequence: PremiereSequence): boolean | void;
  deleteItem?(item: PremiereProjectItem): boolean | void;
  importFiles(
    filePaths: string[],
    suppressUI?: boolean,
    targetBin?: PremiereProjectItem,
    importAsNumberedStills?: boolean,
  ): boolean;
  newSequence(name: string, presetPath: string): PremiereSequence | null;
  createNewSequenceFromClips(
    name: string,
    clips: PremiereProjectItem[],
    destinationBin?: PremiereProjectItem,
  ): PremiereSequence | null;
}

interface PremiereEncoder {
  ENCODE_ENTIRE?: number;
  ENCODE_IN_TO_OUT?: number;
  ENCODE_WORKAREA?: number;
  encodeSequence(
    sequence: PremiereSequence,
    outputPath: string,
    presetPath: string,
    workAreaType: number,
    removeUponCompletion?: number,
  ): string | boolean;
  startBatch?(): boolean | void;
}

interface PremiereApplication {
  version?: string;
  project: PremiereProject | null;
  encoder?: PremiereEncoder;
  enableQE?(): boolean | void;
}

interface PremiereQeEffect {
  name?: string;
}

interface PremiereQeTransition {
  name?: string;
}

interface PremiereQeComponent {
  name?: string;
  matchName?: string;
  remove?(): boolean | void;
}

interface PremiereQeTrackItem {
  type?: string;
  name?: string;
  start?: PremiereTime;
  numComponents?: number;
  getComponentAt?(index: number): PremiereQeComponent | null | undefined;
  addVideoEffect?(effect: PremiereQeEffect): boolean | void;
  addAudioEffect?(effect: PremiereQeEffect): boolean | void;
  addTransition?(
    transition: PremiereQeTransition,
    atStart?: boolean,
    durationTimecode?: string,
    alignment?: number,
    singleSided?: boolean,
  ): boolean | void;
}

interface PremiereQeTrack {
  numItems: number;
  getItemAt(index: number): PremiereQeTrackItem | null | undefined;
  razor?(timecode: string): boolean | void;
}

interface PremiereQeSequence {
  guid?: string;
  name?: string;
  numVideoTracks: number;
  numAudioTracks: number;
  getVideoTrackAt(index: number): PremiereQeTrack | null | undefined;
  getAudioTrackAt(index: number): PremiereQeTrack | null | undefined;
  addTracks?(
    numVideoTracks: number,
    videoTrackInsertIndex: number,
    numAudioTracks: number,
    audioTrackType?: number,
    audioTrackInsertIndex?: number,
  ): boolean | void;
  removeVideoTrack?(index: number): boolean | void;
  removeAudioTrack?(index: number): boolean | void;
  exportFramePNG?(timecode: string, outputPathWithoutExt: string): boolean | void;
}

interface PremiereQeProject {
  numSequences?(): number;
  getSequenceAt?(index: number): PremiereQeSequence | null | undefined;
  getActiveSequence?(): PremiereQeSequence | null | undefined;
  undoStackIndex?(): number;
  undo?(): boolean | void;
  getVideoEffectByName?(name: string): PremiereQeEffect | null | undefined;
  getAudioEffectByName?(name: string): PremiereQeEffect | null | undefined;
  getVideoEffectList?(): string[] | null | undefined;
  getAudioEffectList?(): string[] | null | undefined;
  getVideoTransitionByName?(name: string): PremiereQeTransition | null | undefined;
  getAudioTransitionByName?(name: string): PremiereQeTransition | null | undefined;
  getVideoTransitionList?(): string[] | null | undefined;
  getAudioTransitionList?(): string[] | null | undefined;
}

interface PremiereQeNamespace {
  project?: PremiereQeProject;
}

interface PremiereDollar {
  global: Record<string, unknown>;
}

declare const app: PremiereApplication;
declare const qe: PremiereQeNamespace | undefined;
declare const $: PremiereDollar;
declare const Time: { new (): PremiereTime } | undefined;
declare const File: { new (path: string): PremiereFile };

declare let __pulsePremiereDispatchImpl: ((jsonPayload: string) => string) | undefined;
declare let __PULSE_PREMIERE_HOST_HASH: string | undefined;
