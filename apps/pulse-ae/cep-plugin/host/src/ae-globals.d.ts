interface AeFile {
  name: string;
  fsName: string;
  exists: boolean;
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

interface AeTextDocument {
  text: string;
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
  property(indexOrName: number | string): AePropertyBase | null;
}

interface AePropertyGroup extends AePropertyBase {
  numProperties: number;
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
  hasMin?: boolean;
  hasMax?: boolean;
  minValue?: number;
  maxValue?: number;
  setValue(newValue: unknown): void;
  setValueAtTime(time: number, newValue: unknown): void;
  nearestKeyIndex(time: number): number;
  keyInTemporalEase?(keyIndex: number): AeKeyframeEaseInstance[];
  keyOutTemporalEase?(keyIndex: number): AeKeyframeEaseInstance[];
  setTemporalEaseAtKey(
    keyIndex: number,
    inTemporalEase: AeKeyframeEaseInstance[],
    outTemporalEase: AeKeyframeEaseInstance[],
  ): void;
}

interface AeSourceItem {
  mainSource?: {
    color?: number[];
  };
}

interface AeLayer {
  index: number;
  name: string;
  enabled: boolean;
  inPoint: number;
  outPoint: number;
  startTime: number;
  parent: AeLayer | null;
  adjustmentLayer?: boolean;
  nullLayer?: boolean;
  source?: AeSourceItem | null;
  numProperties: number;
  property(indexOrName: number | string): AePropertyBase | null;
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
  addShape(): AeShapeLayer;
  addNull(duration: number): AeAVLayer;
}

interface AeItem {
  id: number;
  name: string;
}

interface AeCompItem extends AeItem {
  width: number;
  height: number;
  frameRate: number;
  duration: number;
  pixelAspect: number;
  time: number;
  numLayers: number;
  layers: AeLayerCollection;
  selectedLayers: AeLayer[];
  resolutionFactor: [number, number];
  layer(index: number): AeLayer;
  openInViewer?(): unknown;
  saveFrameToPng(time: number, file: AeFile): void;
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
  numItems: number;
  activeItem: AeItem | null;
  items: AeItemCollection;
  item(index: number): AeItem | null;
}

interface AeApplication {
  version: string;
  effects?: AeEffectInfoItem[];
  preferences?: AePreferences;
  project: AeProject | null;
  beginUndoGroup(undoString: string): void;
  endUndoGroup(): void;
  executeCommand(id: number): void;
}

interface AeDollar {
  global: Record<string, unknown>;
}

declare const app: AeApplication;
declare const $: AeDollar;
declare const File: { new (path: string): AeFile };
declare const KeyframeEase: {
  new (speed: number, influence: number): AeKeyframeEaseInstance;
};
declare const CompItem: { new (...args: never[]): AeCompItem };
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

declare let __pulseAeDispatchImpl: ((jsonPayload: string) => string) | undefined;
