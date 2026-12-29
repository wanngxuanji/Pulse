import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { deflateSync, inflateSync } from "node:zlib";
import {
  AE_METHODS,
  AeGetEditContextResultSchema,
  PulseError,
  type ExecutionContext,
} from "@pulse/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AeCepHostAdapter, resolveAeMethodTier } from "../src/ae-host-adapter.js";
import { stitchPngContactSheet } from "../src/png-contact-sheet.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const hostBuildScript = path.join(pluginRoot, "host", "build-host.mjs");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-ae-host.jsx");

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC32_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createSolidPng(
  width: number,
  height: number,
  rgba: [number, number, number, number],
  options?: { colorType?: 2 | 6; filterType?: 0 | 1 | 2 | 3 | 4 },
): Buffer {
  const colorType = options?.colorType ?? 6;
  const filterType = options?.filterType ?? 0;
  const bpp = colorType === 2 ? 3 : 4;
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * stride + x * bpp;
      pixels[idx] = rgba[0];
      pixels[idx + 1] = rgba[1];
      pixels[idx + 2] = rgba[2];
      if (bpp === 4) {
        pixels[idx + 3] = rgba[3];
      }
    }
  }

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (1 + stride);
    raw[rowOut] = filterType;
    for (let x = 0; x < stride; x += 1) {
      const cur = pixels[y * stride + x]!;
      const a = x >= bpp ? pixels[y * stride + x - bpp]! : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y > 0 ? pixels[(y - 1) * stride + x - bpp]! : 0;
      let filtered = cur;
      if (filterType === 1) filtered = (cur - a) & 0xff;
      else if (filterType === 2) filtered = (cur - b) & 0xff;
      else if (filterType === 3) filtered = (cur - ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) filtered = (cur - paeth(a, b, c)) & 0xff;
      raw[rowOut + 1 + x] = filtered;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function decodePngAndVerifyCrc(buf: Buffer): {
  width: number;
  height: number;
  colorType: number;
  pixels: Buffer;
} {
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idats: Buffer[] = [];
  let sawIend = false;

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(buf.subarray(offset + 4, offset + 8 + length));
    expect(storedCrc, `CRC mismatch in ${type}`).toBe(computedCrc);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
  }
  expect(sawIend).toBe(true);

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idats), { maxOutputLength: height * (1 + stride) + 1 });
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * (1 + stride)]).toBe(0);
    raw.copy(pixels, y * stride, y * (1 + stride) + 1, (y + 1) * (1 + stride));
  }
  return { width, height, colorType, pixels };
}

interface MockProp {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  propertyValueType: number;
  value: unknown;
  numKeys: number;
  keyframes: Array<{
    time: number;
    value: unknown;
    inInterp: number;
    outInterp: number;
    inEase?: unknown[];
    outEase?: unknown[];
  }>;
  canSetExpression: boolean;
  expressionEnabled: boolean;
  expression: string;
  expressionError: string;
  dimensionsSeparated: boolean;
  setValue: (v: unknown) => void;
  setValueAtTime: (t: number, v: unknown) => void;
  nearestKeyIndex: (t: number) => number;
  keyTime: (k: number) => number;
  keyInInterpolationType: (k: number) => number;
  keyOutInterpolationType: (k: number) => number;
  setInterpolationTypeAtKey: (k: number, inType: number, outType?: number) => void;
  setTemporalEaseAtKey: (k: number, inEase: unknown[], outEase: unknown[]) => void;
  property: (id: string | number) => unknown;
}

interface MockGroup {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  enabled: boolean;
  maskMode?: number;
  inverted?: boolean;
  children: Array<MockProp | MockGroup>;
  readonly numProperties: number;
  canAddProperty: (mn: string) => boolean;
  addProperty: (mn: string) => MockProp | MockGroup;
  property: (id: string | number) => MockProp | MockGroup | null;
  remove?: () => void;
}

const PROPERTY_TYPE = { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 };
const PROPERTY_VALUE_TYPE = {
  NO_VALUE: 6412,
  ThreeD_SPATIAL: 6413,
  ThreeD: 6414,
  TwoD_SPATIAL: 6415,
  TwoD: 6416,
  OneD: 6417,
  COLOR: 6418,
  CUSTOM_VALUE: 6419,
  MARKER: 6420,
  LAYER_INDEX: 6421,
  MASK_INDEX: 6422,
  SHAPE: 6423,
  TEXT_DOCUMENT: 6424,
};
const KEYFRAME_INTERP = { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 };
const BLENDING_MODE = {
  NORMAL: 5212,
  DISSOLVE: 5213,
  DARKEN: 5214,
  MULTIPLY: 5215,
  COLOR_BURN: 5216,
  LINEAR_BURN: 5217,
  LIGHTEN: 5218,
  SCREEN: 5219,
  COLOR_DODGE: 5220,
  LINEAR_DODGE: 5221,
  ADD: 5222,
  OVERLAY: 5223,
  SOFT_LIGHT: 5224,
  HARD_LIGHT: 5225,
  VIVID_LIGHT: 5226,
  LINEAR_LIGHT: 5227,
  DIFFERENCE: 5228,
  EXCLUSION: 5229,
  HUE: 5230,
  SATURATION: 5231,
  COLOR: 5232,
  LUMINOSITY: 5233,
};
const TRACK_MATTE_TYPE = {
  NO_TRACK_MATTE: 5012,
  ALPHA: 5013,
  ALPHA_INVERTED: 5014,
  LUMA: 5015,
  LUMA_INVERTED: 5016,
};
const MASK_MODE = {
  NONE: 6812,
  ADD: 6813,
  SUBTRACT: 6814,
  INTERSECT: 6815,
  LIGHTEN: 6816,
  DARKEN: 6817,
  DIFFERENCE: 6818,
};
const PARAGRAPH_JUSTIFICATION = {
  LEFT_JUSTIFY: 7413,
  RIGHT_JUSTIFY: 7414,
  CENTER_JUSTIFY: 7415,
  FULL_JUSTIFY_LASTLINE_LEFT: 7416,
  FULL_JUSTIFY_LASTLINE_RIGHT: 7417,
  FULL_JUSTIFY_LASTLINE_CENTER: 7418,
  FULL_JUSTIFY_LASTLINE_FULL: 7419,
};
const LIGHT_TYPE = { PARALLEL: 4412, SPOT: 4413, POINT: 4414, AMBIENT: 4415 };
const FONT_CAPS_OPTION = {
  FONT_NORMAL_CAPS: 7612,
  FONT_ALL_CAPS: 7613,
  FONT_ALL_SMALL_CAPS: 7614,
  FONT_SMALL_CAPS: 7615,
};

function makeMockProp(
  name: string,
  matchName: string,
  initialValue: unknown,
  valueType = PROPERTY_VALUE_TYPE.OneD,
  onSetValue?: (v: unknown) => void,
): MockProp {
  const prop: MockProp = {
    name,
    matchName,
    propertyIndex: 1,
    propertyType: PROPERTY_TYPE.PROPERTY,
    propertyValueType: valueType,
    value: initialValue,
    numKeys: 0,
    keyframes: [],
    canSetExpression: true,
    expressionEnabled: false,
    expression: "",
    expressionError: "",
    dimensionsSeparated: false,
    setValue(v: unknown) {
      if (onSetValue) onSetValue(v);
      this.value = v;
    },
    setValueAtTime(t: number, v: unknown) {
      const existing = this.keyframes.find((k) => Math.abs(k.time - t) < 1e-6);
      if (existing) {
        existing.value = v;
      } else {
        this.keyframes.push({
          time: t,
          value: v,
          inInterp: KEYFRAME_INTERP.LINEAR,
          outInterp: KEYFRAME_INTERP.LINEAR,
        });
        this.keyframes.sort((a, b) => a.time - b.time);
        this.numKeys = this.keyframes.length;
      }
      this.value = v;
    },
    nearestKeyIndex(t: number) {
      let best = 1;
      let bestDist = Infinity;
      for (let i = 0; i < this.keyframes.length; i += 1) {
        const d = Math.abs(this.keyframes[i]!.time - t);
        if (d < bestDist) {
          bestDist = d;
          best = i + 1;
        }
      }
      return best;
    },
    keyTime(k: number) {
      return this.keyframes[k - 1]?.time ?? 0;
    },
    keyInInterpolationType(k: number) {
      return this.keyframes[k - 1]?.inInterp ?? KEYFRAME_INTERP.LINEAR;
    },
    keyOutInterpolationType(k: number) {
      return this.keyframes[k - 1]?.outInterp ?? KEYFRAME_INTERP.LINEAR;
    },
    setInterpolationTypeAtKey(k: number, inType: number, outType?: number) {
      const kf = this.keyframes[k - 1];
      if (kf) {
        kf.inInterp = inType;
        kf.outInterp = outType ?? inType;
      }
    },
    setTemporalEaseAtKey(k: number, inEase: unknown[], outEase: unknown[]) {
      const kf = this.keyframes[k - 1];
      if (kf) {
        kf.inEase = inEase;
        kf.outEase = outEase;
        kf.inInterp = KEYFRAME_INTERP.BEZIER;
        kf.outInterp = KEYFRAME_INTERP.BEZIER;
      }
    },
    property: () => null,
  };
  return prop;
}

function makeMockGroup(
  name: string,
  matchName: string,
  factory?: (mn: string, parent: MockGroup) => MockProp | MockGroup,
): MockGroup {
  const children: Array<MockProp | MockGroup> = [];
  const reindex = (): void => {
    for (let i = 0; i < children.length; i += 1) {
      children[i]!.propertyIndex = i + 1;
    }
  };
  const group: MockGroup = {
    name,
    matchName,
    propertyIndex: 1,
    propertyType: PROPERTY_TYPE.INDEXED_GROUP,
    enabled: true,
    children,
    get numProperties() {
      return children.length;
    },
    canAddProperty: () => true,
    addProperty(mn: string) {
      const created = factory ? factory(mn, group) : makeMockGroup(mn, mn);
      if ("remove" in created === false || !created.remove) {
        (created as MockGroup).remove = () => {
          const idx = children.indexOf(created);
          if (idx >= 0) {
            children.splice(idx, 1);
            reindex();
          }
        };
      }
      children.push(created);
      reindex();
      return created;
    },
    property(id: string | number) {
      if (typeof id === "number") {
        return children[id - 1] ?? null;
      }
      for (const ch of children) {
        if (ch.matchName === id || ch.name === id) {
          return ch;
        }
      }
      return null;
    },
  };
  return group;
}

function createRichAeVm(bundle: string) {
  function CompItem() {}
  function TextLayer() {}
  function ShapeLayer() {}
  function AVLayer() {}
  function CameraLayer() {}
  function LightLayer() {}
  function FootageItem() {}
  function Shape(this: Record<string, unknown>) {
    this.vertices = [];
    this.inTangents = [];
    this.outTangents = [];
    this.closed = true;
  }
  function ImportOptions(this: { file: unknown }, file: unknown) {
    this.file = file;
  }

  const undoEvents: string[] = [];
  const textDocSetterLog: Array<{ prop: string; value: unknown }> = [];
  const appliedPresets: string[] = [];
  const sourceRectAtTimeCalls: Array<{ layerName: string; time: number; extents: boolean }> = [];
  const existingFiles = new Set<string>(["C:\\Assets\\clip.mp4", "C:\\Presets\\glow.ffx"]);
  let nextCompId = 1;

  function createTextDocument(initialText: string) {
    const state: Record<string, unknown> = {
      text: initialText,
      font: "Arial",
      fontSize: 72,
      fillColor: [1, 1, 1],
      applyFill: true,
      strokeColor: [1, 0, 0],
      strokeWidth: 8,
      applyStroke: true,
      strokeOverFill: false,
      tracking: 250,
      leading: 90,
      autoLeading: true,
      justification: PARAGRAPH_JUSTIFICATION.RIGHT_JUSTIFY,
      horizontalScale: 1.5,
      verticalScale: 1.5,
      baselineShift: 12,
      fontCapsOption: FONT_CAPS_OPTION.FONT_ALL_CAPS,
      fauxBold: true,
      fauxItalic: true,
    };
    const doc: Record<string, unknown> = {};
    for (const key of Object.keys(state)) {
      Object.defineProperty(doc, key, {
        enumerable: true,
        configurable: true,
        get: () => state[key],
        set: (v: unknown) => {
          textDocSetterLog.push({ prop: key, value: v });
          state[key] = v;
          // Real After Effects automatically re-enables applyStroke when strokeWidth or strokeColor is written
          if (key === "strokeWidth" || key === "strokeColor") {
            state.applyStroke = true;
          }
        },
      });
    }
    // Real After Effects throws if allCaps or smallCaps are assigned directly (read-only attributes)
    Object.defineProperty(doc, "allCaps", {
      enumerable: true,
      configurable: true,
      get: () => state.fontCapsOption === FONT_CAPS_OPTION.FONT_ALL_CAPS,
      set: () => {
        throw new Error("Unable to set read-only property 'allCaps'");
      },
    });
    Object.defineProperty(doc, "smallCaps", {
      enumerable: true,
      configurable: true,
      get: () => state.fontCapsOption === FONT_CAPS_OPTION.FONT_SMALL_CAPS,
      set: () => {
        throw new Error("Unable to set read-only property 'smallCaps'");
      },
    });
    return doc;
  }

  function createEffectNode(mn: string): MockGroup {
    const eff = makeMockGroup(mn, mn);
    if (mn === "ADBE Gaussian Blur 2") {
      eff.name = "Gaussian Blur";
      const blur = makeMockProp(
        "Blurriness",
        "ADBE Gaussian Blur 2-0001",
        0,
        PROPERTY_VALUE_TYPE.OneD,
        (v) => {
          if (typeof v !== "number") {
            throw new Error("Blurriness expects a number");
          }
        },
      );
      eff.children.push(blur);
      blur.propertyIndex = 1;
    } else if (mn === "ADBE Glo2") {
      eff.name = "Glow";
      const thresh = makeMockProp("Glow Threshold", "ADBE Glo2-0002", 60, PROPERTY_VALUE_TYPE.OneD);
      const radius = makeMockProp("Glow Radius", "ADBE Glo2-0003", 10, PROPERTY_VALUE_TYPE.OneD);
      eff.children.push(thresh, radius);
      thresh.propertyIndex = 1;
      radius.propertyIndex = 2;
    }
    return eff;
  }

  interface MockLayerObj extends Record<string, unknown> {
    index: number;
    name: string;
    property: (id: string | number) => MockGroup | MockProp | null;
  }

  function createLayer(
    comp: ReturnType<typeof createComp>,
    ctor: { prototype: object },
    name: string,
    opts?: {
      isText?: boolean;
      text?: string;
      isBoxText?: boolean;
      boxSize?: [number, number];
      isShape?: boolean;
      isSolid?: boolean;
      isNull?: boolean;
      isAdjustment?: boolean;
      source?: unknown;
      duration?: number;
    },
  ): MockLayerObj {
    const transform = makeMockGroup("Transform", "ADBE Transform Group");
    const anchor = makeMockProp(
      "Anchor Point",
      "ADBE Anchor Point",
      [0, 0],
      PROPERTY_VALUE_TYPE.TwoD_SPATIAL,
    );
    const position = makeMockProp(
      "Position",
      "ADBE Position",
      [comp.width / 2, comp.height / 2],
      PROPERTY_VALUE_TYPE.TwoD_SPATIAL,
    );
    const posX = makeMockProp(
      "X Position",
      "ADBE Position_0",
      comp.width / 2,
      PROPERTY_VALUE_TYPE.OneD,
    );
    const posY = makeMockProp(
      "Y Position",
      "ADBE Position_1",
      comp.height / 2,
      PROPERTY_VALUE_TYPE.OneD,
    );
    let posValStorage: unknown = [comp.width / 2, comp.height / 2];
    Object.defineProperty(position, "value", {
      enumerable: true,
      configurable: true,
      get: () => {
        if (position.dimensionsSeparated) {
          throw new Error("Cannot read .value on Position when dimensionsSeparated is true");
        }
        return posValStorage;
      },
      set: (v: unknown) => {
        posValStorage = v;
        if (Array.isArray(v) && v.length >= 2) {
          posX.value = v[0];
          posY.value = v[1];
        }
      },
    });
    const scale = makeMockProp("Scale", "ADBE Scale", [100, 100], PROPERTY_VALUE_TYPE.TwoD);
    const rotation = makeMockProp("Rotation", "ADBE Rotate Z", 0, PROPERTY_VALUE_TYPE.OneD);
    const opacity = makeMockProp("Opacity", "ADBE Opacity", 100, PROPERTY_VALUE_TYPE.OneD);
    transform.children.push(anchor, position, scale, rotation, opacity, posX, posY);
    transform.children.forEach((c, idx) => (c.propertyIndex = idx + 1));

    const effectsParade = makeMockGroup("Effects", "ADBE Effect Parade", (mn) =>
      createEffectNode(mn),
    );
    const masksParade = makeMockGroup("Masks", "ADBE Mask Parade", (mn) => {
      const atom = makeMockGroup(mn, mn);
      atom.maskMode = MASK_MODE.ADD;
      atom.inverted = false;
      const maskShape = makeMockProp(
        "Mask Path",
        "ADBE Mask Shape",
        null,
        PROPERTY_VALUE_TYPE.SHAPE,
      );
      const maskFeather = makeMockProp(
        "Mask Feather",
        "ADBE Mask Feather",
        [0, 0],
        PROPERTY_VALUE_TYPE.TwoD,
      );
      const maskOpacity = makeMockProp(
        "Mask Opacity",
        "ADBE Mask Opacity",
        100,
        PROPERTY_VALUE_TYPE.OneD,
      );
      const maskOffset = makeMockProp(
        "Mask Expansion",
        "ADBE Mask Offset",
        0,
        PROPERTY_VALUE_TYPE.OneD,
      );
      atom.children.push(maskShape, maskFeather, maskOpacity, maskOffset);
      atom.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
      return atom;
    });

    const topGroups: Array<MockGroup | MockProp> = [transform, effectsParade, masksParade];

    if (opts?.isText) {
      const textGroup = makeMockGroup("Text", "ADBE Text Properties");
      const doc = createTextDocument(opts.text ?? "");
      const srcText = makeMockProp(
        "Source Text",
        "ADBE Text Document",
        doc,
        PROPERTY_VALUE_TYPE.TEXT_DOCUMENT,
      );
      const animators = makeMockGroup("Animators", "ADBE Text Animators", (mn) => {
        const anim = makeMockGroup(mn, mn);
        const animProps = makeMockGroup("Properties", "ADBE Text Animator Properties", (propMn) =>
          makeMockProp(propMn, propMn, 0, PROPERTY_VALUE_TYPE.OneD),
        );
        const selectors = makeMockGroup("Selectors", "ADBE Text Selectors", (selMn) => {
          const sel = makeMockGroup(selMn, selMn);
          if (selMn === "ADBE Text Selector") {
            const start = makeMockProp(
              "Start",
              "ADBE Text Percent Start",
              0,
              PROPERTY_VALUE_TYPE.OneD,
            );
            const end = makeMockProp("End", "ADBE Text Percent End", 100, PROPERTY_VALUE_TYPE.OneD);
            const adv = makeMockGroup("Advanced", "ADBE Text Range Advanced");
            const basedOn = makeMockProp(
              "Based On",
              "ADBE Text Range Type2",
              1,
              PROPERTY_VALUE_TYPE.OneD,
            );
            const shape = makeMockProp(
              "Shape",
              "ADBE Text Range Shape",
              1,
              PROPERTY_VALUE_TYPE.OneD,
            );
            const easeHigh = makeMockProp(
              "Ease High",
              "ADBE Text Levels Max Ease",
              0,
              PROPERTY_VALUE_TYPE.OneD,
            );
            const easeLow = makeMockProp(
              "Ease Low",
              "ADBE Text Levels Min Ease",
              0,
              PROPERTY_VALUE_TYPE.OneD,
            );
            adv.children.push(basedOn, shape, easeHigh, easeLow);
            adv.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
            sel.children.push(start, end, adv);
            sel.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
          } else if (selMn === "ADBE Text Expressible Selector") {
            const basedOn = makeMockProp(
              "Based On",
              "ADBE Text Expressible Based On",
              1,
              PROPERTY_VALUE_TYPE.OneD,
            );
            const amount = makeMockProp(
              "Amount",
              "ADBE Text Expressible Amount",
              [100, 100, 100],
              PROPERTY_VALUE_TYPE.ThreeD,
            );
            sel.children.push(basedOn, amount);
            sel.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
          } else {
            const basedOn = makeMockProp(
              "Based On",
              "ADBE Text Range Type2",
              1,
              PROPERTY_VALUE_TYPE.OneD,
            );
            sel.children.push(basedOn);
            basedOn.propertyIndex = 1;
          }
          return sel;
        });
        anim.children.push(animProps, selectors);
        anim.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
        return anim;
      });
      textGroup.children.push(srcText, animators);
      textGroup.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
      topGroups.push(textGroup);
    }

    if (opts?.isShape) {
      const rootVectors = makeMockGroup("Contents", "ADBE Root Vectors Group", (mn) => {
        const vGroup = makeMockGroup(mn, mn);
        const contents = makeMockGroup("Contents", "ADBE Vectors Group", (itemMn) => {
          const item = makeMockGroup(itemMn, itemMn);
          const propMap: Record<string, string[]> = {
            "ADBE Vector Shape - Rect": [
              "ADBE Vector Rect Size",
              "ADBE Vector Rect Position",
              "ADBE Vector Rect Roundness",
            ],
            "ADBE Vector Shape - Ellipse": [
              "ADBE Vector Ellipse Size",
              "ADBE Vector Ellipse Position",
            ],
            "ADBE Vector Shape - Star": [
              "ADBE Vector Star Type",
              "ADBE Vector Star Points",
              "ADBE Vector Star Position",
              "ADBE Vector Star Outer Radius",
              "ADBE Vector Star Inner Radius",
            ],
            "ADBE Vector Shape - Group": ["ADBE Vector Shape"],
            "ADBE Vector Graphic - Fill": ["ADBE Vector Fill Color", "ADBE Vector Fill Opacity"],
            "ADBE Vector Graphic - Stroke": [
              "ADBE Vector Stroke Color",
              "ADBE Vector Stroke Width",
              "ADBE Vector Stroke Opacity",
            ],
          };
          for (const pMn of propMap[itemMn] ?? []) {
            item.children.push(makeMockProp(pMn, pMn, 0, PROPERTY_VALUE_TYPE.OneD));
          }
          item.children.forEach((c, idx) => (c.propertyIndex = idx + 1));
          return item;
        });
        vGroup.children.push(contents);
        contents.propertyIndex = 1;
        return vGroup;
      });
      topGroups.push(rootVectors);
    }

    if (ctor === CameraLayer) {
      const camOpts = makeMockGroup("Camera Options", "ADBE Camera Options Group");
      const zoom = makeMockProp("Zoom", "ADBE Camera Zoom", 1777.78, PROPERTY_VALUE_TYPE.OneD);
      camOpts.children.push(zoom);
      topGroups.push(camOpts);
    }

    if (ctor === LightLayer) {
      const lightOpts = makeMockGroup("Light Options", "ADBE Light Options Group");
      const color = makeMockProp("Color", "ADBE Light Color", [1, 1, 1], PROPERTY_VALUE_TYPE.COLOR);
      lightOpts.children.push(color);
      topGroups.push(lightOpts);
    }

    const layer: MockLayerObj = {
      index: 1,
      name,
      enabled: true,
      solo: false,
      shy: false,
      locked: false,
      blendingMode: BLENDING_MODE.NORMAL,
      motionBlur: false,
      threeDLayer: ctor === CameraLayer || ctor === LightLayer,
      collapseTransformation: false,
      inPoint: 0,
      outPoint: opts?.duration ?? comp.duration,
      startTime: 0,
      parent: null as MockLayerObj | null,
      adjustmentLayer: Boolean(opts?.isAdjustment),
      nullLayer: Boolean(opts?.isNull),
      lightType: LIGHT_TYPE.POINT,
      isBoxText: Boolean(opts?.isBoxText),
      boxSize: opts?.boxSize ?? null,
      trackMatteType: TRACK_MATTE_TYPE.NO_TRACK_MATTE,
      trackMatteLayer: null as MockLayerObj | null,
      source: opts?.source ?? (opts?.isSolid ? { mainSource: { color: [0.5, 0.5, 0.5] } } : null),
      get numProperties() {
        return topGroups.length;
      },
      property(id: string | number) {
        if (typeof id === "number") return topGroups[id - 1] ?? null;
        for (const g of topGroups) {
          if (g.matchName === id || g.name === id) return g;
        }
        return null;
      },
      sourceRectAtTime(t: number, extents: boolean) {
        sourceRectAtTimeCalls.push({ layerName: String(this.name), time: t, extents });
        return { left: 10, top: -40, width: 320, height: 64 };
      },
      setTrackMatte(matteLayer: MockLayerObj | null, matteType: number) {
        this.trackMatteLayer = matteLayer;
        this.trackMatteType = matteType;
      },
      removeTrackMatte() {
        this.trackMatteLayer = null;
        this.trackMatteType = TRACK_MATTE_TYPE.NO_TRACK_MATTE;
      },
      applyPreset(fileObj: { fsName: string }) {
        appliedPresets.push(fileObj.fsName);
        effectsParade.addProperty("ADBE Glo2");
      },
      moveToBeginning() {
        const idx = comp._layers.indexOf(layer);
        if (idx >= 0) {
          comp._layers.splice(idx, 1);
          comp._layers.unshift(layer);
          comp._reindex();
        }
      },
      moveToEnd() {
        const idx = comp._layers.indexOf(layer);
        if (idx >= 0) {
          comp._layers.splice(idx, 1);
          comp._layers.push(layer);
          comp._reindex();
        }
      },
      moveBefore(target: MockLayerObj) {
        const idx = comp._layers.indexOf(layer);
        if (idx >= 0) comp._layers.splice(idx, 1);
        const tIdx = comp._layers.indexOf(target);
        comp._layers.splice(Math.max(0, tIdx), 0, layer);
        comp._reindex();
      },
      moveAfter(target: MockLayerObj) {
        const idx = comp._layers.indexOf(layer);
        if (idx >= 0) comp._layers.splice(idx, 1);
        const tIdx = comp._layers.indexOf(target);
        comp._layers.splice(tIdx + 1, 0, layer);
        comp._reindex();
      },
      duplicate() {
        const copy = createLayer(comp, ctor, `${String(layer.name)} 2`, opts);
        comp._layers.unshift(copy);
        comp._reindex();
        return copy;
      },
      remove() {
        const idx = comp._layers.indexOf(layer);
        if (idx >= 0) {
          comp._layers.splice(idx, 1);
          comp._reindex();
        }
      },
    };
    Object.setPrototypeOf(layer, ctor.prototype);
    return layer;
  }

  const projectItems: Array<Record<string, unknown>> = [];

  function createComp(name: string, width = 1920, height = 1080, frameRate = 30, duration = 10) {
    const _layers: MockLayerObj[] = [];
    const _reindex = (): void => {
      for (let i = 0; i < _layers.length; i += 1) {
        _layers[i]!.index = i + 1;
      }
    };
    const comp = {
      id: nextCompId++,
      name,
      width,
      height,
      frameRate,
      duration,
      pixelAspect: 1,
      time: 0,
      motionBlur: false,
      shutterAngle: 180,
      bgColor: [0, 0, 0] as [number, number, number],
      resolutionFactor: [1, 1] as [number, number],
      selectedLayers: [] as Array<Record<string, unknown>>,
      _layers,
      _reindex,
      get numLayers() {
        return _layers.length;
      },
      layer(idx: number) {
        return _layers[idx - 1];
      },
      layers: {
        addSolid(
          color: number[],
          layerName: string,
          _w: number,
          _h: number,
          _pa: number,
          dur: number,
        ) {
          const l = createLayer(comp, AVLayer, layerName, {
            isSolid: true,
            source: { mainSource: { color } },
            duration: dur,
          });
          _layers.unshift(l);
          _reindex();
          return l;
        },
        addText(text: string) {
          const l = createLayer(comp, TextLayer, text, { isText: true, text });
          _layers.unshift(l);
          _reindex();
          return l;
        },
        addBoxText(boxSize: [number, number]) {
          const l = createLayer(comp, TextLayer, "", {
            isText: true,
            text: "",
            isBoxText: true,
            boxSize,
          });
          _layers.unshift(l);
          _reindex();
          return l;
        },
        addShape() {
          const l = createLayer(comp, ShapeLayer, "Shape Layer", { isShape: true });
          _layers.unshift(l);
          _reindex();
          return l;
        },
        addNull(dur: number) {
          const l = createLayer(comp, AVLayer, "Null", { isNull: true, duration: dur });
          _layers.unshift(l);
          _reindex();
          return l;
        },
        addCamera(camName: string) {
          const l = createLayer(comp, CameraLayer, camName);
          _layers.unshift(l);
          _reindex();
          return l;
        },
        addLight(lightName: string) {
          const l = createLayer(comp, LightLayer, lightName);
          _layers.unshift(l);
          _reindex();
          return l;
        },
        add(item: Record<string, unknown>, dur?: number) {
          const l = createLayer(comp, AVLayer, String(item.name || "Layer"), {
            source: item,
            duration: dur ?? comp.duration,
          });
          _layers.unshift(l);
          _reindex();
          return l;
        },
        precompose(indices: number[], preName: string, _moveAll: boolean) {
          const sub = createComp(preName, comp.width, comp.height, comp.frameRate, comp.duration);
          projectItems.push(sub);
          const sortedDesc = [...indices].sort((a, b) => b - a);
          for (const idx of sortedDesc) {
            const removed = _layers.splice(idx - 1, 1)[0];
            if (removed) sub._layers.unshift(removed);
          }
          sub._reindex();
          const pcLayer = createLayer(comp, AVLayer, preName, { source: sub });
          _layers.unshift(pcLayer);
          _reindex();
          return sub;
        },
      },
      saveFrameToPng: () => undefined,
      openInViewer: () => undefined,
    };
    Object.setPrototypeOf(comp, CompItem.prototype);
    return comp;
  }

  const mainComp = createComp("Main", 1920, 1080, 30, 10);
  const subComp = createComp("LogoPrecomp", 800, 800, 30, 5);
  projectItems.push(mainComp, subComp);

  const project = {
    file: { name: "ProMotion.aep", fsName: "C:\\Projects\\ProMotion.aep", exists: true },
    get numItems() {
      return projectItems.length;
    },
    activeItem: mainComp,
    item(i: number) {
      return projectItems[i - 1] ?? null;
    },
    items: {
      addComp(n: string, w: number, h: number, _pa: number, d: number, fps: number) {
        const c = createComp(n, w, h, fps, d);
        projectItems.push(c);
        return c;
      },
    },
    importFile(opts: { file: { fsName: string; name: string } }) {
      const item: Record<string, unknown> = {
        id: nextCompId++,
        name: path.basename(opts.file.fsName),
        file: opts.file,
      };
      Object.setPrototypeOf(item, FootageItem.prototype);
      projectItems.push(item);
      return item;
    },
  };

  const vmCtx = vm.createContext({
    $: { global: {} },
    app: {
      version: "25.1.0",
      effects: [
        {
          displayName: "Gaussian Blur",
          matchName: "ADBE Gaussian Blur 2",
          category: "Blur & Sharpen",
          version: "2.0",
        },
        {
          displayName: "Glow",
          matchName: "ADBE Glo2",
          category: "Stylize",
          version: "2.0",
        },
      ],
      preferences: { getPrefAsLong: () => 1 },
      project,
      beginUndoGroup: (label: string) => undoEvents.push(`begin:${label}`),
      endUndoGroup: () => undoEvents.push("end"),
      executeCommand: (cmd: number) => undoEvents.push(`cmd:${cmd}`),
    },
    CompItem,
    TextLayer,
    ShapeLayer,
    AVLayer,
    CameraLayer,
    LightLayer,
    FootageItem,
    Shape,
    ImportOptions,
    PropertyType: PROPERTY_TYPE,
    PropertyValueType: PROPERTY_VALUE_TYPE,
    KeyframeInterpolationType: KEYFRAME_INTERP,
    BlendingMode: BLENDING_MODE,
    TrackMatteType: TRACK_MATTE_TYPE,
    MaskMode: MASK_MODE,
    ParagraphJustification: PARAGRAPH_JUSTIFICATION,
    LightType: LIGHT_TYPE,
    FontCapsOption: FONT_CAPS_OPTION,
    File: function File(this: { fsName: string; name: string; exists: boolean }, p: string) {
      this.fsName = p;
      this.name = path.basename(p);
      this.exists = existingFiles.has(p);
    },
    KeyframeEase: function KeyframeEase(
      this: { speed: number; influence: number },
      speed: number,
      influence: number,
    ) {
      this.speed = speed;
      this.influence = influence;
    },
  });

  vm.runInContext(bundle, vmCtx);
  const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;
  const call = <T = Record<string, unknown>>(method: string, params: Record<string, unknown>) =>
    JSON.parse(dispatch(JSON.stringify({ method, params }))) as
      { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

  return {
    dispatch,
    call,
    vmCtx,
    project,
    mainComp,
    subComp,
    undoEvents,
    textDocSetterLog,
    appliedPresets,
    sourceRectAtTimeCalls,
  };
}

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-ae-pro-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("AE 2025 Pro Motion ES3 host handlers", () => {
  let bundle = "";

  beforeAll(async () => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
    bundle = await fs.readFile(hostBundlePath, "utf8");
  });

  it("Review Focus #5a: ae_apply_effect rolls back newly added effect when inline param fails, leaving 0 orphaned effects", () => {
    const env = createRichAeVm(bundle);
    env.call(AE_METHODS.ADD_LAYER, { kind: "solid", name: "BG" });

    // Invalid parameter name should remove the newly added effect and return error
    const badNameRes = env.call(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "add",
      matchName: "ADBE Gaussian Blur 2",
      params: { NonExistentParam: 10 },
    });
    expect(badNameRes.ok).toBe(false);
    const effectsParade = env.mainComp.layer(1)!.property("ADBE Effect Parade") as MockGroup;
    expect(effectsParade.numProperties).toBe(0);

    // Invalid parameter value after a valid param (partial params) should roll back cleanly
    const partialFailRes = env.call(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "add",
      matchName: "ADBE Glo2",
      params: { "Glow Threshold": 50, NonExistentSecond: 99 },
    });
    expect(partialFailRes.ok).toBe(false);
    expect(effectsParade.numProperties).toBe(0);

    // Invalid parameter value (throws inside setValue) should also roll back cleanly
    const badValRes = env.call(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "add",
      matchName: "ADBE Gaussian Blur 2",
      params: { Blurriness: "not-a-number" },
    });
    expect(badValRes.ok).toBe(false);
    expect(effectsParade.numProperties).toBe(0);

    // Valid add with inline params succeeds, then set / disable / enable / remove work
    const okAdd = env.call<{ effectIndex: number; paramsApplied: string[] }>(
      AE_METHODS.APPLY_EFFECT,
      {
        layerIndex: 1,
        action: "add",
        matchName: "ADBE Gaussian Blur 2",
        params: { Blurriness: 24 },
      },
    );
    expect(okAdd.ok).toBe(true);
    if (okAdd.ok) {
      expect(okAdd.data.effectIndex).toBe(1);
      expect(okAdd.data.paramsApplied).toEqual(["Blurriness"]);
    }
    expect(effectsParade.numProperties).toBe(1);

    const disableRes = env.call(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "disable",
      effectIndex: 1,
    });
    expect(disableRes.ok).toBe(true);
    expect((effectsParade.property(1) as MockGroup).enabled).toBe(false);

    const enableRes = env.call(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "enable",
      effectIndex: 1,
    });
    expect(enableRes.ok).toBe(true);
    expect((effectsParade.property(1) as MockGroup).enabled).toBe(true);

    const removeRes = env.call<{ removed: boolean }>(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "remove",
      effectIndex: 1,
    });
    expect(removeRes.ok).toBe(true);
    if (removeRes.ok) expect(removeRes.data.removed).toBe(true);
    expect(effectsParade.numProperties).toBe(0);

    // .ffx preset application
    const presetRes = env.call(AE_METHODS.APPLY_EFFECT, {
      layerIndex: 1,
      action: "add",
      presetPath: "C:\\Presets\\glow.ffx",
    });
    expect(presetRes.ok).toBe(true);
    expect(env.appliedPresets).toEqual(["C:\\Presets\\glow.ffx"]);
  });

  it("Review Focus #5b: ae_batch validates $stepId refs upfront without mutating comp, rejects nested batch, and closes undo group on mid-batch error", () => {
    const env = createRichAeVm(bundle);

    // Unknown $missing.layerIndex fails upfront BEFORE mutating comp or opening undo group
    const unknownRefRes = env.call(AE_METHODS.BATCH_EXECUTE, {
      steps: [
        {
          id: "bg",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "solid", name: "ShouldNotExist" },
        },
        {
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: "$missing.layerIndex",
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            value: 50,
          },
        },
      ],
    });
    expect(unknownRefRes.ok).toBe(false);
    if (!unknownRefRes.ok) {
      expect(unknownRefRes.error.code).toBe("ERR_INVALID_PARAMS");
    }
    expect(env.mainComp.numLayers).toBe(0);
    expect(env.undoEvents).toEqual([]);

    // Forward reference ($later.layerIndex) fails upfront without mutating comp
    const forwardRefRes = env.call(AE_METHODS.BATCH_EXECUTE, {
      steps: [
        {
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: "$later.layerIndex",
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            value: 50,
          },
        },
        { id: "later", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "Later" } },
      ],
    });
    expect(forwardRefRes.ok).toBe(false);
    if (!forwardRefRes.ok) {
      expect(forwardRefRes.error.code).toBe("ERR_INVALID_PARAMS");
    }
    expect(env.mainComp.numLayers).toBe(0);
    expect(env.undoEvents).toEqual([]);

    // Nested ae.batch_execute rejected upfront
    const nestedRes = env.call(AE_METHODS.BATCH_EXECUTE, {
      steps: [{ method: AE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
    });
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.error.code).toBe("ERR_INVALID_PARAMS");
    }
    expect(env.undoEvents).toEqual([]);

    // Mid-batch error closes undo group in finally and reports failedStepIndex cleanly
    const midErrRes = env.call<{
      ok: boolean;
      completedSteps: number;
      failedStepIndex: number;
      receipts: Array<{ index: number; ok: boolean }>;
    }>(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: failing batch",
      steps: [
        { id: "bg", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "BG" } },
        {
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: 99,
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            value: 50,
          },
        },
        { method: AE_METHODS.ADD_LAYER, params: { kind: "null", name: "Skipped" } },
      ],
    });
    expect(midErrRes.ok).toBe(true);
    if (midErrRes.ok) {
      expect(midErrRes.data.ok).toBe(false);
      expect(midErrRes.data.completedSteps).toBe(1);
      expect(midErrRes.data.failedStepIndex).toBe(1);
      expect(midErrRes.data.receipts).toHaveLength(2);
    }
    expect(env.undoEvents).toEqual(["begin:Pulse: failing batch", "end"]);
  });

  it("ae_add_layer resets NEUTRAL_TEXT before textStyle, uses addBoxText for boxSize, and creates camera/light/precomp/footage/shape", () => {
    const env = createRichAeVm(bundle);

    // Box text with neutral text reset + textStyle override
    const textRes = env.call(AE_METHODS.ADD_LAYER, {
      kind: "text",
      name: "Headline",
      text: "Hello Pulse",
      boxSize: [800, 200],
      textStyle: { fontSize: 64, fillColor: [0.9, 0.9, 1], tracking: 20 },
      position: [960, 540],
      inPoint: 0.5,
      outPoint: 4.5,
      threeD: true,
    });
    expect(textRes.ok).toBe(true);
    const textLayer = env.mainComp.layer(1)!;
    expect(textLayer.isBoxText).toBe(true);
    expect(textLayer.boxSize).toEqual([800, 200]);
    expect(textLayer.threeDLayer).toBe(true);
    expect(textLayer.inPoint).toBe(0.5);
    expect(textLayer.outPoint).toBe(4.5);

    const textDoc = (
      (textLayer.property("ADBE Text Properties") as MockGroup).property(
        "ADBE Text Document",
      ) as MockProp
    ).value as Record<string, unknown>;
    expect(textDoc.text).toBe("Hello Pulse");
    expect(textDoc.applyStroke).toBe(false);
    expect(textDoc.baselineShift).toBe(0);
    expect(textDoc.fontSize).toBe(64);
    expect(textDoc.tracking).toBe(20);
    expect(textDoc.allCaps).toBe(false);
    expect(textDoc.smallCaps).toBe(false);

    // Camera, light, precomp, footage, and vector shape
    expect(
      env.call(AE_METHODS.ADD_LAYER, { kind: "camera", name: "MainCam", focalLength: 50 }).ok,
    ).toBe(true);
    expect(
      env.call(AE_METHODS.ADD_LAYER, {
        kind: "light",
        name: "KeyLight",
        lightType: "spot",
        color: [1, 0.95, 0.9],
      }).ok,
    ).toBe(true);
    expect(
      env.call(AE_METHODS.ADD_LAYER, {
        kind: "precomp",
        name: "NestedLogo",
        sourceCompId: env.subComp.id,
      }).ok,
    ).toBe(true);
    expect(
      env.call(AE_METHODS.ADD_LAYER, {
        kind: "footage",
        name: "Clip",
        footagePath: "C:\\Assets\\clip.mp4",
      }).ok,
    ).toBe(true);
    expect(
      env.call(AE_METHODS.ADD_LAYER, {
        kind: "shape",
        name: "Card",
        shapeSpec: {
          type: "rect",
          size: [400, 220],
          roundness: 24,
          fillColor: [0.1, 0.2, 0.9],
          strokeColor: [1, 1, 1],
          strokeWidth: 4,
        },
      }).ok,
    ).toBe(true);
    const shapeLayer = env.mainComp.layer(1)!;
    const rootVec = shapeLayer.property("ADBE Root Vectors Group") as MockGroup;
    expect(rootVec.numProperties).toBe(1);
  });

  it("ae_set_property resolves 1-based numeric propertyPath indices, injects spring expression, and returns expressionError", () => {
    const env = createRichAeVm(bundle);
    env.call(AE_METHODS.ADD_LAYER, { kind: "solid", name: "Card" });

    // Numeric index 1 => ADBE Transform Group, index 5 => ADBE Opacity
    const springRes = env.call<{
      propertyPath: Array<string | number>;
      applied: { keyframesSet: number; expressionSet: boolean };
      expressionError: string | null;
    }>(AE_METHODS.SET_PROPERTY, {
      layerIndex: 1,
      propertyPath: [1, 5],
      keyframes: [
        { time: 0, value: 0 },
        { time: 0.4, value: 100 },
      ],
      interp: "spring",
      springConfig: { stiffness: 220, damping: 16, mass: 1 },
    });
    expect(springRes.ok).toBe(true);
    const opacityProp = (env.mainComp.layer(1)!.property(1) as MockGroup).property(5) as MockProp;
    expect(opacityProp.expressionEnabled).toBe(true);
    expect(opacityProp.expression).toContain("220");
    expect(opacityProp.expression).toContain("16");
    if (springRes.ok) {
      expect(springRes.data.propertyPath).toEqual([1, 5]);
      expect(springRes.data.applied.keyframesSet).toBe(2);
      expect(springRes.data.applied.expressionSet).toBe(true);
      expect(springRes.data.expressionError).toBeNull();
    }

    // Expression error readback
    opacityProp.expressionError = "SyntaxError: unexpected token";
    const exprErrRes = env.call<{ expressionError: string | null }>(AE_METHODS.SET_PROPERTY, {
      layerIndex: 1,
      propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
      expression: "bad(((",
    });
    expect(exprErrRes.ok).toBe(true);
    if (exprErrRes.ok) {
      expect(exprErrRes.data.expressionError).toBe("SyntaxError: unexpected token");
    }
  });

  it("ae_style_text sets autoLeading = false BEFORE leading and applyStroke = true when stroke given", () => {
    const env = createRichAeVm(bundle);
    env.call(AE_METHODS.ADD_LAYER, { kind: "text", name: "Title", text: "Pulse" });
    env.textDocSetterLog.length = 0;

    const styleRes = env.call<{ appliedProperties: string[] }>(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      font: "Inter-Bold",
      fontSize: 96,
      leading: 108,
      strokeColor: [0, 0.8, 1],
      strokeWidth: 3,
      justification: "center",
    });
    expect(styleRes.ok).toBe(true);

    const autoLeadingIdx = env.textDocSetterLog.findIndex(
      (entry) => entry.prop === "autoLeading" && entry.value === false,
    );
    const leadingIdx = env.textDocSetterLog.findIndex(
      (entry) => entry.prop === "leading" && entry.value === 108,
    );
    expect(autoLeadingIdx).toBeGreaterThanOrEqual(0);
    expect(leadingIdx).toBeGreaterThan(autoLeadingIdx);

    const applyStrokeIdx = env.textDocSetterLog.findIndex(
      (entry) => entry.prop === "applyStroke" && entry.value === true,
    );
    const strokeColorIdx = env.textDocSetterLog.findIndex((entry) => entry.prop === "strokeColor");
    expect(applyStrokeIdx).toBeGreaterThanOrEqual(0);
    expect(strokeColorIdx).toBeGreaterThan(applyStrokeIdx);
  });

  it("ae_modify_layer, ae_precompose, ae_text_animate, ae_mask_and_matte, and ae_batch with $stepId + reviewMotion succeed", async () => {
    const env = createRichAeVm(bundle);
    env.call(AE_METHODS.ADD_LAYER, { kind: "solid", name: "Matte" });
    env.call(AE_METHODS.ADD_LAYER, { kind: "text", name: "Hero", text: "Motion" });

    // Modify layer (update + comp settings)
    const modRes = env.call<{ updatedFields: string[] }>(AE_METHODS.MODIFY_LAYER, {
      layerIndex: 1,
      blendMode: "screen",
      motionBlur: true,
      threeD: true,
      parentIndex: 2,
      separateDimensions: true,
      inPoint: 0.2,
      outPoint: 6.0,
      compMotionBlur: true,
      compShutterAngle: 210,
      compBgColor: [0.05, 0.05, 0.08],
    });
    expect(modRes.ok).toBe(true);
    expect(env.mainComp.motionBlur).toBe(true);
    expect(env.mainComp.shutterAngle).toBe(210);
    expect(env.mainComp.bgColor).toEqual([0.05, 0.05, 0.08]);

    // Text animate with clipToBoundsMask
    const animRes = env.call<{ animatorName: string; clipMaskAdded: boolean }>(
      AE_METHODS.TEXT_ANIMATE,
      {
        layerIndex: 1,
        preset: "fade_up",
        basedOn: "words",
        startTime: 0.2,
        duration: 0.5,
        clipToBoundsMask: true,
      },
    );
    expect(animRes.ok).toBe(true);
    if (animRes.ok) {
      expect(animRes.data.clipMaskAdded).toBe(true);
    }

    // Mask and track matte (AE 23+ setTrackMatte)
    const maskRes = env.call<{ maskIndex: number; matteLayerIndex: number }>(
      AE_METHODS.MASK_AND_MATTE,
      {
        layerIndex: 1,
        mask: {
          name: "RevealMask",
          shape: { type: "ellipse", left: 100, top: 100, width: 400, height: 300 },
          mode: "add",
          feather: [12, 12],
          opacity: 100,
        },
        trackMatte: { type: "alpha", matteLayerIndex: 2 },
      },
    );
    expect(maskRes.ok).toBe(true);
    if (maskRes.ok) {
      expect(maskRes.data.matteLayerIndex).toBe(2);
    }
    expect(env.mainComp.layer(1)!.trackMatteType).toBe(TRACK_MATTE_TYPE.ALPHA);

    // Precompose
    const preRes = env.call<{ movedLayerCount: number; precomp: { name: string } }>(
      AE_METHODS.PRECOMPOSE,
      {
        layerIndices: [1, 2],
        name: "HeroComp",
        moveAllAttributes: true,
      },
    );
    expect(preRes.ok).toBe(true);
    if (preRes.ok) {
      expect(preRes.data.movedLayerCount).toBe(2);
      expect(preRes.data.precomp.name).toBe("HeroComp");
    }

    // Batch execute with $stepId refs and reviewMotion: true
    env.undoEvents.length = 0;
    const batchRes = env.call<{
      ok: boolean;
      completedSteps: number;
      reviewFindings: Array<{ code: string; severity: string }>;
    }>(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: hero scene",
      reviewMotion: true,
      steps: [
        {
          id: "offscreen",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "solid", name: "Offscreen", position: [-500, 540] },
        },
        {
          id: "linear",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "solid", name: "LinearBox" },
        },
        {
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: "$linear.layerIndex",
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            keyframes: [
              { time: 0, value: 0 },
              { time: 1, value: 100 },
            ],
            interp: "linear",
          },
        },
        { id: "third", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "Third" } },
      ],
    });
    expect(batchRes.ok).toBe(true);
    if (batchRes.ok) {
      expect(batchRes.data.ok).toBe(true);
      expect(batchRes.data.completedSteps).toBe(4);
      const codes = batchRes.data.reviewFindings.map((f) => f.code);
      expect(codes).toContain("off_screen_bounds");
      expect(codes).toContain("linear_only_keyframes");
      expect(codes).toContain("unison_start_times");
    }
    expect(env.undoEvents).toEqual(["begin:Pulse: hero scene", "end"]);
    // Literal currency strings like "$99.99" are NOT treated as $stepId references
    const priceBatch = env.call<{ ok: boolean; completedSteps: number }>(AE_METHODS.BATCH_EXECUTE, {
      steps: [
        {
          id: "price",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "text", name: "PriceTag", text: "$99.99" },
        },
      ],
    });
    expect(priceBatch.ok).toBe(true);
    if (priceBatch.ok) {
      expect(priceBatch.data.ok).toBe(true);
      expect(priceBatch.data.completedSteps).toBe(1);
    }

    // End-to-end schema validation through AeCepHostAdapter -> real ES3 VM bundle
    const e2eEnv = createRichAeVm(bundle);
    const e2eAdapter = new AeCepHostAdapter({
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = vm.runInNewContext(argLiteral) as string;
        return e2eEnv.dispatch(payload);
      },
    });
    const destructiveCtx: ExecutionContext = {
      requestId: "e2e-1",
      clientId: "test",
      tier: "destructive",
    };

    const addedText = await e2eAdapter.execute(
      AE_METHODS.ADD_LAYER,
      { kind: "text", name: "E2ETitle", text: "Pulse", boxSize: [600, 120] },
      destructiveCtx,
    );
    expect(addedText).toMatchObject({ compName: "Main", layer: { name: "E2ETitle" } });

    const styled = await e2eAdapter.execute(
      AE_METHODS.STYLE_TEXT,
      { layerIndex: 1, fontSize: 80, leading: 96, strokeColor: [1, 1, 1], strokeWidth: 2 },
      destructiveCtx,
    );
    expect(styled).toMatchObject({ layerName: "E2ETitle" });

    const animated = await e2eAdapter.execute(
      AE_METHODS.TEXT_ANIMATE,
      { layerIndex: 1, preset: "scale_pop", basedOn: "characters", clipToBoundsMask: true },
      destructiveCtx,
    );
    expect(animated).toMatchObject({ preset: "scale_pop", clipMaskAdded: true });

    const masked = await e2eAdapter.execute(
      AE_METHODS.MASK_AND_MATTE,
      {
        layerIndex: 1,
        mask: {
          shape: {
            type: "polygon",
            vertices: [
              [0, 0],
              [100, 0],
              [50, 100],
            ],
          },
        },
      },
      destructiveCtx,
    );
    expect(masked).toMatchObject({ layerName: "E2ETitle" });

    const duplicated = await e2eAdapter.execute(
      AE_METHODS.MODIFY_LAYER,
      { layerIndex: 1, action: "duplicate", name: "E2ETitle Copy" },
      destructiveCtx,
    );
    expect(duplicated).toMatchObject({ action: "duplicate", layer: { name: "E2ETitle Copy" } });

    const reordered = await e2eAdapter.execute(
      AE_METHODS.MODIFY_LAYER,
      { layerIndex: 1, action: "reorder", moveToEnd: true },
      destructiveCtx,
    );
    expect(reordered).toMatchObject({ action: "reorder" });

    const precomposed = await e2eAdapter.execute(
      AE_METHODS.PRECOMPOSE,
      { layerIndices: [1, 2], name: "E2EPrecomp" },
      destructiveCtx,
    );
    expect(precomposed).toMatchObject({ movedLayerCount: 2, precomp: { name: "E2EPrecomp" } });

    const batched = await e2eAdapter.execute(
      AE_METHODS.BATCH_EXECUTE,
      {
        reviewMotion: true,
        steps: [
          { id: "s1", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "TmpSolid" } },
          {
            method: AE_METHODS.SET_PROPERTY,
            params: {
              layerIndex: "$s1.layer.index",
              propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
              keyframes: [
                { time: 0, value: 0 },
                { time: 0.5, value: 100 },
              ],
              interp: "bounce",
            },
          },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$s1.layer.index", action: "delete" },
          },
        ],
      },
      destructiveCtx,
    );
    expect(batched).toMatchObject({ ok: true, completedSteps: 3 });
  });

  it("Round 1 Review Regressions: read-only allCaps/smallCaps, stroke disable order, separated Position/parented/camera reviewMotion, and clipToBoundsMask sample time", () => {
    const env = createRichAeVm(bundle);

    // Regression #1: applyTextStyleToDocument with applyStroke: false + strokeWidth does NOT re-enable stroke,
    // and allCaps/smallCaps use fontCapsOption without throwing on read-only getters
    env.call(AE_METHODS.ADD_LAYER, { kind: "text", name: "CapsText", text: "CAPS" });
    const styleRes = env.call<{ appliedProperties: string[] }>(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      applyStroke: false,
      strokeWidth: 4,
      strokeColor: [1, 0, 0],
      allCaps: true,
    });
    expect(styleRes.ok).toBe(true);
    const capsDoc = (
      (env.mainComp.layer(1)!.property("ADBE Text Properties") as MockGroup).property(
        "ADBE Text Document",
      ) as MockProp
    ).value as Record<string, unknown>;
    expect(capsDoc.applyStroke).toBe(false);
    expect(capsDoc.allCaps).toBe(true);

    // Regression #4: clipToBoundsMask samples sourceRectAtTime at startTime + duration (settled reveal time)
    env.mainComp.time = 0;
    env.sourceRectAtTimeCalls.length = 0;
    const animRes = env.call<{ clipMaskAdded: boolean }>(AE_METHODS.TEXT_ANIMATE, {
      layerIndex: 1,
      preset: "scale_pop",
      startTime: 0.2,
      duration: 0.5,
      clipToBoundsMask: true,
    });
    expect(animRes.ok).toBe(true);
    expect(env.sourceRectAtTimeCalls).toHaveLength(1);
    expect(env.sourceRectAtTimeCalls[0]!.time).toBeCloseTo(0.7, 6);

    // Regression #3: reviewMotion handles separated Position dimensions (throwing posProp.value)
    // and skips off_screen_bounds on parented layers, cameras, and lights
    const batchEnv = createRichAeVm(bundle);
    const reviewBatch = batchEnv.call<{
      ok: boolean;
      reviewFindings: Array<{ code: string; layerName?: string }>;
    }>(AE_METHODS.BATCH_EXECUTE, {
      reviewMotion: true,
      steps: [
        {
          id: "anchor",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "null", name: "AnchorNull" },
        },
        {
          id: "child",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "solid", name: "ParentedChild", position: [-200, -200] },
        },
        {
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerName: "ParentedChild", parentIndex: 2 },
        },
        {
          id: "cam",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "camera", name: "OffscreenCam", position: [-900, -900] },
        },
        {
          id: "light",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "light", name: "OffscreenLight", position: [-800, -800] },
        },
        {
          id: "sep",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "solid", name: "SeparatedLayer", position: [-400, 300] },
        },
        {
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerName: "SeparatedLayer", separateDimensions: true },
        },
      ],
    });
    expect(reviewBatch.ok).toBe(true);
    if (reviewBatch.ok) {
      expect(reviewBatch.data.ok).toBe(true);
      const offscreenNames = reviewBatch.data.reviewFindings
        .filter((f) => f.code === "off_screen_bounds")
        .map((f) => f.layerName);
      expect(offscreenNames).toEqual(["SeparatedLayer"]);
    }
  });

  it("supports ES3 batch step-output chaining ($steps[i], $steps.<id>, $<id>, nested arrays) and blocks unsafe/forward refs upfront", () => {
    const env = createRichAeVm(bundle);
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.isArray;",
        "delete Object.keys;",
      ].join("\n"),
      env.vmCtx,
    );

    // 1. Chain across $steps[0].layerIndex, $steps.<id>.<field>, $<id>.<field>, array brackets [0], dot-index .0., and read-only get_live_context / get_edit_context
    const chainRes = env.call<{
      ok: boolean;
      completedSteps: number;
      receipts: Array<{
        index: number;
        id?: string;
        method: string;
        ok: boolean;
        result?: Record<string, unknown>;
      }>;
    }>(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: chain test",
      steps: [
        {
          id: "hero",
          method: AE_METHODS.ADD_LAYER,
          params: { kind: "solid", name: "HeroCard" },
        },
        {
          id: "blur",
          method: AE_METHODS.APPLY_EFFECT,
          params: {
            layerIndex: "$steps[0].layerIndex",
            matchName: "ADBE Gaussian Blur 2",
          },
        },
        {
          id: "detail",
          method: AE_METHODS.GET_COMP_DETAIL,
          params: { compName: "$steps[0].compName" },
        },
        {
          id: "mod_bracket",
          method: AE_METHODS.MODIFY_LAYER,
          params: {
            layerIndex: "$steps[2].layers[0].index",
            action: "update",
            motionBlur: true,
          },
        },
        {
          id: "mod_named",
          method: AE_METHODS.MODIFY_LAYER,
          params: {
            layerIndex: "$steps.hero.layerIndex",
            action: "update",
            solo: true,
          },
        },
        {
          id: "mod_dot_idx",
          method: AE_METHODS.MODIFY_LAYER,
          params: {
            layerIndex: "$steps.detail.layers.0.index",
            action: "update",
            shy: true,
          },
        },
        {
          id: "mod_short",
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: "$hero.layer.index",
            propertyPath: ["ADBE Effect Parade", "$steps.blur.effectMatchName", "Blurriness"],
            value: 15,
          },
        },
        {
          id: "live",
          method: AE_METHODS.GET_LIVE_CONTEXT,
          params: {},
        },
        {
          id: "edit",
          method: AE_METHODS.GET_EDIT_CONTEXT,
          params: { maxLayers: 10 },
        },
      ],
    });
    expect(chainRes.ok).toBe(true);
    if (chainRes.ok) {
      expect(chainRes.data.ok).toBe(true);
      expect(chainRes.data.completedSteps).toBe(9);
      expect(chainRes.data.receipts.every((r) => r.ok)).toBe(true);
      expect(chainRes.data.receipts[7]?.result).toMatchObject({ hasActiveComp: true });
      expect(chainRes.data.receipts[8]?.result).toMatchObject({
        liveContext: { hasActiveComp: true },
        truncatedLayers: false,
      });
    }

    // 2. Upfront rejection BEFORE opening any undo group (forward, self, unknown, negative, non-int, malformed, prototype keys)
    const invalidCases: Array<{
      label: string;
      steps: Array<{ id?: string; method: string; params: Record<string, unknown> }>;
    }> = [
      {
        label: "forward indexed ref",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[1].layerIndex", action: "update", solo: true },
          },
          { method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "Later" } },
        ],
      },
      {
        label: "self indexed ref",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[0].layerIndex", action: "update", solo: true },
          },
        ],
      },
      {
        label: "self named ref",
        steps: [
          {
            id: "self",
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$self.layerIndex", action: "update", solo: true },
          },
        ],
      },
      {
        label: "unknown named ref via $steps",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps.missing.layerIndex", action: "update", solo: true },
          },
        ],
      },
      {
        label: "negative step index",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[-1].layerIndex", action: "update", solo: true },
          },
        ],
      },
      {
        label: "non-integer step index",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[1.5].layerIndex", action: "update", solo: true },
          },
        ],
      },
      {
        label: "malformed $steps bare",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps", action: "update", solo: true },
          },
        ],
      },
      {
        label: "malformed $steps[0] without field",
        steps: [
          { method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "S" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[0]", action: "update", solo: true },
          },
        ],
      },
      {
        label: "malformed array index",
        steps: [
          { id: "s0", method: AE_METHODS.GET_COMP_DETAIL, params: {} },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[0].layers[-1].index", action: "update", solo: true },
          },
        ],
      },
      {
        label: "forbidden __proto__ key",
        steps: [
          { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "S" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$steps[0].__proto__.polluted", action: "update", solo: true },
          },
        ],
      },
      {
        label: "forbidden constructor key",
        steps: [
          { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "S" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: {
              layerIndex: "$steps.s0.layer.constructor.name",
              action: "update",
              solo: true,
            },
          },
        ],
      },
      {
        label: "forbidden prototype key",
        steps: [
          { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "S" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$s0.prototype.foo", action: "update", solo: true },
          },
        ],
      },
      {
        label: "reserved step id 'steps'",
        steps: [
          { id: "steps", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "S" } },
        ],
      },
      {
        label: "step reference in action parameter (shorthand)",
        steps: [
          { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "delete" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: 1, action: "$s0.layer.name" },
          },
        ],
      },
      {
        label: "step reference in action parameter ($steps[0])",
        steps: [
          { id: "s0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "delete" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: 1, action: "$steps[0].layer.name" },
          },
        ],
      },
    ];

    for (const tc of invalidCases) {
      env.undoEvents.length = 0;
      const res = env.call(AE_METHODS.BATCH_EXECUTE, { steps: tc.steps });
      expect(res.ok, tc.label).toBe(false);
      if (!res.ok) {
        expect(res.error.code, tc.label).toBe("ERR_INVALID_PARAMS");
      }
      expect(env.undoEvents, `${tc.label} must not open undo group`).toEqual([]);
    }

    // 3. Runtime resolution errors under stopOnError: false fail cleanly in step receipts
    const runtimeFailRes = env.call<{
      ok: boolean;
      completedSteps: number;
      failedStepIndex: number | null;
      receipts: Array<{ index: number; ok: boolean; errorCode?: string }>;
    }>(AE_METHODS.BATCH_EXECUTE, {
      stopOnError: false,
      steps: [
        {
          id: "bad",
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 999, action: "update", solo: true },
        },
        {
          id: "uses_failed",
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: "$steps[0].layerIndex", action: "update", solo: true },
        },
        {
          id: "ok_detail",
          method: AE_METHODS.GET_COMP_DETAIL,
          params: {},
        },
        {
          id: "oob_index",
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: "$steps.ok_detail.layers[99].index", action: "update", solo: true },
        },
        {
          id: "missing_field",
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: "$steps.ok_detail.doesNotExist", action: "update", solo: true },
        },
      ],
    });
    expect(runtimeFailRes.ok).toBe(true);
    if (runtimeFailRes.ok) {
      expect(runtimeFailRes.data.ok).toBe(false);
      expect(runtimeFailRes.data.completedSteps).toBe(1);
      expect(runtimeFailRes.data.failedStepIndex).toBe(0);
      expect(runtimeFailRes.data.receipts[0]).toMatchObject({ ok: false });
      expect(runtimeFailRes.data.receipts[1]).toMatchObject({
        ok: false,
        errorCode: "ERR_HOST_EXECUTION",
      });
      expect(runtimeFailRes.data.receipts[2]).toMatchObject({ ok: true });
      expect(runtimeFailRes.data.receipts[3]).toMatchObject({
        ok: false,
        errorCode: "ERR_INVALID_PARAMS",
      });
      expect(runtimeFailRes.data.receipts[4]).toMatchObject({
        ok: false,
        errorCode: "ERR_INVALID_PARAMS",
      });
    }
  });

  it("handles ae.get_edit_context across idle state, maxLayers truncation, maxSelectedInspect truncation, includeLayerProperties: false, and AeCepHostAdapter", async () => {
    const env = createRichAeVm(bundle);

    // 1. Idle state (no active comp)
    env.project.activeItem = null as unknown as typeof env.mainComp;
    const idleRes = env.call(AE_METHODS.GET_EDIT_CONTEXT, {});
    expect(idleRes.ok).toBe(true);
    if (idleRes.ok) {
      const parsed = AeGetEditContextResultSchema.parse(idleRes.data);
      expect(parsed).toMatchObject({
        liveContext: { hasActiveComp: false, comp: null, selectedLayers: [] },
        layers: [],
        selectedLayerDetails: [],
        truncatedLayers: false,
        truncatedSelectedDetails: false,
      });
    }

    // 2. Active comp with 5 layers and 3 selected layers
    env.project.activeItem = env.mainComp;
    for (let i = 1; i <= 5; i += 1) {
      env.call(AE_METHODS.ADD_LAYER, { kind: "solid", name: `Layer ${i}` });
    }
    env.mainComp.selectedLayers = [
      env.mainComp.layer(1)!,
      env.mainComp.layer(2)!,
      env.mainComp.layer(3)!,
    ];

    const fullRes = env.call(AE_METHODS.GET_EDIT_CONTEXT, {});
    expect(fullRes.ok).toBe(true);
    if (fullRes.ok) {
      const parsed = AeGetEditContextResultSchema.parse(fullRes.data);
      expect(parsed.liveContext.hasActiveComp).toBe(true);
      expect(parsed.liveContext.selectedLayers).toHaveLength(3);
      expect(parsed.layers).toHaveLength(5);
      expect(parsed.selectedLayerDetails).toHaveLength(3);
      expect(parsed.truncatedLayers).toBe(false);
      expect(parsed.truncatedSelectedDetails).toBe(false);
    }

    // 3. maxLayers truncation
    const truncLayersRes = env.call(AE_METHODS.GET_EDIT_CONTEXT, { maxLayers: 2 });
    expect(truncLayersRes.ok).toBe(true);
    if (truncLayersRes.ok) {
      const parsed = AeGetEditContextResultSchema.parse(truncLayersRes.data);
      expect(parsed.layers).toHaveLength(2);
      expect(parsed.truncatedLayers).toBe(true);
      expect(parsed.selectedLayerDetails).toHaveLength(3);
      expect(parsed.truncatedSelectedDetails).toBe(false);
    }

    // 4. maxSelectedInspect truncation
    const truncSelectedRes = env.call(AE_METHODS.GET_EDIT_CONTEXT, { maxSelectedInspect: 2 });
    expect(truncSelectedRes.ok).toBe(true);
    if (truncSelectedRes.ok) {
      const parsed = AeGetEditContextResultSchema.parse(truncSelectedRes.data);
      expect(parsed.layers).toHaveLength(5);
      expect(parsed.truncatedLayers).toBe(false);
      expect(parsed.selectedLayerDetails).toHaveLength(2);
      expect(parsed.truncatedSelectedDetails).toBe(true);
    }

    // 5. includeLayerProperties: false skips layer property inspection
    const noPropsRes = env.call(AE_METHODS.GET_EDIT_CONTEXT, { includeLayerProperties: false });
    expect(noPropsRes.ok).toBe(true);
    if (noPropsRes.ok) {
      const parsed = AeGetEditContextResultSchema.parse(noPropsRes.data);
      expect(parsed.layers).toHaveLength(5);
      expect(parsed.selectedLayerDetails).toEqual([]);
      expect(parsed.truncatedSelectedDetails).toBe(false);
    }

    // 6. End-to-end through AeCepHostAdapter (tier: "read", allowUndefinedParams: true)
    const adapter = new AeCepHostAdapter({
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = vm.runInNewContext(argLiteral) as string;
        return env.dispatch(payload);
      },
    });
    const adapterResult = await adapter.execute(AE_METHODS.GET_EDIT_CONTEXT, undefined, {
      requestId: "edit-ctx-1",
      clientId: "test",
      tier: "read",
    });
    expect(adapterResult).toMatchObject({
      liveContext: { hasActiveComp: true },
      truncatedLayers: false,
      truncatedSelectedDetails: false,
    });
  });
});

describe("Pure-JS PNG Contact Sheet & AeCepHostAdapter M3", () => {
  it("stitchPngContactSheet stitches 4 PNGs (RGB + RGBA across filters 0..4) into a valid 2x2 PNG with dark borders", () => {
    const frames = [
      {
        png: createSolidPng(64, 36, [255, 0, 0, 255], { colorType: 6, filterType: 0 }),
        timeSec: 0,
      },
      {
        png: createSolidPng(64, 36, [0, 255, 0, 255], { colorType: 2, filterType: 1 }),
        timeSec: 1,
      },
      {
        png: createSolidPng(64, 36, [0, 0, 255, 255], { colorType: 6, filterType: 3 }),
        timeSec: 2,
      },
      {
        png: createSolidPng(64, 36, [255, 255, 0, 255], { colorType: 6, filterType: 4 }),
        timeSec: 3,
      },
    ];

    const sheet = stitchPngContactSheet(frames, { columns: 2, maxTileWidth: 32 });
    const decoded = decodePngAndVerifyCrc(sheet);

    // 2x2 grid of 32x18 tiles with 2px dark borders around/between:
    // width = 2*32 + 3*2 = 70, height = 2*18 + 3*2 = 42
    expect(decoded.width).toBe(70);
    expect(decoded.height).toBe(42);
    expect(decoded.colorType).toBe(6);

    const pixelAt = (x: number, y: number): [number, number, number, number] => {
      const idx = (y * decoded.width + x) * 4;
      return [
        decoded.pixels[idx]!,
        decoded.pixels[idx + 1]!,
        decoded.pixels[idx + 2]!,
        decoded.pixels[idx + 3]!,
      ];
    };

    // Border pixel [24, 24, 28, 255]
    expect(pixelAt(0, 0)).toEqual([24, 24, 28, 255]);
    expect(pixelAt(34, 20)).toEqual([24, 24, 28, 255]);
    // Tile centers: TL red, TR green, BL blue, BR yellow
    expect(pixelAt(10, 10)).toEqual([255, 0, 0, 255]);
    expect(pixelAt(44, 10)).toEqual([0, 255, 0, 255]);
    expect(pixelAt(10, 28)).toEqual([0, 0, 255, 255]);
    expect(pixelAt(44, 28)).toEqual([255, 255, 0, 255]);

    // Filter type 2 (Up) also decodes cleanly
    const filter2Sheet = stitchPngContactSheet([
      {
        png: createSolidPng(16, 16, [12, 34, 56, 255], { colorType: 6, filterType: 2 }),
        timeSec: 0,
      },
    ]);
    expect(decodePngAndVerifyCrc(filter2Sheet).width).toBe(20);

    // Bounded inflateSync rejects decompression bomb (2x2 IHDR with 64KB deflated payload)
    const bombIhdr = Buffer.alloc(13);
    bombIhdr.writeUInt32BE(2, 0);
    bombIhdr.writeUInt32BE(2, 4);
    bombIhdr[8] = 8;
    bombIhdr[9] = 6;
    const bombPng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", bombIhdr),
      makePngChunk("IDAT", deflateSync(Buffer.alloc(65_536))),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => stitchPngContactSheet([{ png: bombPng, timeSec: 0 }])).toThrow(PulseError);
  });

  it("AeCepHostAdapter elevates destructive tier for delete/remove batch steps and stitches multi-timestamp CAPTURE_FRAME", async () => {
    expect(resolveAeMethodTier(AE_METHODS.MODIFY_LAYER, { action: "update" })).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.MODIFY_LAYER, { action: "delete" })).toBe("destructive");
    expect(resolveAeMethodTier(AE_METHODS.APPLY_EFFECT, { action: "remove" })).toBe("destructive");
    expect(
      resolveAeMethodTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "BG" } }],
      }),
    ).toBe("mutate");
    expect(
      resolveAeMethodTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.MODIFY_LAYER, params: { action: "delete", layerIndex: 1 } }],
      }),
    ).toBe("destructive");
    expect(
      resolveAeMethodTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.APPLY_EFFECT, params: { action: "remove", effectIndex: 1 } }],
      }),
    ).toBe("destructive");

    // Regression #2: $stepId indirection in action/delete fails closed to "destructive"
    expect(
      resolveAeMethodTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [
          { id: "step0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "delete" } },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { action: "$step0.layer.name", layerIndex: 1 },
          },
        ],
      }),
    ).toBe("destructive");
    expect(
      resolveAeMethodTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [
          { id: "step0", method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "remove" } },
          {
            method: AE_METHODS.APPLY_EFFECT,
            params: { action: "$step0.layer.name", effectIndex: 1 },
          },
        ],
      }),
    ).toBe("destructive");
    expect(
      resolveAeMethodTier(AE_METHODS.MODIFY_LAYER, { delete: "$step0.flag", layerIndex: 1 }),
    ).toBe("destructive");
    expect(resolveAeMethodTier(AE_METHODS.MODIFY_LAYER, { delete: false, layerIndex: 1 })).toBe(
      "mutate",
    );

    const mutateCtx: ExecutionContext = { requestId: "r-1", clientId: "c-1", tier: "mutate" };
    const evalSpy = vi.fn(async () => "{}");
    const guardAdapter = new AeCepHostAdapter({ evalScript: evalSpy });
    await expect(
      guardAdapter.execute(
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: AE_METHODS.MODIFY_LAYER, params: { action: "delete", layerIndex: 1 } }],
        },
        mutateCtx,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );
    await expect(
      guardAdapter.execute(
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [
            {
              id: "step0",
              method: AE_METHODS.ADD_LAYER,
              params: { kind: "solid", name: "delete" },
            },
            {
              method: AE_METHODS.MODIFY_LAYER,
              params: { action: "$step0.layer.name", layerIndex: 1 },
            },
          ],
        },
        mutateCtx,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );
    expect(evalSpy).not.toHaveBeenCalled();

    // Multi-timestamp CAPTURE_FRAME -> contact sheet
    const tempDir = await makeTempDir();
    const frameColors: Array<[number, number, number, number]> = [
      [220, 40, 40, 255],
      [40, 220, 40, 255],
      [40, 40, 220, 255],
      [220, 220, 40, 255],
    ];
    let captureIdx = 0;

    const captureAdapter = new AeCepHostAdapter({
      tempDir,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          method: string;
          params: { outputPath: string; time: number };
        };
        expect(payload.method).toBe(AE_METHODS.CAPTURE_FRAME);
        const color = frameColors[captureIdx % frameColors.length]!;
        captureIdx += 1;
        await fs.writeFile(payload.params.outputPath, createSolidPng(40, 24, color));
        return JSON.stringify({
          ok: true,
          data: {
            width: 40,
            height: 24,
            time: payload.params.time,
            compName: "Main",
          },
        });
      },
    });

    const result = (await captureAdapter.execute(
      AE_METHODS.CAPTURE_FRAME,
      { times: [0, 0.5, 1.0, 1.5], columns: 2 },
      { requestId: "r-2", clientId: "c-1", tier: "read" },
    )) as {
      mimeType: "image/png";
      base64: string;
      width: number;
      height: number;
      time: number;
      times?: number[];
      isContactSheet?: boolean;
      compName: string;
      byteLength: number;
    };

    expect(result.isContactSheet).toBe(true);
    expect(result.times).toEqual([0, 0.5, 1.0, 1.5]);
    expect(result.time).toBe(0);
    expect(result.compName).toBe("Main");
    const sheetBuf = Buffer.from(result.base64, "base64");
    expect(result.byteLength).toBe(sheetBuf.byteLength);
    const decoded = decodePngAndVerifyCrc(sheetBuf);
    expect(decoded.width).toBe(result.width);
    expect(decoded.height).toBe(result.height);
    expect(captureIdx).toBe(4);
  });

  it("AeCepHostAdapter uses 75s eval timeout budget for batch_execute while keeping 15s default for regular calls", async () => {
    vi.useFakeTimers();
    try {
      const readCtx: ExecutionContext = { requestId: "r-t1", clientId: "c-1", tier: "read" };
      const mutateCtx: ExecutionContext = { requestId: "r-t2", clientId: "c-1", tier: "mutate" };

      const regularAdapter = new AeCepHostAdapter({
        evalScript: () => new Promise<string>(() => undefined),
      });

      let regularSettled = false;
      let regularErr: unknown;
      const regularPromise = regularAdapter.execute(AE_METHODS.HEALTH_CHECK, {}, readCtx).then(
        () => {
          regularSettled = true;
        },
        (err: unknown) => {
          regularSettled = true;
          regularErr = err;
        },
      );

      await vi.advanceTimersByTimeAsync(14_999);
      expect(regularSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await regularPromise;
      expect(regularSettled).toBe(true);
      expect(regularErr).toMatchObject({ code: "ERR_TIMEOUT" });
      expect((regularErr as Error).message).toContain("15000ms");

      // batch_execute taking 30s (> 15s default, < 75s batch budget) succeeds cleanly
      const slowBatchAdapter = new AeCepHostAdapter({
        evalScript: () =>
          new Promise<string>((resolve) => {
            setTimeout(() => {
              resolve(
                JSON.stringify({
                  ok: true,
                  data: {
                    ok: true,
                    undoGroupName: "Pulse Batch",
                    totalSteps: 1,
                    completedSteps: 1,
                    receipts: [{ index: 0, method: AE_METHODS.ADD_LAYER, ok: true }],
                    reviewFindings: [],
                  },
                }),
              );
            }, 30_000);
          }),
      });

      const slowBatchPromise = slowBatchAdapter.execute<
        unknown,
        { ok: boolean; completedSteps: number }
      >(
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "BG" } }],
        },
        mutateCtx,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const slowBatchResult = await slowBatchPromise;
      expect(slowBatchResult.ok).toBe(true);
      expect(slowBatchResult.completedSteps).toBe(1);

      // Hung batch_execute stays pending past 15s and times out precisely at 75s
      const hungBatchAdapter = new AeCepHostAdapter({
        evalScript: () => new Promise<string>(() => undefined),
      });

      let batchSettled = false;
      let batchErr: unknown;
      const hungBatchPromise = hungBatchAdapter
        .execute(
          AE_METHODS.BATCH_EXECUTE,
          {
            steps: [{ method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "BG" } }],
          },
          mutateCtx,
        )
        .then(
          () => {
            batchSettled = true;
          },
          (err: unknown) => {
            batchSettled = true;
            batchErr = err;
          },
        );

      await vi.advanceTimersByTimeAsync(74_999);
      expect(batchSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await hungBatchPromise;
      expect(batchSettled).toBe(true);
      expect(batchErr).toMatchObject({ code: "ERR_TIMEOUT" });
      expect((batchErr as Error).message).toContain("75000ms");
    } finally {
      vi.useRealTimers();
    }
  });
});
