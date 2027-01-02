interface AeFolder {
  exists: boolean;
  fsName?: string;
  create(): boolean;
}

interface AeFile {
  name: string;
  fsName: string;
  exists: boolean;
  length?: number;
  modified?: Date;
  parent?: AeFolder | null;
}

interface AeOutputModule {
  templates?: string[];
  file?: AeFile | null;
  applyTemplate?(templateName: string): void;
}

interface AeRenderQueueItem {
  status?: number;
  render?: boolean;
  timeSpanStart?: number;
  timeSpanDuration?: number;
  numOutputModules?: number;
  outputModule(index: number): AeOutputModule;
  remove(): void;
}

interface AeRenderQueueItemCollection {
  add(comp: AeCompItem): AeRenderQueueItem;
  [index: number]: AeRenderQueueItem | undefined;
}

interface AeRenderQueue {
  numItems?: number;
  item?(index: number): AeRenderQueueItem | null;
  items: AeRenderQueueItemCollection;
  render?(): void;
}

interface AePreferences {
  getPrefAsLong(sectionName: string, keyName: string): number;
}

interface AeEffectInfoItem {
  displayName?: string;
  matchName?: string;
  category?: string;
  version?: string;
}

interface AeCharacterRange {
  font?: string;
  fontSize?: number;
  fillColor?: number[];
  applyFill?: boolean;
  strokeColor?: number[];
  strokeWidth?: number;
  applyStroke?: boolean;
  strokeOverFill?: boolean;
  tracking?: number;
  baselineShift?: number;
  allCaps?: boolean;
  smallCaps?: boolean;
  fontCapsOption?: number;
  fauxBold?: boolean;
  fauxItalic?: boolean;
  horizontalScale?: number;
  verticalScale?: number;
}

interface AeTextDocument {
  text: string;
  font?: string;
  fontSize?: number;
  fillColor?: number[];
  applyFill?: boolean;
  strokeColor?: number[];
  strokeWidth?: number;
  applyStroke?: boolean;
  strokeOverFill?: boolean;
  tracking?: number;
  leading?: number;
  autoLeading?: boolean;
  justification?: number;
  horizontalScale?: number;
  verticalScale?: number;
  baselineShift?: number;
  allCaps?: boolean;
  smallCaps?: boolean;
  fontCapsOption?: number;
  fauxBold?: boolean;
  fauxItalic?: boolean;
  characterRange?(startIndex: number, endIndex: number): AeCharacterRange;
}

interface AeFontObject {
  postScriptName?: string;
  familyName?: string;
  styleName?: string;
  location?: string;
  technology?: string;
  isSubstitute?: boolean;
}

interface AeFontsCollection {
  allFonts?: AeFontObject[][] | AeFontObject[];
}

interface AeShapeObject {
  vertices: number[][];
  inTangents: number[][];
  outTangents: number[][];
  closed: boolean;
}

interface AeKeyframeEaseInstance {
  speed: number;
  influence: number;
}

interface AePropertyBase {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  enabled?: boolean;
  isModified?: boolean;
  remove?(): void;
  property(indexOrName: number | string): AePropertyBase | null;
  canAddToMotionGraphicsTemplate?(comp: AeCompItem): boolean;
  addToMotionGraphicsTemplate?(comp: AeCompItem): boolean;
  addToMotionGraphicsTemplateAs?(comp: AeCompItem, name: string): boolean;
}

interface AePropertyGroup extends AePropertyBase {
  numProperties: number;
  maskMode?: number;
  inverted?: boolean;
  canAddProperty?(matchName: string): boolean;
  addProperty(matchName: string): AePropertyGroup | AeProperty;
}

interface AeProperty extends AePropertyBase {
  propertyValueType: number;
  value: unknown;
  numKeys: number;
  canSetExpression?: boolean;
  expressionEnabled: boolean;
  expression: string;
  expressionError?: string;
  dimensionsSeparated?: boolean;
  hasMin?: boolean;
  hasMax?: boolean;
  minValue?: number;
  maxValue?: number;
  setValue(newValue: unknown): void;
  setValueAtTime(time: number, newValue: unknown): void;
  setValueAtKey?(keyIndex: number, newValue: unknown): void;
  removeKey?(keyIndex: number): void;
  valueAtTime?(time: number, preExpression: boolean): unknown;
  nearestKeyIndex(time: number): number;
  keyTime?(keyIndex: number): number;
  keyValue?(keyIndex: number): unknown;
  keyInInterpolationType?(keyIndex: number): number;
  keyOutInterpolationType?(keyIndex: number): number;
  setInterpolationTypeAtKey?(keyIndex: number, inType: number, outType?: number): void;
  keyInTemporalEase?(keyIndex: number): AeKeyframeEaseInstance[];
  keyOutTemporalEase?(keyIndex: number): AeKeyframeEaseInstance[];
  keyInSpatialTangent?(keyIndex: number): number[];
  keyOutSpatialTangent?(keyIndex: number): number[];
  setTemporalEaseAtKey(
    keyIndex: number,
    inTemporalEase: AeKeyframeEaseInstance[],
    outTemporalEase: AeKeyframeEaseInstance[],
  ): void;
  setSpatialAutoBezierAtKey?(keyIndex: number, flag: boolean): void;
  setSpatialContinuousAtKey?(keyIndex: number, flag: boolean): void;
  setSpatialTangentsAtKey?(keyIndex: number, inTangent: number[], outTangent: number[]): void;
  setAlternateSource?(item: AeItem): void;
}

interface AeSourceItem {
  id?: number;
  name?: string;
  width?: number;
  height?: number;
  file?: AeFile | null;
  footageMissing?: boolean;
  numLayers?: number;
  layer?(index: number): AeLayer;
  mainSource?: {
    color?: number[];
    file?: AeFile | null;
  };
}

interface AeRectBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface AeLayer {
  index: number;
  name: string;
  enabled: boolean;
  audioEnabled?: boolean;
  hasAudio?: boolean;
  hasVideo?: boolean;
  solo?: boolean;
  shy?: boolean;
  locked?: boolean;
  selected?: boolean;
  blendingMode?: number;
  motionBlur?: boolean;
  threeDLayer?: boolean;
  collapseTransformation?: boolean;
  canSetCollapseTransformation?: boolean;
  inPoint: number;
  outPoint: number;
  startTime: number;
  parent: AeLayer | null;
  adjustmentLayer?: boolean;
  nullLayer?: boolean;
  autoOrient?: number;
  lightType?: number;
  trackMatteType?: number;
  trackMatteLayer?: AeLayer | null;
  source?: AeSourceItem | null;
  audioLevels?: AeProperty;
  timeRemap?: AeProperty;
  numProperties: number;
  property(indexOrName: number | string): AePropertyBase | null;
  sourceRectAtTime?(time: number, extents: boolean): AeRectBounds;
  setTrackMatte?(matteLayer: AeLayer | null, trackMatteType: number): void;
  removeTrackMatte?(): void;
  applyPreset?(presetFile: AeFile): void;
  moveBefore?(layer: AeLayer): void;
  moveAfter?(layer: AeLayer): void;
  moveToBeginning?(): void;
  moveToEnd?(): void;
  duplicate?(): AeLayer;
  remove?(): void;
  addToMotionGraphicsTemplateAs?(comp: AeCompItem, name: string): boolean;
  addToMotionGraphicsTemplate?(comp: AeCompItem): boolean;
}

type AeAVLayer = AeLayer;
type AeTextLayer = AeLayer;
type AeShapeLayer = AeLayer;
type AeCameraLayer = AeLayer;
type AeLightLayer = AeLayer;

interface AeLayerCollection {
  addSolid(
    color: number[],
    name: string,
    width: number,
    height: number,
    pixelAspect: number,
    duration: number,
  ): AeAVLayer;
  addText(sourceText: string): AeTextLayer;
  addBoxText?(boxSize: number[]): AeTextLayer;
  addShape(): AeShapeLayer;
  addNull(duration: number): AeAVLayer;
  addCamera?(name: string, centerPoint: number[]): AeCameraLayer;
  addLight?(name: string, centerPoint: number[]): AeLightLayer;
  add?(item: AeItem, duration?: number): AeAVLayer;
  precompose?(layerIndices: number[], name: string, moveAllAttributes: boolean): AeCompItem;
}

interface AeItem {
  id: number;
  name: string;
  file?: AeFile | null;
}

interface AeCompItem extends AeItem {
  width: number;
  height: number;
  frameRate: number;
  duration: number;
  pixelAspect: number;
  time: number;
  workAreaStart?: number;
  workAreaDuration?: number;
  motionBlur?: boolean;
  shutterAngle?: number;
  bgColor?: number[];
  numLayers: number;
  layers: AeLayerCollection;
  selectedLayers: AeLayer[];
  resolutionFactor: [number, number];
  renderer?: string;
  renderers?: string[];
  layer(index: number): AeLayer;
  openInViewer?(): unknown;
  saveFrameToPng(time: number, file: AeFile): void;
  exportAsMotionGraphicsTemplate?(doOverWriteFileIfExisting: boolean, filePath: string): boolean;
  motionGraphicsTemplateName?: string;
  motionGraphicsTemplateControllerCount?: number;
  getMotionGraphicsTemplateControllerName?(index: number): string;
  setMotionGraphicsControllerName?(index: number, name: string): string;
}

interface AeImportOptionsInstance {
  file: AeFile;
}

interface AeItemCollection {
  addComp(
    name: string,
    width: number,
    height: number,
    pixelAspect: number,
    duration: number,
    frameRate: number,
  ): AeCompItem;
}

interface AeProject {
  file: AeFile | null;
  dirty?: boolean;
  numItems: number;
  activeItem: AeItem | null;
  items: AeItemCollection;
  renderQueue?: AeRenderQueue;
  item(index: number): AeItem | null;
  itemByID?(id: number): AeItem | null;
  importFile?(importOptions: AeImportOptionsInstance): AeItem;
  save?(): void;
}

interface AeApplication {
  version: string;
  effects?: AeEffectInfoItem[];
  fonts?: AeFontsCollection;
  preferences?: AePreferences;
  project: AeProject | null;
  beginUndoGroup(undoString: string): void;
  endUndoGroup(): void;
  beginSuppressDialogs?(): void;
  endSuppressDialogs?(alert: boolean): void;
  onError?: ((err: unknown) => void) | null;
  executeCommand(id: number): void;
}

interface AeDollar {
  global: Record<string, unknown>;
}

declare const app: AeApplication;
declare const $: AeDollar;
declare const File: { new (path: string): AeFile };
declare const Shape: { new (): AeShapeObject };
declare const ImportOptions: { new (file: AeFile): AeImportOptionsInstance };
declare const KeyframeEase: {
  new (speed: number, influence: number): AeKeyframeEaseInstance;
};
declare const CompItem: { new (...args: never[]): AeCompItem };
declare const FootageItem: { new (...args: never[]): AeItem };
declare const TextLayer: { new (...args: never[]): AeTextLayer };
declare const ShapeLayer: { new (...args: never[]): AeShapeLayer };
declare const AVLayer: { new (...args: never[]): AeAVLayer };
declare const CameraLayer: { new (...args: never[]): AeCameraLayer };
declare const LightLayer: { new (...args: never[]): AeLightLayer };
declare const PropertyType: {
  PROPERTY: number;
  INDEXED_GROUP: number;
  NAMED_GROUP: number;
};
declare const PropertyValueType: {
  NO_VALUE: number;
  ThreeD_SPATIAL: number;
  ThreeD: number;
  TwoD_SPATIAL: number;
  TwoD: number;
  OneD: number;
  COLOR: number;
  CUSTOM_VALUE: number;
  MARKER: number;
  LAYER_INDEX: number;
  MASK_INDEX: number;
  SHAPE: number;
  TEXT_DOCUMENT: number;
};
declare const KeyframeInterpolationType: {
  LINEAR: number;
  BEZIER: number;
  HOLD: number;
};
declare const BlendingMode: {
  NORMAL: number;
  DISSOLVE: number;
  DARKEN: number;
  MULTIPLY: number;
  COLOR_BURN: number;
  LINEAR_BURN: number;
  LIGHTEN: number;
  SCREEN: number;
  COLOR_DODGE: number;
  LINEAR_DODGE: number;
  ADD: number;
  OVERLAY: number;
  SOFT_LIGHT: number;
  HARD_LIGHT: number;
  VIVID_LIGHT: number;
  LINEAR_LIGHT: number;
  DIFFERENCE: number;
  EXCLUSION: number;
  HUE: number;
  SATURATION: number;
  COLOR: number;
  LUMINOSITY: number;
};
declare const TrackMatteType: {
  NO_TRACK_MATTE: number;
  ALPHA: number;
  ALPHA_INVERTED: number;
  LUMA: number;
  LUMA_INVERTED: number;
};
declare const MaskMode: {
  NONE: number;
  ADD: number;
  SUBTRACT: number;
  INTERSECT: number;
  LIGHTEN: number;
  DARKEN: number;
  DIFFERENCE: number;
};
declare const ParagraphJustification: {
  LEFT_JUSTIFY: number;
  RIGHT_JUSTIFY: number;
  CENTER_JUSTIFY: number;
  FULL_JUSTIFY_LASTLINE_LEFT: number;
  FULL_JUSTIFY_LASTLINE_RIGHT: number;
  FULL_JUSTIFY_LASTLINE_CENTER: number;
  FULL_JUSTIFY_LASTLINE_FULL: number;
};
declare const LightType: {
  PARALLEL: number;
  SPOT: number;
  POINT: number;
  AMBIENT: number;
};
declare const AutoOrientType: {
  NO_AUTO_ORIENT: number;
  ALONG_PATH: number;
  CAMERA_OR_POINT_OF_INTEREST: number;
};
declare const FontCapsOption: {
  FONT_NORMAL_CAPS: number;
  FONT_ALL_CAPS: number;
  FONT_ALL_SMALL_CAPS: number;
  FONT_SMALL_CAPS: number;
};
declare const RQItemStatus: {
  WILL_CONTINUE?: number;
  NEEDS_OUTPUT?: number;
  UNQUEUED?: number;
  QUEUED?: number;
  RENDERING?: number;
  USER_STOPPED?: number;
  ERR_STOPPED?: number;
  DONE?: number;
};

declare let __pulseAeDispatchImpl: ((jsonPayload: string) => string) | undefined;
