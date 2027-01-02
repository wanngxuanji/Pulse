import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import {
  AE_METHODS,
  AeBatchExecuteResultSchema,
  AeCaptureFrameResultSchema,
  AeCompDetailResultSchema,
  AeGetEditContextResultSchema,
  AeLayerPropertiesResultSchema,
  AeLayoutResultSchema,
  AeListFontsResultSchema,
  AeSampleCompResultSchema,
  AeScene3dResultSchema,
  AeShapeOpsResultSchema,
  AeStyleTextResultSchema,
  PulseError,
  type ExecutionContext,
} from "@pulse/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AeCepHostAdapter, resolveAeMethodTier } from "../src/ae-host-adapter.js";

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

function createRgbaPng(width: number, height: number, rgbaPixels: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + stride)] = 0;
    Buffer.from(rgbaPixels.buffer, rgbaPixels.byteOffset + y * stride, stride).copy(
      raw,
      y * (1 + stride) + 1,
    );
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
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

function decodeRgbaPng(buf: Buffer): { width: number; height: number; pixels: Buffer } {
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idats: Buffer[] = [];
  let sawIend = false;

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(buf.subarray(offset + 4, offset + 8 + length));
    expect(storedCrc).toBe(computedCrc);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
  }
  expect(sawIend).toBe(true);

  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * (1 + stride)]).toBe(0);
    raw.copy(pixels, y * stride, y * (1 + stride) + 1, (y + 1) * (1 + stride));
  }
  return { width, height, pixels };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const hostBuildScript = path.join(pluginRoot, "host", "build-host.mjs");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-ae-host.jsx");
const mutateSourcePath = path.join(pluginRoot, "host", "src", "mutate.ts");
const proMotionSourcePath = path.join(pluginRoot, "host", "src", "pro-motion.ts");
const batchSourcePath = path.join(pluginRoot, "host", "src", "batch.ts");
const visionSourcePath = path.join(pluginRoot, "host", "src", "vision.ts");

const defaultCtx: ExecutionContext = {
  requestId: "req-1",
  clientId: "client-1",
  tier: "mutate",
};

/**
 * Strips line comments, block comments, and single/double-quoted string literals
 * so static ES3 checks inspect executable syntax tokens only.
 */
function stripCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/** Extracts the body of each exported function declaration from a TypeScript file. */
function extractExportedFunctions(source: string): Array<{ name: string; body: string }> {
  const results: Array<{ name: string; body: string }> = [];
  const fnRegex = /export\s+function\s+([A-Za-z0-9_]+)\s*\([^)]*\)[^{]*\{/g;
  let match: RegExpExecArray | null;
  while ((match = fnRegex.exec(source)) !== null) {
    const name = match[1] ?? "";
    let depth = 1;
    let idx = match.index + match[0].length;
    while (idx < source.length && depth > 0) {
      if (source[idx] === "{") {
        depth += 1;
      } else if (source[idx] === "}") {
        depth -= 1;
      }
      idx += 1;
    }
    results.push({ name, body: source.slice(match.index, idx) });
  }
  return results;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-ae-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("ExtendScript ES3 host bundle", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("builds dist/cep/host/pulse-ae-host.jsx with zero ES6+ syntax and exposes __pulseAeDispatch", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    expect(bundle).toMatch(/function\s+__pulseAeDispatch\s*\(/);

    const stripped = stripCommentsAndStrings(bundle);
    expect(stripped).not.toMatch(/\b(const|let|class|import|export|async|await)\b/);
    expect(stripped).not.toContain("=>");
    expect(stripped).not.toContain("`");
    expect(stripped).not.toMatch(/\bSymbol\b/);
    expect(stripped).not.toMatch(/\bPromise\b/);
    expect(stripped).not.toMatch(/\bObject\.defineProperty\b/);
    expect(stripped).not.toMatch(/\bObject\.keys\b/);
    expect(stripped).not.toMatch(/\bJSON\b/);
    expect(stripped).not.toMatch(/\.(map|forEach|filter|reduce|some|every|trim)\s*\(/);

    // Verify the bundle evaluates and dispatches in an isolated ES3-like context with mocked AE globals
    const context: Record<string, unknown> = {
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
            displayName: "Deep Glow",
            matchName: "PEDG",
            category: "Plugin Everything",
            version: "1.5",
          },
        ],
        preferences: {
          getPrefAsLong: () => 1,
        },
        project: {
          file: { name: "Demo.aep", fsName: "C:\\Projects\\Demo.aep" },
          numItems: 0,
          activeItem: null,
          item: () => null,
        },
      },
      CompItem: function CompItem() {},
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      AVLayer: function AVLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: {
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
      },
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
      },
      KeyframeEase: function KeyframeEase(
        this: { speed: number; influence: number },
        speed: number,
        influence: number,
      ) {
        this.speed = speed;
        this.influence = influence;
      },
    };
    const vmCtx = vm.createContext(context);
    vm.runInContext(bundle, vmCtx);

    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;
    expect(typeof dispatch).toBe("function");

    const effectsRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.LIST_EFFECTS, params: {} })),
    ) as {
      ok: boolean;
      data: { effects: Array<{ matchName: string; isThirdParty: boolean }>; totalCount: number };
    };
    expect(effectsRes.ok).toBe(true);
    expect(effectsRes.data.totalCount).toBe(2);
    expect(effectsRes.data.effects[0]?.isThirdParty).toBe(false);
    expect(effectsRes.data.effects[1]?.isThirdParty).toBe(true);

    const healthRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.HEALTH_CHECK, params: {} })),
    ) as { ok: boolean; data: { appVersion: string; scriptingWriteFilesEnabled: boolean } };
    expect(healthRes.ok).toBe(true);
    expect(healthRes.data.appVersion).toBe("25.1.0");
    expect(healthRes.data.scriptingWriteFilesEnabled).toBe(true);

    const idleEditCtxRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_EDIT_CONTEXT, params: {} })),
    ) as { ok: boolean; data: unknown };
    expect(idleEditCtxRes.ok).toBe(true);
    expect(AeGetEditContextResultSchema.parse(idleEditCtxRes.data)).toMatchObject({
      liveContext: { hasActiveComp: false, comp: null, selectedLayers: [] },
      layers: [],
      selectedLayerDetails: [],
      truncatedLayers: false,
      truncatedSelectedDetails: false,
    });

    const badJsonRes = JSON.parse(dispatch("{not-json")) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(badJsonRes.ok).toBe(false);
    expect(badJsonRes.error.code).toBe("ERR_INVALID_PARAMS");
  });

  it("wraps every mutating handler in mutate.ts with beginUndoGroup / finally endUndoGroup", async () => {
    const mutateSrc = await fs.readFile(mutateSourcePath, "utf8");
    const fns = extractExportedFunctions(mutateSrc);
    const mutatingHandlers = fns.filter((fn) => fn.name !== "handleUndoLast");

    expect(mutatingHandlers.map((fn) => fn.name)).toEqual(
      expect.arrayContaining([
        "handleCreateComp",
        "handleAddLayer",
        "handleApplyEffect",
        "handleSetProperty",
      ]),
    );

    for (const fn of mutatingHandlers) {
      expect(fn.body, `${fn.name} must call app.beginUndoGroup(`).toContain("app.beginUndoGroup(");
      expect(fn.body, `${fn.name} must close undo group in finally`).toMatch(
        /finally\s*\{[\s\S]*app\.endUndoGroup\s*\(\s*\)/,
      );
    }

    const undoFn = fns.find((fn) => fn.name === "handleUndoLast");
    expect(undoFn).toBeDefined();
    expect(undoFn?.body).toContain("app.executeCommand(16)");

    const proMotionSrc = await fs.readFile(proMotionSourcePath, "utf8");
    const proMotionFns = extractExportedFunctions(proMotionSrc).filter((fn) =>
      fn.name.startsWith("handle"),
    );
    expect(proMotionFns.map((fn) => fn.name)).toEqual(
      expect.arrayContaining([
        "handleModifyLayer",
        "handlePrecompose",
        "handleStyleText",
        "handleTextAnimate",
        "handleMaskAndMatte",
      ]),
    );
    for (const fn of proMotionFns) {
      expect(fn.body, `${fn.name} must call app.beginUndoGroup(`).toContain("app.beginUndoGroup(");
      expect(fn.body, `${fn.name} must close undo group in finally`).toMatch(
        /finally\s*\{[\s\S]*app\.endUndoGroup\s*\(\s*\)/,
      );
    }

    const batchSrc = await fs.readFile(batchSourcePath, "utf8");
    const batchFns = extractExportedFunctions(batchSrc).filter(
      (fn) => fn.name === "handleBatchExecute",
    );
    expect(batchFns).toHaveLength(1);
    expect(batchFns[0]?.body).toContain("app.beginUndoGroup(");
    expect(batchFns[0]?.body).toMatch(/finally\s*\{[\s\S]*app\.endUndoGroup\s*\(\s*\)/);
  });

  it("never assigns comp.resolutionFactor in vision.ts or built pulse-ae-host.jsx", async () => {
    const visionSrc = stripCommentsAndStrings(await fs.readFile(visionSourcePath, "utf8"));
    const bundleSrc = stripCommentsAndStrings(await fs.readFile(hostBundlePath, "utf8"));

    expect(visionSrc).not.toMatch(/comp\.resolutionFactor\s*=/);
    expect(bundleSrc).not.toMatch(/comp\.resolutionFactor\s*=/);
    expect(bundleSrc).not.toMatch(/\.resolutionFactor\s*=/);
  });

  it("closes undo groups and never mutates comp.resolutionFactor on runtime errors in __pulseAeDispatch", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const undoEvents: string[] = [];
    const resolutionHistory: Array<[number, number]> = [];
    const comp = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 10,
      pixelAspect: 1,
      time: 2,
      numLayers: 1,
      selectedLayers: [] as unknown[],
      _res: [2, 2] as [number, number],
      get resolutionFactor(): [number, number] {
        return this._res;
      },
      set resolutionFactor(next: [number, number]) {
        this._res = [next[0], next[1]];
        resolutionHistory.push([next[0], next[1]]);
      },
      layer: () => ({
        index: 1,
        name: "Layer 1",
        property: (name: string) =>
          name === "ADBE Effect Parade"
            ? {
                canAddProperty: () => true,
                addProperty: () => {
                  throw new Error("Effect apply boom");
                },
              }
            : null,
      }),
      saveFrameToPng: () => {
        throw new Error("saveFrameToPng boom");
      },
    };
    function CompItem() {}
    Object.setPrototypeOf(comp, CompItem.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        beginUndoGroup: (label: string) => undoEvents.push("begin:" + label),
        endUndoGroup: () => undoEvents.push("end"),
        executeCommand: (cmd: number) => undoEvents.push("cmd:" + String(cmd)),
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      CompItem,
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      AVLayer: function AVLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: {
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
      },
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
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

    const effectErr = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: { layerIndex: 1, matchName: "ADBE Glo2" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(effectErr).toEqual({
      ok: false,
      error: { code: "ERR_HOST_EXECUTION", message: "Effect apply boom" },
    });
    expect(undoEvents).toEqual(["begin:Pulse: ae.apply_effect", "end"]);

    const captureErr = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.CAPTURE_FRAME,
          params: { scale: 0.25, outputPath: "C:\\tmp\\frame.png" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(captureErr).toEqual({
      ok: false,
      error: { code: "ERR_HOST_EXECUTION", message: "saveFrameToPng boom" },
    });
    expect(resolutionHistory).toEqual([]);
    expect(comp.resolutionFactor).toEqual([2, 2]);

    const undoOk = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.UNDO_LAST, params: {} })),
    ) as { ok: boolean; data: { undone: boolean } };
    expect(undoOk.ok).toBe(true);
    expect(undoOk.data.undone).toBe(true);
    expect(undoEvents).toEqual(["begin:Pulse: ae.apply_effect", "end", "cmd:16"]);
  });

  it("reads existing comp.resolutionFactor without mutating it and defaults invalid values to [1, 1]", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const resolutionWrites: unknown[] = [];
    let currentRes: unknown = [2, 4];
    const comp = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 10,
      pixelAspect: 1,
      time: 1,
      numLayers: 0,
      selectedLayers: [] as unknown[],
      get resolutionFactor(): unknown {
        return currentRes;
      },
      set resolutionFactor(next: unknown) {
        resolutionWrites.push(next);
        currentRes = next;
      },
      saveFrameToPng: () => undefined,
    };
    function CompItem() {}
    Object.setPrototypeOf(comp, CompItem.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      CompItem,
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      AVLayer: function AVLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: {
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
      },
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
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

    const existingRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.CAPTURE_FRAME,
          params: { scale: 0.25, outputPath: "C:\\tmp\\frame.png" },
        }),
      ),
    ) as { ok: boolean; data: { width: number; height: number } };
    expect(existingRes.ok).toBe(true);
    expect(existingRes.data.width).toBe(960);
    expect(existingRes.data.height).toBe(270);

    currentRes = undefined;
    const missingRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.CAPTURE_FRAME,
          params: { scale: 0.25, outputPath: "C:\\tmp\\frame.png" },
        }),
      ),
    ) as { ok: boolean; data: { width: number; height: number } };
    expect(missingRes.ok).toBe(true);
    expect(missingRes.data.width).toBe(1920);
    expect(missingRes.data.height).toBe(1080);

    currentRes = [0, -2];
    const invalidRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.CAPTURE_FRAME,
          params: { scale: 0.25, outputPath: "C:\\tmp\\frame.png" },
        }),
      ),
    ) as { ok: boolean; data: { width: number; height: number } };
    expect(invalidRes.ok).toBe(true);
    expect(invalidRes.data.width).toBe(1920);
    expect(invalidRes.data.height).toBe(1080);

    expect(resolutionWrites).toEqual([]);
  });

  it("uses AE temporal ease dimensions for OneD, TwoD, ThreeD, spatial, and COLOR properties", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const PropertyValueType = {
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

    const recorded: Array<{ propName: string; inLen: number; outLen: number }> = [];
    const makeProp = (
      propName: string,
      valueType: number,
      queriedEaseLength?: number,
    ): Record<string, unknown> => ({
      name: propName,
      matchName: propName,
      propertyIndex: 1,
      propertyType: 6212,
      propertyValueType: valueType,
      numKeys: 0,
      expressionEnabled: false,
      expression: "",
      setValue: () => undefined,
      setValueAtTime: () => undefined,
      nearestKeyIndex: () => 1,
      keyInTemporalEase:
        queriedEaseLength === undefined
          ? undefined
          : () => Array.from({ length: queriedEaseLength }, () => ({ speed: 0, influence: 33.33 })),
      keyOutTemporalEase:
        queriedEaseLength === undefined
          ? undefined
          : () => Array.from({ length: queriedEaseLength }, () => ({ speed: 0, influence: 33.33 })),
      setTemporalEaseAtKey: (_idx: number, inEase: unknown[], outEase: unknown[]) => {
        recorded.push({ propName, inLen: inEase.length, outLen: outEase.length });
      },
    });

    const props: Record<string, Record<string, unknown>> = {
      OneD: makeProp("OneD", PropertyValueType.OneD),
      TwoD: makeProp("TwoD", PropertyValueType.TwoD),
      ThreeD: makeProp("ThreeD", PropertyValueType.ThreeD),
      TwoD_SPATIAL: makeProp("TwoD_SPATIAL", PropertyValueType.TwoD_SPATIAL),
      ThreeD_SPATIAL: makeProp("ThreeD_SPATIAL", PropertyValueType.ThreeD_SPATIAL),
      COLOR: makeProp("COLOR", PropertyValueType.COLOR),
      COLOR_RUNTIME_1: makeProp("COLOR_RUNTIME_1", PropertyValueType.COLOR, 1),
      CUSTOM_RUNTIME_2: makeProp("CUSTOM_RUNTIME_2", PropertyValueType.CUSTOM_VALUE, 2),
    };

    const comp = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 10,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [] as unknown[],
      resolutionFactor: [1, 1] as [number, number],
      layer: () => ({
        index: 1,
        name: "Layer 1",
        property: (name: string) => props[name] ?? null,
      }),
    };
    function CompItem() {}
    Object.setPrototypeOf(comp, CompItem.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        beginUndoGroup: () => undefined,
        endUndoGroup: () => undefined,
        executeCommand: () => undefined,
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      CompItem,
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      AVLayer: function AVLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType,
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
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

    const testCases: Array<{ name: string; value: unknown; expectedLen: number }> = [
      { name: "OneD", value: 50, expectedLen: 1 },
      { name: "TwoD", value: [100, 100], expectedLen: 2 },
      { name: "ThreeD", value: [100, 100, 100], expectedLen: 3 },
      { name: "TwoD_SPATIAL", value: [960, 540], expectedLen: 1 },
      { name: "ThreeD_SPATIAL", value: [960, 540, 0], expectedLen: 1 },
      { name: "COLOR", value: [1, 0, 0, 1], expectedLen: 1 },
      { name: "COLOR_RUNTIME_1", value: [0, 1, 0, 1], expectedLen: 1 },
      { name: "CUSTOM_RUNTIME_2", value: [1, 2], expectedLen: 2 },
    ];

    for (const tc of testCases) {
      const res = JSON.parse(
        dispatch(
          JSON.stringify({
            method: AE_METHODS.SET_PROPERTY,
            params: {
              layerIndex: 1,
              propertyPath: [tc.name],
              keyframes: [
                {
                  time: 0,
                  value: tc.value,
                  easeIn: { speed: 0, influence: 60 },
                  easeOut: { speed: 0, influence: 60 },
                },
              ],
            },
          }),
        ),
      ) as { ok: boolean; data: { applied: { keyframesSet: number } } };
      expect(res.ok, tc.name).toBe(true);
      expect(res.data.applied.keyframesSet).toBe(1);
    }

    expect(recorded).toEqual(
      testCases.map((tc) => ({
        propName: tc.name,
        inLen: tc.expectedLen,
        outLen: tc.expectedLen,
      })),
    );
  });

  it("clamps captureTime upper bound to the last valid frame instead of comp.duration", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const savedTimes: number[] = [];
    const comp = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 25,
      duration: 10,
      pixelAspect: 1,
      time: 0,
      numLayers: 0,
      selectedLayers: [] as unknown[],
      resolutionFactor: [1, 1] as [number, number],
      saveFrameToPng: (t: number) => {
        savedTimes.push(t);
      },
    };
    function CompItem() {}
    Object.setPrototypeOf(comp, CompItem.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      CompItem,
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      AVLayer: function AVLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: {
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
      },
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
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

    const captureAt = (time: number): number => {
      const res = JSON.parse(
        dispatch(
          JSON.stringify({
            method: AE_METHODS.CAPTURE_FRAME,
            params: { time, scale: 0.5, outputPath: "C:\\tmp\\frame.png" },
          }),
        ),
      ) as { ok: boolean; data: { time: number } };
      expect(res.ok).toBe(true);
      return res.data.time;
    };

    expect(captureAt(10)).toBeCloseTo(9.96, 6);
    expect(captureAt(12)).toBeCloseTo(9.96, 6);
    expect(captureAt(-1)).toBe(0);

    comp.frameRate = 0;
    expect(captureAt(12)).toBe(10);

    comp.frameRate = 25;
    comp.duration = 0;
    expect(captureAt(1)).toBe(0);

    expect(savedTimes[0]).toBeCloseTo(9.96, 6);
    expect(savedTimes[1]).toBeCloseTo(9.96, 6);
    expect(savedTimes[2]).toBe(0);
    expect(savedTimes[3]).toBe(10);
    expect(savedTimes[4]).toBe(0);
  });
});

describe("AeCepHostAdapter", () => {
  it("reports After Effects CEP capabilities with live hostVersion", async () => {
    const evalScript = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          ok: true,
          appVersion: "25.2.0x45",
          scriptingWriteFilesEnabled: true,
          hasActiveProject: true,
          activeCompName: "Main",
        },
      }),
    );

    const adapter = new AeCepHostAdapter({ evalScript });
    const caps = await adapter.getCapabilities();

    expect(caps).toEqual({
      app: "after-effects",
      hostVersion: "25.2.0x45",
      adapterKind: "cep-es3",
      supportsAtomicUndoGroup: true,
      supportsSequenceSnapshot: false,
      canEnumerateInstalledEffects: true,
      canCaptureFrame: true,
    });
  });

  it("maps EvalScript error., empty string, and malformed JSON to ERR_HOST_EXECUTION", async () => {
    for (const badResponse of ["EvalScript error.", "", "   ", "{not valid json", '{"ok":"yes"}']) {
      const adapter = new AeCepHostAdapter({ evalScript: async () => badResponse });
      await expect(adapter.execute(AE_METHODS.GET_PROJECT_STATE, {}, defaultCtx)).rejects.toSatisfy(
        (err: unknown) => {
          return err instanceof PulseError && err.code === "ERR_HOST_EXECUTION";
        },
      );
    }
  });

  it("validates params with @pulse/protocol before calling evalScript", async () => {
    const evalScript = vi.fn(async () => "{}");
    const adapter = new AeCepHostAdapter({ evalScript });

    // Missing both matchName and displayName
    await expect(
      adapter.execute(AE_METHODS.APPLY_EFFECT, { compName: "Main" }, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
    );

    // Keyframe missing value
    await expect(
      adapter.execute(
        AE_METHODS.SET_PROPERTY,
        { propertyPath: ["ADBE Transform Group", "ADBE Opacity"], keyframes: [{ time: 0 }] },
        defaultCtx,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
    );

    // Empty set_property payload (no value, keyframes, or expression)
    await expect(
      adapter.execute(
        AE_METHODS.SET_PROPERTY,
        { propertyPath: ["ADBE Transform Group", "ADBE Opacity"] },
        defaultCtx,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
    );

    // Out-of-range ease influence
    await expect(
      adapter.execute(
        AE_METHODS.SET_PROPERTY,
        {
          propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
          keyframes: [{ time: 0, value: 100, easeIn: { speed: 0, influence: 0 } }],
        },
        defaultCtx,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
    );

    expect(evalScript).not.toHaveBeenCalled();
  });

  it("safely escapes payloads passed to __pulseAeDispatch and validates result schemas", async () => {
    const trickyName = 'Hero "Title" \\\nLine2\u2028End';
    let capturedScript = "";
    const evalScript = vi.fn(async (script: string) => {
      capturedScript = script;
      return JSON.stringify({
        ok: true,
        data: {
          comp: {
            id: 12,
            name: trickyName,
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 0,
          },
        },
      });
    });

    const adapter = new AeCepHostAdapter({ evalScript });
    const created = await adapter.execute(AE_METHODS.CREATE_COMP, { name: trickyName }, defaultCtx);
    expect(created).toMatchObject({ comp: { id: 12, name: trickyName } });

    expect(capturedScript.startsWith("__pulseAeDispatch(")).toBe(true);
    expect(capturedScript).not.toContain("\u2028");
    const argLiteral = capturedScript.slice("__pulseAeDispatch(".length, -1);
    const decodedPayload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
      method: string;
      params: { name: string };
    };
    expect(decodedPayload.method).toBe(AE_METHODS.CREATE_COMP);
    expect(decodedPayload.params.name).toBe(trickyName);

    // Validate other AE result schemas succeed
    const listAdapter = new AeCepHostAdapter({
      evalScript: async () =>
        JSON.stringify({
          ok: true,
          data: {
            effects: [
              {
                displayName: "Glow",
                matchName: "ADBE Glo2",
                category: "Stylize",
                version: "1.0",
                isThirdParty: false,
              },
            ],
            totalCount: 1,
          },
        }),
    });
    expect(await listAdapter.execute(AE_METHODS.LIST_EFFECTS, {}, defaultCtx)).toMatchObject({
      totalCount: 1,
    });

    const stateAdapter = new AeCepHostAdapter({
      evalScript: async () =>
        JSON.stringify({
          ok: true,
          data: {
            projectName: "Spot.aep",
            projectPath: "C:\\Spot.aep",
            numItems: 1,
            activeComp: null,
            comps: [],
          },
        }),
    });
    expect(await stateAdapter.execute(AE_METHODS.GET_PROJECT_STATE, {}, defaultCtx)).toMatchObject({
      projectName: "Spot.aep",
    });

    const effectAdapter = new AeCepHostAdapter({
      evalScript: async () =>
        JSON.stringify({
          ok: true,
          data: {
            compName: "Main",
            layerIndex: 1,
            effectName: "Glow",
            effectMatchName: "ADBE Glo2",
            effectIndex: 1,
          },
        }),
    });
    expect(
      await effectAdapter.execute(AE_METHODS.APPLY_EFFECT, { matchName: "ADBE Glo2" }, defaultCtx),
    ).toMatchObject({ effectMatchName: "ADBE Glo2" });

    const setPropAdapter = new AeCepHostAdapter({
      evalScript: async () =>
        JSON.stringify({
          ok: true,
          data: {
            compName: "Main",
            layerIndex: 1,
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            applied: { valueSet: true, keyframesSet: 0, expressionSet: false },
          },
        }),
    });
    expect(
      await setPropAdapter.execute(
        AE_METHODS.SET_PROPERTY,
        { propertyPath: ["ADBE Transform Group", "ADBE Opacity"], value: 75 },
        defaultCtx,
      ),
    ).toMatchObject({ applied: { valueSet: true } });

    // Reject invalid result payload shape
    const badResultAdapter = new AeCepHostAdapter({
      evalScript: async () => JSON.stringify({ ok: true, data: { wrong: true } }),
    });
    await expect(
      badResultAdapter.execute(AE_METHODS.LIST_EFFECTS, {}, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_HOST_EXECUTION",
    );
  });

  it("maps structured host error envelopes to exact PulseError code and message", async () => {
    const adapter = new AeCepHostAdapter({
      evalScript: async () =>
        JSON.stringify({
          ok: false,
          error: {
            code: "ERR_INVALID_PARAMS",
            message: "Unsupported layer kind: camera",
          },
        }),
    });

    await expect(
      adapter.execute(AE_METHODS.ADD_LAYER, { kind: "solid", name: "BG" }, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PulseError &&
        err.code === "ERR_INVALID_PARAMS" &&
        err.message === "Unsupported layer kind: camera",
    );
  });

  it("rejects stalled evalScript calls with PulseError ERR_TIMEOUT", async () => {
    const adapter = new AeCepHostAdapter({
      evalScript: () => new Promise<string>(() => undefined),
      evalTimeoutMs: 40,
    });

    await expect(adapter.execute(AE_METHODS.GET_PROJECT_STATE, {}, defaultCtx)).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_TIMEOUT",
    );
  });

  it("captures frame into unique temp PNG, returns base64 result, and always unlinks temp file on success and error", async () => {
    const tempDir = await makeTempDir();
    const opaquePng = createRgbaPng(1, 1, new Uint8Array([0x7c, 0x3a, 0xed, 0xff]));
    let successTempPath = "";

    const successAdapter = new AeCepHostAdapter({
      tempDir,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          method: string;
          params: { outputPath: string; scale: number; format: string };
        };
        expect(payload.method).toBe(AE_METHODS.CAPTURE_FRAME);
        expect(payload.params.scale).toBe(0.5);
        expect(path.dirname(payload.params.outputPath)).toBe(tempDir);
        expect(path.extname(payload.params.outputPath)).toBe(".png");
        successTempPath = payload.params.outputPath;
        await fs.writeFile(successTempPath, opaquePng);
        return JSON.stringify({
          ok: true,
          data: {
            width: 960,
            height: 540,
            time: 1.5,
            compName: "Main",
          },
        });
      },
    });

    const frame = await successAdapter.execute(
      AE_METHODS.CAPTURE_FRAME,
      { scale: 0.5 },
      defaultCtx,
    );
    expect(frame).toEqual({
      mimeType: "image/png",
      base64: opaquePng.toString("base64"),
      width: 960,
      height: 540,
      time: 1.5,
      compName: "Main",
      byteLength: opaquePng.byteLength,
    });
    await expect(fs.access(successTempPath)).rejects.toThrow();

    // Error path: host writes partial/valid PNG then returns EvalScript error.
    let errorTempPath = "";
    const errorAdapter = new AeCepHostAdapter({
      tempDir,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          params: { outputPath: string };
        };
        errorTempPath = payload.params.outputPath;
        await fs.writeFile(errorTempPath, opaquePng);
        return "EvalScript error.";
      },
    });

    await expect(
      errorAdapter.execute(AE_METHODS.CAPTURE_FRAME, { scale: 0.5 }, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_HOST_EXECUTION",
    );
    await expect(fs.access(errorTempPath)).rejects.toThrow();
  });

  it("composites transparent RGBA captured PNGs over opaque black and updates byteLength", async () => {
    const tempDir = await makeTempDir();
    const sourceRgba = new Uint8Array([
      // (0, 0): transparent black background
      0, 0, 0, 0,
      // (1, 0): semi-transparent white
      255, 255, 255, 128,
      // (0, 1): fully opaque pixel
      200, 100, 50, 255,
      // (1, 1): transparent pixel with non-zero RGB channels
      80, 160, 240, 0,
    ]);
    const transparentPng = createRgbaPng(2, 2, sourceRgba);
    let capturedTempPath = "";

    const adapter = new AeCepHostAdapter({
      tempDir,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          params: { outputPath: string };
        };
        capturedTempPath = payload.params.outputPath;
        await fs.writeFile(capturedTempPath, transparentPng);
        return JSON.stringify({
          ok: true,
          data: {
            width: 2,
            height: 2,
            time: 0.5,
            compName: "Main",
          },
        });
      },
    });

    const frame = (await adapter.execute(AE_METHODS.CAPTURE_FRAME, { scale: 1 }, defaultCtx)) as {
      mimeType: "image/png";
      base64: string;
      width: number;
      height: number;
      time: number;
      compName: string;
      byteLength: number;
    };

    const decodedBuf = Buffer.from(frame.base64, "base64");
    expect(frame.byteLength).toBe(decodedBuf.byteLength);

    const decoded = decodeRgbaPng(decodedBuf);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.pixels)).toEqual([
      0, 0, 0, 255, 128, 128, 128, 255, 200, 100, 50, 255, 0, 0, 0, 255,
    ]);

    await expect(fs.access(capturedTempPath)).rejects.toThrow();
  });

  it("never calls evalScript or creates tempDir when AbortSignal is pre-aborted", async () => {
    const parentDir = await makeTempDir();
    const nestedTempDir = path.join(parentDir, "should-not-exist");
    const evalScript = vi.fn(async () => "{}");
    const controller = new AbortController();
    controller.abort();
    const abortedCtx: ExecutionContext = { ...defaultCtx, signal: controller.signal };

    const adapter = new AeCepHostAdapter({ evalScript, tempDir: nestedTempDir });

    await expect(adapter.execute(AE_METHODS.GET_PROJECT_STATE, {}, abortedCtx)).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_TIMEOUT",
    );
    await expect(
      adapter.execute(AE_METHODS.CAPTURE_FRAME, { scale: 0.5 }, abortedCtx),
    ).rejects.toSatisfy((err: unknown) => err instanceof PulseError && err.code === "ERR_TIMEOUT");

    expect(evalScript).not.toHaveBeenCalled();
    await expect(fs.access(nestedTempDir)).rejects.toThrow();
  });

  it("rejects jpeg format, waits for async PNG flush with IEND trailer, and cleans up on empty/missing PNG", async () => {
    const tempDir = await makeTempDir();
    const validPng = createRgbaPng(1, 1, new Uint8Array([0x10, 0x20, 0x30, 0xff]));
    const pngHeaderOnly = validPng.subarray(0, 8);

    // 1. Reject jpeg before calling evalScript
    const jpegEval = vi.fn(async () => "{}");
    const jpegAdapter = new AeCepHostAdapter({ evalScript: jpegEval, tempDir });
    await expect(
      jpegAdapter.execute(AE_METHODS.CAPTURE_FRAME, { format: "jpeg" }, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_INVALID_PARAMS",
    );
    expect(jpegEval).not.toHaveBeenCalled();

    // 2. Async flush: header written after 40ms, full PNG with IEND written after 75ms
    let asyncTempPath = "";
    const pendingWrites: Array<ReturnType<typeof setTimeout>> = [];
    const asyncAdapter = new AeCepHostAdapter({
      tempDir,
      captureTimeoutMs: 1000,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          params: { outputPath: string };
        };
        asyncTempPath = payload.params.outputPath;
        pendingWrites.push(
          setTimeout(() => {
            void fs.writeFile(asyncTempPath, pngHeaderOnly).catch(() => undefined);
          }, 40),
        );
        pendingWrites.push(
          setTimeout(() => {
            void fs.writeFile(asyncTempPath, validPng).catch(() => undefined);
          }, 75),
        );
        return JSON.stringify({
          ok: true,
          data: { width: 960, height: 540, time: 0, compName: "Main" },
        });
      },
    });

    try {
      const frame = await asyncAdapter.execute(
        AE_METHODS.CAPTURE_FRAME,
        { scale: 0.5 },
        defaultCtx,
      );
      expect(frame).toEqual({
        mimeType: "image/png",
        base64: validPng.toString("base64"),
        width: 960,
        height: 540,
        time: 0,
        compName: "Main",
        byteLength: validPng.byteLength,
      });
    } finally {
      pendingWrites.forEach((t) => clearTimeout(t));
    }
    await expect(fs.access(asyncTempPath)).rejects.toThrow();

    // 3. Empty PNG failure unlinks temp file
    let emptyTempPath = "";
    const emptyAdapter = new AeCepHostAdapter({
      tempDir,
      captureTimeoutMs: 250,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          params: { outputPath: string };
        };
        emptyTempPath = payload.params.outputPath;
        await fs.writeFile(emptyTempPath, Buffer.alloc(0));
        return JSON.stringify({
          ok: true,
          data: { width: 960, height: 540, time: 0, compName: "Main" },
        });
      },
    });
    await expect(
      emptyAdapter.execute(AE_METHODS.CAPTURE_FRAME, { scale: 0.5 }, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PulseError &&
        err.code === "ERR_HOST_EXECUTION" &&
        err.message.toLowerCase().includes("empty"),
    );
    await expect(fs.access(emptyTempPath)).rejects.toThrow();

    // 4. Missing PNG failure rejects cleanly and leaves no temp file
    let missingTempPath = "";
    const missingAdapter = new AeCepHostAdapter({
      tempDir,
      captureTimeoutMs: 250,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          params: { outputPath: string };
        };
        missingTempPath = payload.params.outputPath;
        return JSON.stringify({
          ok: true,
          data: { width: 960, height: 540, time: 0, compName: "Main" },
        });
      },
    });
    await expect(
      missingAdapter.execute(AE_METHODS.CAPTURE_FRAME, { scale: 0.5 }, defaultCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_HOST_EXECUTION",
    );
    await expect(fs.access(missingTempPath)).rejects.toThrow();
  });

  it("exports canonical resolveAeMethodTier and rejects weaker ctx.tier with ERR_PERMISSION_DENIED", async () => {
    expect(resolveAeMethodTier(AE_METHODS.HEALTH_CHECK)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.GET_PROJECT_STATE)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.LIST_EFFECTS)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.GET_COMP_DETAIL)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.GET_LAYER_PROPERTIES)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.GET_LIVE_CONTEXT)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.GET_EDIT_CONTEXT)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.CAPTURE_FRAME)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.CREATE_COMP)).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.ADD_LAYER)).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.APPLY_EFFECT)).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.SET_PROPERTY)).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.UNDO_LAST)).toBe("mutate");
    expect(resolveAeMethodTier("ae.unknown_future_method")).toBe("mutate");
    expect(resolveAeMethodTier("toString")).toBe("mutate");

    const evalScript = vi.fn(async () => "{}");
    const adapter = new AeCepHostAdapter({ evalScript });
    const readCtx: ExecutionContext = { requestId: "r-1", clientId: "spoof", tier: "read" };

    await expect(
      adapter.execute(AE_METHODS.CREATE_COMP, { name: "Bypass" }, readCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );
    await expect(
      adapter.execute(AE_METHODS.APPLY_EFFECT, { matchName: "ADBE Glo2" }, readCtx),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PulseError && err.code === "ERR_PERMISSION_DENIED",
    );
    expect(evalScript).not.toHaveBeenCalled();
  });

  it("writes file-backed loopback vision handoff for transferMode='file' on both single-frame and multi-frame contact sheets while keeping inline default", async () => {
    const tempDir = await makeTempDir();
    const handoffDir = path.join(tempDir, "vision-handoff");
    const opaquePngA = createRgbaPng(
      2,
      2,
      new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]),
    );
    const opaquePngB = createRgbaPng(
      2,
      2,
      new Uint8Array([0, 255, 255, 255, 255, 0, 255, 255, 128, 128, 128, 255, 255, 255, 255, 255]),
    );
    const seenTempPaths: string[] = [];

    const adapter = new AeCepHostAdapter({
      tempDir,
      visionHandoffDir: handoffDir,
      evalScript: async (script) => {
        const argLiteral = script.slice("__pulseAeDispatch(".length, -1);
        const payload = JSON.parse(vm.runInNewContext(argLiteral) as string) as {
          params: { outputPath: string; time?: number };
        };
        seenTempPaths.push(payload.params.outputPath);
        const png = payload.params.time === 2 ? opaquePngB : opaquePngA;
        await fs.writeFile(payload.params.outputPath, png);
        return JSON.stringify({
          ok: true,
          data: {
            width: 2,
            height: 2,
            time: payload.params.time ?? 1,
            compName: "Handoff Comp",
          },
        });
      },
    });

    // 1. Single-frame transferMode="file"
    const singleFile = AeCaptureFrameResultSchema.parse(
      await adapter.execute(
        AE_METHODS.CAPTURE_FRAME,
        { time: 1, scale: 1, transferMode: "file" },
        defaultCtx,
      ),
    );
    expect(singleFile.base64).toBeUndefined();
    expect(singleFile.framePath).toBeDefined();
    expect(singleFile.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(singleFile.compName).toBe("Handoff Comp");
    expect(singleFile.width).toBe(2);
    expect(singleFile.height).toBe(2);
    expect(singleFile.time).toBe(1);

    const diskSingleBytes = await fs.readFile(singleFile.framePath!);
    expect(diskSingleBytes.byteLength).toBe(singleFile.byteLength);
    expect(createHash("sha256").update(diskSingleBytes).digest("hex")).toBe(singleFile.sha256);
    expect(diskSingleBytes.equals(opaquePngA)).toBe(true);

    // 2. Multi-frame contact sheet transferMode="file"
    const sheetFile = AeCaptureFrameResultSchema.parse(
      await adapter.execute(
        AE_METHODS.CAPTURE_FRAME,
        { times: [1, 2], columns: 2, scale: 1, transferMode: "file" },
        defaultCtx,
      ),
    );
    expect(sheetFile.base64).toBeUndefined();
    expect(sheetFile.framePath).toBeDefined();
    expect(sheetFile.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(sheetFile.isContactSheet).toBe(true);
    expect(sheetFile.times).toEqual([1, 2]);
    expect(sheetFile.time).toBe(1);
    expect(sheetFile.compName).toBe("Handoff Comp");

    const diskSheetBytes = await fs.readFile(sheetFile.framePath!);
    expect(diskSheetBytes.byteLength).toBe(sheetFile.byteLength);
    expect(createHash("sha256").update(diskSheetBytes).digest("hex")).toBe(sheetFile.sha256);
    expect(diskSheetBytes.subarray(0, 8).equals(PNG_SIG)).toBe(true);

    // 3. Default inline transferMode still returns base64 and omits framePath/sha256
    const inlineResult = AeCaptureFrameResultSchema.parse(
      await adapter.execute(AE_METHODS.CAPTURE_FRAME, { time: 1, scale: 1 }, defaultCtx),
    );
    expect(inlineResult.base64).toBe(opaquePngA.toString("base64"));
    expect(inlineResult.framePath).toBeUndefined();
    expect(inlineResult.sha256).toBeUndefined();

    // All intermediate AE temp PNG files were unlinked
    for (const p of seenTempPaths) {
      await expect(fs.access(p)).rejects.toThrow();
    }
  });
});

describe("ae.essential_graphics & MOGRT export host hardening", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  function createEgMockEnv(options?: {
    compName?: string;
    initialControllers?: string[];
    templateName?: string;
    projectFile?: { name: string; fsName: string } | null;
    dirty?: boolean;
    exportImpl?: (overwrite: boolean, dirPath: string, state: Record<string, unknown>) => boolean;
    invalidateAfterExport?: boolean;
    files?: Record<string, { exists: boolean; length: number; modified?: Date }>;
  }) {
    function CompItem() {}
    function TextLayer() {}
    function ShapeLayer() {}
    function AVLayer() {}
    function CameraLayer() {}
    function LightLayer() {}

    const state: Record<string, unknown> = {
      controllers: [...(options?.initialControllers ?? [])],
      templateName: options?.templateName ?? "",
      undoEvents: [] as string[],
      suppressEvents: [] as string[],
      saveCalls: 0,
      dirty: options?.dirty ?? false,
      exportCalls: [] as Array<{ overwrite: boolean; dirPath: string }>,
      exported: false,
      addLog: [] as string[],
      renamedLog: [] as Array<{ index: number; name: string }>,
    };

    const files = options?.files ?? {};

    function makeMockProp(cfg: {
      name: string;
      matchName: string;
      canAdd?: boolean;
      addReturns?: boolean;
      hasAddAs?: boolean;
      hasAdd?: boolean;
      propertyType?: number;
      children?: Array<Record<string, unknown>>;
    }): Record<string, unknown> {
      const propertyType = cfg.propertyType ?? 6212;
      const children = cfg.children ?? [];
      const prop: Record<string, unknown> = {
        name: cfg.name,
        matchName: cfg.matchName,
        propertyIndex: 1,
        propertyType,
        numProperties: children.length,
        property: (key: number | string) => {
          if (typeof key === "number") {
            return children[key - 1] ?? null;
          }
          return children.find((c) => c.name === key || c.matchName === key) ?? null;
        },
      };
      if (cfg.canAdd !== undefined) {
        prop.canAddToMotionGraphicsTemplate = () => cfg.canAdd;
      }
      if (cfg.hasAddAs !== false && propertyType === 6212) {
        prop.addToMotionGraphicsTemplateAs = (_c: unknown, label: string) => {
          (state.addLog as string[]).push(`as:${cfg.name}:${label}`);
          if (cfg.addReturns === false) {
            return false;
          }
          (state.controllers as string[]).unshift(label);
          return true;
        };
      }
      if (cfg.hasAdd !== false && propertyType === 6212) {
        prop.addToMotionGraphicsTemplate = () => {
          (state.addLog as string[]).push(`plain:${cfg.name}`);
          if (cfg.addReturns === false) {
            return false;
          }
          (state.controllers as string[]).unshift(cfg.name);
          return true;
        };
      }
      return prop;
    }

    const titleProp = makeMockProp({
      name: "Source Text",
      matchName: "ADBE Text Document",
      canAdd: true,
    });
    const subtitleProp = makeMockProp({
      name: "Subtitle Text",
      matchName: "ADBE Text Document",
      canAdd: true,
      hasAddAs: false,
      hasAdd: true,
    });
    const unsupportedProp = makeMockProp({
      name: "Z Rotation",
      matchName: "ADBE Rotate Z",
      canAdd: false,
    });
    const sliderLeaf = makeMockProp({
      name: "Slider",
      matchName: "ADBE Slider Control-0001",
      canAdd: true,
    });
    const sliderEffectGroup = makeMockProp({
      name: "Slider Control",
      matchName: "ADBE Slider Control",
      propertyType: 6213,
      children: [sliderLeaf],
    });
    const alreadyAddedProp = makeMockProp({
      name: "Existing Control",
      matchName: "ADBE Text Document",
      canAdd: false,
    });
    const opacityProp = makeMockProp({
      name: "Opacity",
      matchName: "ADBE Opacity",
      canAdd: true,
    });

    const layer1: Record<string, unknown> = Object.assign(Object.create(TextLayer.prototype), {
      index: 1,
      name: "Title",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      numProperties: 3,
      property: (key: string | number) => {
        if (key === "ADBE Text Properties" || key === "Text") {
          return {
            property: (sub: string) =>
              sub === "ADBE Text Document" || sub === "Source Text"
                ? titleProp
                : sub === "Subtitle Text"
                  ? subtitleProp
                  : null,
          };
        }
        if (key === "ADBE Effect Parade" || key === "Effects") {
          return {
            property: (sub: string) => (sub === "Slider Control" ? sliderEffectGroup : null),
          };
        }
        if (key === "ADBE Transform Group" || key === "Transform") {
          return {
            property: (sub: string) =>
              sub === "Z Rotation"
                ? unsupportedProp
                : sub === "Opacity"
                  ? opacityProp
                  : sub === "Existing Control"
                    ? alreadyAddedProp
                    : null,
          };
        }
        return null;
      },
    });

    const layer2: Record<string, unknown> = Object.assign(Object.create(AVLayer.prototype), {
      index: 2,
      name: "Avatar",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      numProperties: 0,
      property: () => null,
      addToMotionGraphicsTemplateAs: (_c: unknown, label: string) => {
        (state.addLog as string[]).push(`media:${label}`);
        (state.controllers as string[]).unshift(label);
        return true;
      },
    });

    const guardInvalid = () => {
      if (options?.invalidateAfterExport && state.exported) {
        throw new Error("Object is invalid");
      }
    };

    const comp = Object.defineProperties(
      Object.create(CompItem.prototype) as Record<string, unknown>,
      Object.getOwnPropertyDescriptors({
        id: 42,
        get name() {
          guardInvalid();
          return options?.compName ?? "Hero Card";
        },
        get width() {
          guardInvalid();
          return 1920;
        },
        get height() {
          guardInvalid();
          return 1080;
        },
        get frameRate() {
          guardInvalid();
          return 30;
        },
        get duration() {
          guardInvalid();
          return 6;
        },
        pixelAspect: 1,
        time: 0,
        get numLayers() {
          guardInvalid();
          return 2;
        },
        selectedLayers: [],
        get motionGraphicsTemplateName() {
          guardInvalid();
          return state.templateName as string;
        },
        set motionGraphicsTemplateName(v: string) {
          guardInvalid();
          state.templateName = v;
        },
        get motionGraphicsTemplateControllerCount() {
          guardInvalid();
          return (state.controllers as string[]).length;
        },
        getMotionGraphicsTemplateControllerName: (index: number) => {
          guardInvalid();
          return (state.controllers as string[])[index - 1] ?? "";
        },
        setMotionGraphicsControllerName: (index: number, newName: string) => {
          guardInvalid();
          (state.controllers as string[])[index - 1] = newName;
          (state.renamedLog as Array<{ index: number; name: string }>).push({
            index,
            name: newName,
          });
          return newName;
        },
        layer: (index: number) => (index === 1 ? layer1 : layer2),
        exportAsMotionGraphicsTemplate: (overwrite: boolean, dirPath: string) => {
          (state.exportCalls as Array<{ overwrite: boolean; dirPath: string }>).push({
            overwrite,
            dirPath,
          });
          const ok = options?.exportImpl ? options.exportImpl(overwrite, dirPath, state) : true;
          state.exported = true;
          return ok;
        },
      }),
    );

    function MockFile(this: Record<string, unknown>, rawPath: string) {
      this.fsName = rawPath;
      const parts = rawPath.split(/[\\/]/);
      this.name = parts[parts.length - 1] ?? rawPath;
      const parentFs = rawPath.replace(/[\\/][^\\/]+$/, "");
      const info = files[rawPath] ??
        files[rawPath.replace(/\\/g, "/")] ?? { exists: false, length: 0 };
      this.exists = info.exists;
      this.length = info.length;
      if (info.modified) {
        this.modified = info.modified;
      }
      this.parent = {
        exists: true,
        fsName: parentFs,
        create: () => true,
      };
    }

    const project = {
      file:
        options?.projectFile === undefined
          ? { name: "Show.aep", fsName: "D:\\Projects\\Show.aep" }
          : options.projectFile,
      get dirty() {
        return state.dirty;
      },
      save: () => {
        state.saveCalls = (state.saveCalls as number) + 1;
        state.dirty = false;
      },
      numItems: 1,
      activeItem: comp,
      item: () => comp,
      itemByID: (id: number) => (id === 42 ? comp : null),
    };

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "27.0.0",
        effects: [],
        project,
        beginUndoGroup: (label: string) => (state.undoEvents as string[]).push(`begin:${label}`),
        endUndoGroup: () => (state.undoEvents as string[]).push("end"),
        beginSuppressDialogs: () => (state.suppressEvents as string[]).push("begin"),
        endSuppressDialogs: (alert: boolean) =>
          (state.suppressEvents as string[]).push(`end:${String(alert)}`),
      },
      File: MockFile,
      CompItem,
      TextLayer,
      ShapeLayer,
      AVLayer,
      CameraLayer,
      LightLayer,
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: { NO_VALUE: 6412, TEXT_DOCUMENT: 6424, OneD: 6417 },
    });

    return { vmCtx, state, files, comp };
  }

  it("lists controllers, sets template name, renames controller, and adds properties in reverse order with auto-drill and mediaReplacement", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const { vmCtx, state } = createEgMockEnv({
      initialControllers: ["Existing Control"],
      templateName: "Old Template",
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    // 1. list
    const listRes = JSON.parse(
      dispatch(
        JSON.stringify({ method: AE_METHODS.ESSENTIAL_GRAPHICS, params: { action: "list" } }),
      ),
    ) as { ok: boolean; data: Record<string, unknown> };
    expect(listRes.ok).toBe(true);
    expect(listRes.data).toEqual({
      compName: "Hero Card",
      templateName: "Old Template",
      controllerCount: 1,
      controllers: [{ index: 1, name: "Existing Control" }],
      added: [],
      warnings: [],
    });
    expect(state.undoEvents).toEqual([]);

    // 2. set_template_name rejects unsafe path separators
    const badNameRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: { action: "set_template_name", templateName: "../escape" },
        }),
      ),
    ) as { ok: boolean; error: { code: string } };
    expect(badNameRes.ok).toBe(false);
    expect(badNameRes.error.code).toBe("ERR_INVALID_PARAMS");

    // 3. set_template_name valid
    const setNameRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: { action: "set_template_name", templateName: "Hero Card v2" },
        }),
      ),
    ) as { ok: boolean; data: Record<string, unknown> };
    expect(setNameRes.ok).toBe(true);
    expect(setNameRes.data.templateName).toBe("Hero Card v2");

    // 4. add_properties in reverse order + auto-drill Effect PropertyGroup + mediaReplacement + fallback rename without As
    const addRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: {
            action: "add_properties",
            properties: [
              { layerIndex: 1, propertyPath: ["Text", "Source Text"], controllerName: "Headline" },
              {
                layerIndex: 1,
                propertyPath: ["Effects", "Slider Control"],
                controllerName: "Amount",
              },
              {
                layerIndex: 1,
                propertyPath: ["Text", "Subtitle Text"],
                controllerName: "Subtitle",
              },
              { layerIndex: 2, mediaReplacement: true, controllerName: "Avatar Photo" },
            ],
          },
        }),
      ),
    ) as {
      ok: boolean;
      data: {
        controllers: Array<{ index: number; name: string }>;
        added: string[];
        warnings: string[];
      };
    };
    expect(addRes.ok).toBe(true);
    // Reverse add order -> first item ends up at index 1!
    expect(addRes.data.controllers.map((c) => c.name)).toEqual([
      "Headline",
      "Amount",
      "Subtitle",
      "Avatar Photo",
      "Existing Control",
    ]);
    expect(addRes.data.added).toEqual(
      expect.arrayContaining(["Headline", "Amount", "Subtitle", "Avatar Photo"]),
    );
    expect(addRes.data.added).toHaveLength(4);
    expect(state.addLog).toEqual([
      "media:Avatar Photo",
      "plain:Subtitle Text",
      "as:Slider:Amount",
      "as:Source Text:Headline",
    ]);

    // 5. rename_controller
    const renameRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: { action: "rename_controller", controllerIndex: 2, newName: "Slider Value" },
        }),
      ),
    ) as { ok: boolean; data: { controllers: Array<{ index: number; name: string }> } };
    expect(renameRes.ok).toBe(true);
    expect(renameRes.data.controllers[1]).toEqual({ index: 2, name: "Slider Value" });

    // 6. canAddToMotionGraphicsTemplate=false when already present warns cleanly, when unsupported throws
    const dupRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: {
            action: "add_properties",
            properties: [{ layerIndex: 1, propertyPath: ["Transform", "Existing Control"] }],
          },
        }),
      ),
    ) as { ok: boolean; data: { added: string[]; warnings: string[] } };
    expect(dupRes.ok).toBe(true);
    expect(dupRes.data.added).toEqual([]);
    expect(dupRes.data.warnings.some((w) => /already/i.test(w))).toBe(true);

    const unsupRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: {
            action: "add_properties",
            properties: [{ layerIndex: 1, propertyPath: ["Transform", "Z Rotation"] }],
          },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(unsupRes.ok).toBe(false);
    expect(unsupRes.error.code).toBe("ERR_HOST_EXECUTION");

    // Balanced undo groups (every begin matched by end)
    const begins = (state.undoEvents as string[]).filter((e) => e.startsWith("begin:")).length;
    const ends = (state.undoEvents as string[]).filter((e) => e === "end").length;
    expect(begins).toBeGreaterThan(0);
    expect(ends).toBe(begins);
  });

  it("hardens export_mogrt: rejects unsaved project and 0 controllers, saves dirty project, passes directory not file path, suppresses dialogs in finally, survives Object is invalid, and tolerates AE 27 false-negative return", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // Case A: unsaved project rejected fast
    const unsavedEnv = createEgMockEnv({ initialControllers: ["Title"], projectFile: null });
    vm.runInContext(bundle, unsavedEnv.vmCtx);
    const unsavedRes = JSON.parse(
      (unsavedEnv.vmCtx.__pulseAeDispatch as (p: string) => string)(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "export_mogrt", outputPath: "D:\\Exports\\Card.mogrt" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(unsavedRes.ok).toBe(false);
    expect(unsavedRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(unsavedRes.error.message).toMatch(/saved/i);

    // Case B: 0 controllers rejected fast
    const emptyEgEnv = createEgMockEnv({ initialControllers: [] });
    vm.runInContext(bundle, emptyEgEnv.vmCtx);
    const emptyEgRes = JSON.parse(
      (emptyEgEnv.vmCtx.__pulseAeDispatch as (p: string) => string)(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "export_mogrt", outputPath: "D:\\Exports\\Card.mogrt" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(emptyEgRes.ok).toBe(false);
    expect(emptyEgRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(emptyEgRes.error.message).toMatch(/0 Essential Graphics controllers/i);

    // Case C: dirty project auto-saved, essentialProperties added before export, directory passed,
    // comp invalidated after export ("Object is invalid"), AE 27 false-negative tolerated when fresh file exists
    const filesMap: Record<string, { exists: boolean; length: number; modified?: Date }> = {};
    const okEnv = createEgMockEnv({
      initialControllers: [],
      dirty: true,
      invalidateAfterExport: true,
      files: filesMap,
      exportImpl: (_overwrite, dirPath) => {
        filesMap[`${dirPath}/HeroBanner.mogrt`] = {
          exists: true,
          length: 4096,
          modified: new Date(),
        };
        return false; // simulate AE 27.0 false-negative return
      },
    });
    vm.runInContext(bundle, okEnv.vmCtx);
    const okRes = JSON.parse(
      (okEnv.vmCtx.__pulseAeDispatch as (p: string) => string)(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "export_mogrt",
            outputPath: "D:\\Exports\\IgnoredName.mogrt",
            templateName: "HeroBanner",
            essentialProperties: [
              { layerIndex: 1, propertyPath: ["Text", "Source Text"], controllerName: "Title" },
            ],
            overwrite: true,
          },
        }),
      ),
    ) as { ok: boolean; data: Record<string, unknown> };
    expect(okRes.ok).toBe(true);
    expect(okEnv.state.saveCalls).toBe(1);
    expect(okEnv.state.templateName).toBe("HeroBanner");
    expect(okEnv.state.exportCalls).toEqual([{ overwrite: true, dirPath: "D:\\Exports" }]);
    expect(okEnv.state.suppressEvents).toEqual(["begin", "end:false"]);
    // Undo group for add_properties was closed cleanly before export ran
    expect(okEnv.state.undoEvents).toEqual(["begin:Pulse: ae.essential_graphics", "end"]);
    expect(okRes.data).toMatchObject({
      compName: "Hero Card",
      templateName: "HeroBanner",
      outputPath: "D:\\Exports/HeroBanner.mogrt",
      width: 1920,
      height: 1080,
      fps: 30,
      durationSec: 6,
      exported: true,
    });
    expect((okRes.data.warnings as string[]).some((w) => /false/i.test(w))).toBe(true);

    // Case D: throwing inside export still calls endSuppressDialogs(false)
    const throwEnv = createEgMockEnv({
      initialControllers: ["Title"],
      exportImpl: () => {
        throw new Error("AE export crash");
      },
    });
    vm.runInContext(bundle, throwEnv.vmCtx);
    const throwRes = JSON.parse(
      (throwEnv.vmCtx.__pulseAeDispatch as (p: string) => string)(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "export_mogrt", outputPath: "D:\\Exports\\Crash.mogrt" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(throwRes.ok).toBe(false);
    expect(throwRes.error.message).toContain("AE export crash");
    expect(throwEnv.state.suppressEvents).toEqual(["begin", "end:false"]);
  });

  it("saves project after setting motionGraphicsTemplateName marks it dirty and uses unencoded fsName over percent-encoded File.name", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const callOrder: string[] = [];
    const filesMap: Record<string, { exists: boolean; length: number; modified?: Date }> = {
      "D:\\Exports/Lower Third.mogrt": { exists: true, length: 2048, modified: new Date() },
    };

    const env = createEgMockEnv({
      initialControllers: ["Title"],
      dirty: false,
      files: filesMap,
      exportImpl: () => {
        callOrder.push(`export:dirty=${String(env.state.dirty)}`);
        return true;
      },
    });

    // Replace comp motionGraphicsTemplateName setter to simulate real AE marking project dirty on mutation
    const origSetDesc = Object.getOwnPropertyDescriptor(env.comp, "motionGraphicsTemplateName");
    Object.defineProperty(env.comp, "motionGraphicsTemplateName", {
      configurable: true,
      get: origSetDesc?.get,
      set(v: string) {
        callOrder.push(`setTemplateName:${v}`);
        origSetDesc?.set?.call(this, v);
        env.state.dirty = true;
      },
    });

    const project = (env.vmCtx.app as { project: { save: () => void } }).project;
    const origSave = project.save;
    project.save = () => {
      callOrder.push("save");
      origSave();
    };

    // Simulate ExtendScript File.name percent-encoding spaces while fsName stays unencoded
    function EncodedMockFile(this: Record<string, unknown>, rawPath: string) {
      this.fsName = rawPath;
      const parts = rawPath.split(/[\\/]/);
      const rawBase = parts[parts.length - 1] ?? rawPath;
      this.name = encodeURIComponent(rawBase);
      const parentFs = rawPath.replace(/[\\/][^\\/]+$/, "");
      const info = filesMap[rawPath] ??
        filesMap[rawPath.replace(/\\/g, "/")] ?? { exists: false, length: 0 };
      this.exists = info.exists;
      this.length = info.length;
      if (info.modified) {
        this.modified = info.modified;
      }
      this.parent = {
        exists: true,
        fsName: parentFs,
        create: () => true,
      };
    }
    env.vmCtx.File = EncodedMockFile;

    vm.runInContext(bundle, env.vmCtx);
    const res = JSON.parse(
      (env.vmCtx.__pulseAeDispatch as (p: string) => string)(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "export_mogrt", outputPath: "D:\\Exports\\Lower Third.mogrt" },
        }),
      ),
    ) as { ok: boolean; data: Record<string, unknown> };

    expect(res.ok).toBe(true);
    expect(res.data.templateName).toBe("Lower Third");
    expect(res.data.outputPath).toBe("D:\\Exports/Lower Third.mogrt");
    expect(env.state.saveCalls).toBe(1);
    expect(callOrder).toEqual(["setTemplateName:Lower Third", "save", "export:dirty=false"]);

    // Verify compiled ES3 bundle avoids left-associative chained ternaries around rawBase
    const rawBaseLines = bundle.split("\n").filter((line) => line.includes("rawBase"));
    expect(rawBaseLines.length).toBeGreaterThan(0);
    for (const line of rawBaseLines) {
      expect(line).not.toMatch(/\?[^;:\n]*:[^;:\n]*\?/);
    }
  });

  it("rejects ae.render_overlay inside ae.batch_execute and allows ae.essential_graphics without nested undo groups", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const { vmCtx, state } = createEgMockEnv({ initialControllers: [] });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const bannedRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.BATCH_EXECUTE,
          params: {
            steps: [
              {
                method: AE_METHODS.RENDER_OVERLAY,
                params: { mode: "export_mogrt", outputPath: "D:\\Exports\\Bad.mogrt" },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(bannedRes.ok).toBe(false);
    expect(bannedRes.error.code).toBe("ERR_INVALID_PARAMS");
    expect(bannedRes.error.message).toContain("ae.render_overlay");

    const egBatchRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.BATCH_EXECUTE,
          params: {
            undoGroupName: "Pulse: EG Batch",
            steps: [
              {
                method: AE_METHODS.ESSENTIAL_GRAPHICS,
                params: { action: "set_template_name", templateName: "BatchTpl" },
              },
              {
                method: AE_METHODS.ESSENTIAL_GRAPHICS,
                params: {
                  action: "add_properties",
                  properties: [{ layerIndex: 1, propertyPath: ["Transform", "Opacity"] }],
                },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: { ok: boolean; completedSteps: number } };
    expect(egBatchRes.ok).toBe(true);
    expect(egBatchRes.data.ok).toBe(true);
    expect(egBatchRes.data.completedSteps).toBe(2);
    expect(state.undoEvents).toEqual(["begin:Pulse: EG Batch", "end"]);
  });

  it("does not rename controller #1 when mediaReplacement fallback returns true without adding a controller", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createEgMockEnv({ initialControllers: ["Existing Control"] });
    const mediaLayer = (env.comp.layer as (index: number) => Record<string, unknown>)(2);
    delete mediaLayer.addToMotionGraphicsTemplateAs;
    mediaLayer.addToMotionGraphicsTemplate = () => {
      (env.state.addLog as string[]).push("media-fallback:noop");
      return true;
    };

    vm.runInContext(bundle, env.vmCtx);
    const dispatch = env.vmCtx.__pulseAeDispatch as (payload: string) => string;

    const noopRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: {
            action: "add_properties",
            properties: [{ layerIndex: 2, mediaReplacement: true, controllerName: "Avatar Photo" }],
          },
        }),
      ),
    ) as {
      ok: boolean;
      data: {
        controllerCount: number;
        controllers: Array<{ index: number; name: string }>;
        added: string[];
      };
    };
    expect(noopRes.ok).toBe(true);
    expect(noopRes.data.controllerCount).toBe(1);
    expect(noopRes.data.controllers).toEqual([{ index: 1, name: "Existing Control" }]);
    expect(noopRes.data.added).toEqual([]);
    expect(env.state.renamedLog).toEqual([]);

    // Confirm the fallback still renames controller #1 when a new controller is actually added
    mediaLayer.addToMotionGraphicsTemplate = () => {
      (env.state.addLog as string[]).push("media-fallback:added");
      (env.state.controllers as string[]).unshift("Avatar");
      return true;
    };
    const addedRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.ESSENTIAL_GRAPHICS,
          params: {
            action: "add_properties",
            properties: [{ layerIndex: 2, mediaReplacement: true, controllerName: "Avatar Photo" }],
          },
        }),
      ),
    ) as {
      ok: boolean;
      data: {
        controllerCount: number;
        controllers: Array<{ index: number; name: string }>;
        added: string[];
      };
    };
    expect(addedRes.ok).toBe(true);
    expect(addedRes.data.controllerCount).toBe(2);
    expect(addedRes.data.controllers).toEqual([
      { index: 1, name: "Avatar Photo" },
      { index: 2, name: "Existing Control" },
    ]);
    expect(addedRes.data.added).toEqual(["Avatar Photo"]);
    expect(env.state.renamedLog).toEqual([{ index: 1, name: "Avatar Photo" }]);
  });

  it("classifies ae.essential_graphics dynamically in resolveAeMethodTier (list/undefined -> read, else mutate)", () => {
    expect(resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS, {})).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "list" })).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "add_properties" })).toBe(
      "mutate",
    );
    expect(
      resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "rename_controller" }),
    ).toBe("mutate");
    expect(
      resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "set_template_name" }),
    ).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "$s1.action" })).toBe(
      "mutate",
    );
  });
});

describe("AE host DOM, audio switch, and introspection hardening", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  function createHardeningVm(options: {
    comp: Record<string, unknown>;
    project?: Record<string, unknown>;
    appOverrides?: Record<string, unknown>;
  }) {
    function CompItem() {}
    function AVLayer() {}
    function TextLayer() {}
    function ShapeLayer() {}
    function CameraLayer() {}
    function LightLayer() {}

    Object.setPrototypeOf(options.comp, CompItem.prototype);

    const project = options.project ?? {
      file: { name: "Hardening.aep", fsName: "D:\\Projects\\Hardening.aep" },
      numItems: 1,
      activeItem: options.comp,
      item: (idx: number) => (idx === 1 ? options.comp : null),
      itemByID: (id: number) => (id === (options.comp.id as number) ? options.comp : null),
    };

    const appObj: Record<string, unknown> = {
      version: "26.5.0",
      effects: [],
      project,
      beginUndoGroup: () => undefined,
      endUndoGroup: () => undefined,
      executeCommand: () => undefined,
      ...(options.appOverrides ?? {}),
    };

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: appObj,
      CompItem,
      AVLayer,
      TextLayer,
      ShapeLayer,
      CameraLayer,
      LightLayer,
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: {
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
      },
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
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

    return { vmCtx, appObj, CompItem, AVLayer, TextLayer, ShapeLayer };
  }

  it("toggles audioEnabled independently of enabled, refuses audioEnabled:true when hasAudio is false, and summarizes audioEnabled/hasAudio/hasVideo", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const avLayer: Record<string, unknown> = {
      index: 1,
      name: "Clip With Audio",
      enabled: true,
      audioEnabled: true,
      hasAudio: true,
      hasVideo: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      numProperties: 0,
      property: () => null,
    };
    const silentLayer: Record<string, unknown> = {
      index: 2,
      name: "Video Only Clip",
      enabled: true,
      audioEnabled: false,
      hasAudio: false,
      hasVideo: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      numProperties: 0,
      property: () => null,
    };
    const comp = {
      id: 1,
      name: "Audio Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 2,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: (idx: number) => (idx === 1 ? avLayer : silentLayer),
    };

    const { vmCtx, AVLayer } = createHardeningVm({ comp });
    Object.setPrototypeOf(avLayer, AVLayer.prototype);
    Object.setPrototypeOf(silentLayer, AVLayer.prototype);
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const muteRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 1, audioEnabled: false },
        }),
      ),
    ) as { ok: boolean; data: { layer: Record<string, unknown>; updatedFields: string[] } };
    expect(muteRes.ok).toBe(true);
    expect(avLayer.audioEnabled).toBe(false);
    expect(avLayer.enabled).toBe(true);
    expect(muteRes.data.updatedFields).toEqual(["audioEnabled"]);
    expect(muteRes.data.layer).toMatchObject({
      audioEnabled: false,
      hasAudio: true,
      hasVideo: true,
    });

    const hideVideoRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 1, enabled: false },
        }),
      ),
    ) as { ok: boolean; data: { layer: Record<string, unknown>; updatedFields: string[] } };
    expect(hideVideoRes.ok).toBe(true);
    expect(avLayer.enabled).toBe(false);
    expect(avLayer.audioEnabled).toBe(false);
    expect(hideVideoRes.data.updatedFields).toEqual(["enabled"]);

    const detailRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_COMP_DETAIL, params: { compId: 1 } })),
    ) as { ok: boolean; data: { layers: Array<Record<string, unknown>> } };
    expect(detailRes.ok).toBe(true);
    expect(detailRes.data.layers[0]).toMatchObject({
      audioEnabled: false,
      hasAudio: true,
      hasVideo: true,
    });
    expect(detailRes.data.layers[1]).toMatchObject({
      audioEnabled: false,
      hasAudio: false,
      hasVideo: true,
    });

    const refuseAudioRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 2, audioEnabled: true },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(refuseAudioRes.ok).toBe(false);
    expect(refuseAudioRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(refuseAudioRes.error.message).toMatch(/hasAudio is false/i);
    expect(silentLayer.audioEnabled).toBe(false);
  });

  it("resolves ADBE Audio Levels and ADBE Time Remap shortcuts when layer.property returns null", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const setValues: Record<string, unknown> = {};
    const makeLeaf = (key: string): Record<string, unknown> => ({
      name: key,
      matchName: key,
      propertyIndex: 1,
      propertyType: 6212,
      propertyValueType: 6416,
      numKeys: 0,
      expressionEnabled: false,
      expression: "",
      setValue: (val: unknown) => {
        setValues[key] = val;
      },
      setValueAtTime: () => undefined,
      nearestKeyIndex: () => 1,
    });

    const layerWithDirectProps = {
      index: 1,
      name: "Direct Audio",
      audioLevels: makeLeaf("directAudioLevels"),
      timeRemap: makeLeaf("directTimeRemap"),
      property: () => null,
    };
    const layerWithAudioGroup = {
      index: 2,
      name: "Grouped Audio",
      property: (name: string) =>
        name === "ADBE Audio Group"
          ? {
              name: "Audio",
              matchName: "ADBE Audio Group",
              propertyType: 6214,
              property: (sub: string) =>
                sub === "ADBE Audio Levels" ? makeLeaf("groupedAudioLevels") : null,
            }
          : null,
    };
    const comp = {
      id: 1,
      name: "Audio Props",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 2,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: (idx: number) => (idx === 1 ? layerWithDirectProps : layerWithAudioGroup),
    };

    const { vmCtx } = createHardeningVm({ comp });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const r1 = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: { layerIndex: 1, propertyPath: ["ADBE Audio Levels"], value: [-6, -6] },
        }),
      ),
    ) as { ok: boolean };
    expect(r1.ok).toBe(true);
    expect(setValues.directAudioLevels).toEqual([-6, -6]);

    const r2 = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: { layerIndex: 2, propertyPath: ["Audio Levels"], value: [-12, -12] },
        }),
      ),
    ) as { ok: boolean };
    expect(r2.ok).toBe(true);
    expect(setValues.groupedAudioLevels).toEqual([-12, -12]);

    const r3 = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: { layerIndex: 1, propertyPath: ["ADBE Time Remap"], value: 1.5 },
        }),
      ),
    ) as { ok: boolean };
    expect(r3.ok).toBe(true);
    expect(setValues.directTimeRemap).toBe(1.5);
  });

  it("elides ADBE Vector Materials Group by default in get_layer_properties and includes it when includeVectorMaterials is true", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const matLeaf = {
      name: "Specular Intensity",
      matchName: "ADBE Vector Material Specular",
      propertyType: 6212,
      propertyValueType: 6417,
      value: 50,
      numKeys: 0,
      expressionEnabled: false,
    };
    const materialsGroup = {
      name: "Material Options",
      matchName: "ADBE Vector Materials Group",
      propertyType: 6214,
      numProperties: 1,
      property: (idx: number) => (idx === 1 ? matLeaf : null),
    };
    const rectGroup = {
      name: "Rectangle Path 1",
      matchName: "ADBE Vector Shape - Rect",
      propertyType: 6214,
      numProperties: 0,
      property: () => null,
    };
    const vectorGroup = {
      name: "Group 1",
      matchName: "ADBE Vector Group",
      propertyType: 6214,
      numProperties: 2,
      property: (idx: number) => (idx === 1 ? rectGroup : materialsGroup),
    };
    const shapeLayer = {
      index: 1,
      name: "Card Shape",
      numProperties: 2,
      property: (idx: number) => (idx === 1 ? vectorGroup : materialsGroup),
    };
    const comp = {
      id: 1,
      name: "Shape Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: () => shapeLayer,
    };

    const { vmCtx, ShapeLayer } = createHardeningVm({ comp });
    Object.setPrototypeOf(shapeLayer, ShapeLayer.prototype);
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const defaultRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.GET_LAYER_PROPERTIES,
          params: { layerIndex: 1, maxDepth: 4 },
        }),
      ),
    ) as {
      ok: boolean;
      data: { properties: Array<{ matchName: string; children?: Array<{ matchName: string }> }> };
    };
    expect(defaultRes.ok).toBe(true);
    expect(defaultRes.data.properties.map((p) => p.matchName)).toEqual(["ADBE Vector Group"]);
    expect(defaultRes.data.properties[0]?.children?.map((p) => p.matchName)).toEqual([
      "ADBE Vector Shape - Rect",
    ]);

    const includedRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.GET_LAYER_PROPERTIES,
          params: { layerIndex: 1, maxDepth: 4, includeVectorMaterials: true },
        }),
      ),
    ) as {
      ok: boolean;
      data: { properties: Array<{ matchName: string; children?: Array<{ matchName: string }> }> };
    };
    expect(includedRes.ok).toBe(true);
    expect(includedRes.data.properties.map((p) => p.matchName)).toEqual([
      "ADBE Vector Group",
      "ADBE Vector Materials Group",
    ]);
    expect(includedRes.data.properties[0]?.children?.map((p) => p.matchName)).toEqual([
      "ADBE Vector Shape - Rect",
      "ADBE Vector Materials Group",
    ]);
  });

  it("handles corrupt project slots, throwing itemByID, null selectedLayers, and throwing layer.parent in get_live_context and summarizeLayer", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const flakyLayer: Record<string, unknown> = {
      index: 1,
      name: "Flaky Layer",
      enabled: true,
      inPoint: 0,
      outPoint: 4,
      startTime: 0,
      get parent() {
        throw new Error("Object is invalid");
      },
      numProperties: 0,
      property: () => null,
    };
    const comp = {
      id: 1,
      name: "Saved Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 1.5,
      get workAreaStart() {
        throw new Error("workAreaStart unavailable");
      },
      get workAreaDuration() {
        throw new Error("workAreaDuration unavailable");
      },
      numLayers: 1,
      selectedLayers: [null, flakyLayer, undefined],
      resolutionFactor: [1, 1],
      layer: () => flakyLayer,
    };
    const project = {
      get file() {
        throw new Error("stale file handle");
      },
      numItems: 3,
      activeItem: null,
      itemByID: () => {
        throw new Error("deleted id slot");
      },
      item: (idx: number) => {
        if (idx === 1) {
          throw new Error("corrupt slot 1");
        }
        if (idx === 2) {
          return null;
        }
        return comp;
      },
    };

    const { vmCtx, AVLayer } = createHardeningVm({ comp, project });
    Object.setPrototypeOf(flakyLayer, AVLayer.prototype);
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const liveRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_LIVE_CONTEXT, params: { compId: 1 } })),
    ) as { ok: boolean; data: Record<string, unknown> };
    expect(liveRes.ok).toBe(true);
    expect(liveRes.data).toMatchObject({
      hasActiveComp: true,
      projectPath: null,
      playheadSec: 1.5,
      workAreaStartSec: null,
      workAreaDurationSec: null,
      selectedLayers: [{ index: 1, name: "Flaky Layer", layerType: "av" }],
    });

    const detailRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_COMP_DETAIL, params: { compId: 1 } })),
    ) as { ok: boolean; data: { layers: Array<Record<string, unknown>> } };
    expect(detailRes.ok).toBe(true);
    expect(detailRes.data.layers[0]?.parentIndex).toBeNull();
  });

  it("suppresses dialogs globally with balanced nesting, restores previous app.onError in finally, and captures AE warnings", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const suppressEvents: string[] = [];
    const origOnError = () => undefined;
    const comp = {
      id: 1,
      name: "Dialog Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: () => ({
        index: 1,
        name: "Layer 1",
        property: () => {
          const currentHandler = (appObj.onError as ((err: unknown) => void) | null) ?? null;
          currentHandler?.("Font substitution warning");
          throw new Error("Boom during handler");
        },
      }),
    };

    const { vmCtx, appObj } = createHardeningVm({
      comp,
      appOverrides: {
        onError: origOnError,
        beginSuppressDialogs: () => suppressEvents.push("begin"),
        endSuppressDialogs: (alert: boolean) => suppressEvents.push(`end:${String(alert)}`),
      },
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const errRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: { layerIndex: 1, matchName: "ADBE Glo2" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string }; warnings?: string[] };
    expect(errRes.ok).toBe(false);
    expect(errRes.error.message).toBe("Boom during handler");
    expect(errRes.warnings).toEqual(["Font substitution warning"]);
    expect(suppressEvents).toEqual(["begin", "end:false"]);
    expect(appObj.onError).toBe(origOnError);
  });

  it("restores unset app.onError to null (never undefined) and caps captured warnings at 50", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    let currentOnError: ((err: unknown) => void) | null | undefined = undefined;
    const assignedValues: Array<string> = [];
    const comp = {
      id: 1,
      name: "Strict onError Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: () => ({
        index: 1,
        name: "Layer 1",
        enabled: true,
        inPoint: 0,
        outPoint: 5,
        startTime: 0,
        parent: null,
        numProperties: 0,
        property: () => {
          for (let i = 0; i < 60; i += 1) {
            currentOnError?.(`Warning ${i}`);
          }
          return null;
        },
      }),
    };

    const { vmCtx, appObj } = createHardeningVm({ comp });
    Object.defineProperty(appObj, "onError", {
      configurable: true,
      enumerable: true,
      get: () => currentOnError,
      set: (val: unknown) => {
        if (val !== null && typeof val !== "function") {
          throw new Error("app.onError rejects non-function/non-null assignment");
        }
        assignedValues.push(val === null ? "null" : "function");
        currentOnError = val as ((err: unknown) => void) | null;
      },
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const res = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_COMP_DETAIL, params: { compId: 1 } })),
    ) as { ok: boolean; warnings?: string[] };
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(50);
    expect(res.warnings?.[0]).toBe("Warning 0");
    expect(res.warnings?.[49]).toBe("Warning 49");
    expect(currentOnError).toBeNull();
    expect(assignedValues).toEqual(["function", "null"]);
  });

  it("contains zero chained ternaries in modified host TS files and compiled pulse-ae-host.jsx", async () => {
    const filesToCheck = [
      path.join(pluginRoot, "host", "src", "entry.ts"),
      path.join(pluginRoot, "host", "src", "introspect.ts"),
      path.join(pluginRoot, "host", "src", "mutate.ts"),
      path.join(pluginRoot, "host", "src", "pro-motion.ts"),
      path.join(pluginRoot, "host", "src", "vision.ts"),
      hostBundlePath,
    ];
    for (const filePath of filesToCheck) {
      const stripped = stripCommentsAndStrings(await fs.readFile(filePath, "utf8"));
      expect(stripped, `${path.basename(filePath)} must not contain chained ternaries`).not.toMatch(
        /\?(?!:)[^;{},]*:[^;{},]*\?(?!:)[^;{},]*:/,
      );
    }
  });
});

describe("Task 1.5: AE Typography, TextAnimator, Expression, Keyframe & Matte Fixes", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  const PropertyType = { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 };
  const PropertyValueType = {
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
  const TrackMatteType = {
    NO_TRACK_MATTE: 5012,
    ALPHA: 5013,
    ALPHA_INVERTED: 5014,
    LUMA: 5015,
    LUMA_INVERTED: 5016,
  };
  const ParagraphJustification = {
    LEFT_JUSTIFY: 7413,
    RIGHT_JUSTIFY: 7414,
    CENTER_JUSTIFY: 7415,
    FULL_JUSTIFY_LASTLINE_LEFT: 7416,
    FULL_JUSTIFY_LASTLINE_RIGHT: 7417,
    FULL_JUSTIFY_LASTLINE_CENTER: 7418,
    FULL_JUSTIFY_LASTLINE_FULL: 7419,
  };

  function makeVm(options: {
    comp: Record<string, unknown>;
    effects?: Array<Record<string, unknown>>;
    easeLog?: Array<{ speed: number; influence: number }>;
    trackMatteTypeEnum?: Record<string, number>;
  }) {
    function CompItem() {}
    function AVLayer() {}
    function TextLayer() {}
    function ShapeLayer() {}
    function CameraLayer() {}
    function LightLayer() {}
    function Shape(this: Record<string, unknown>) {
      this.vertices = [];
      this.inTangents = [];
      this.outTangents = [];
      this.closed = true;
    }

    Object.setPrototypeOf(options.comp, CompItem.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "26.3.0",
        effects: options.effects ?? [],
        beginUndoGroup: () => undefined,
        endUndoGroup: () => undefined,
        executeCommand: () => undefined,
        project: {
          file: { name: "Task15.aep", fsName: "D:\\Projects\\Task15.aep" },
          numItems: 1,
          activeItem: options.comp,
          item: (idx: number) => (idx === 1 ? options.comp : null),
          itemByID: (id: number) => (id === (options.comp.id as number) ? options.comp : null),
        },
      },
      CompItem,
      AVLayer,
      TextLayer,
      ShapeLayer,
      CameraLayer,
      LightLayer,
      Shape,
      PropertyType,
      PropertyValueType,
      TrackMatteType: options.trackMatteTypeEnum ?? TrackMatteType,
      ParagraphJustification,
      MaskMode: {
        NONE: 0,
        ADD: 1,
        SUBTRACT: 2,
        INTERSECT: 3,
        LIGHTEN: 4,
        DARKEN: 5,
        DIFFERENCE: 6,
      },
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
      },
      KeyframeEase: function KeyframeEase(
        this: { speed: number; influence: number },
        speed: number,
        influence: number,
      ) {
        this.speed = speed;
        this.influence = influence;
        options.easeLog?.push({ speed, influence });
      },
    });

    return { vmCtx, TextLayer, ShapeLayer, AVLayer };
  }

  function makeTrackedProp(
    name: string,
    matchName: string,
    initialValue: unknown,
    valueType: number = PropertyValueType.OneD,
  ) {
    const writes: unknown[] = [];
    const keyframes: Array<{ time: number; value: unknown }> = [];
    const eases: Array<{
      keyIndex: number;
      inEase: Array<{ speed: number; influence: number }>;
      outEase: Array<{ speed: number; influence: number }>;
    }> = [];
    const prop: Record<string, unknown> = {
      name,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyType.PROPERTY,
      propertyValueType: valueType,
      value: initialValue,
      get numKeys() {
        return keyframes.length;
      },
      expression: "",
      expressionEnabled: false,
      expressionError: "",
      setValue: (val: unknown) => {
        prop.value = val;
        writes.push(val);
      },
      setValueAtTime: (time: number, val: unknown) => {
        const existingIdx = keyframes.findIndex((k) => k.time === time);
        if (existingIdx >= 0) {
          keyframes[existingIdx] = { time, value: val };
        } else {
          keyframes.push({ time, value: val });
        }
        prop.value = val;
      },
      nearestKeyIndex: (time: number) => {
        let bestIdx = 1;
        let bestDist = Infinity;
        for (let i = 0; i < keyframes.length; i += 1) {
          const dist = Math.abs(keyframes[i]!.time - time);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i + 1;
          }
        }
        return bestIdx;
      },
      setTemporalEaseAtKey: (
        keyIndex: number,
        inEase: Array<{ speed: number; influence: number }>,
        outEase: Array<{ speed: number; influence: number }>,
      ) => {
        eases.push({ keyIndex, inEase, outEase });
      },
    };
    return { prop, writes, keyframes, eases };
  }

  function makeGroupNode(
    name: string,
    matchName: string,
    children: Array<Record<string, unknown>> = [],
    onAdd?: (mn: string) => Record<string, unknown>,
  ) {
    const group: Record<string, unknown> = {
      name,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyType.NAMED_GROUP,
      children,
      get numProperties() {
        return children.length;
      },
      property: (key: string | number) => {
        if (typeof key === "number") {
          return children[key - 1] ?? null;
        }
        return children.find((c) => c.name === key || c.matchName === key) ?? null;
      },
      addProperty: (mn: string) => {
        if (!onAdd) {
          throw new Error(`Unexpected addProperty: ${mn}`);
        }
        const child = onAdd(mn);
        children.push(child);
        child.propertyIndex = children.length;
        child.remove = () => {
          const idx = children.indexOf(child);
          if (idx >= 0) {
            children.splice(idx, 1);
          }
        };
        return child;
      },
    };
    children.forEach((c, idx) => {
      c.propertyIndex = idx + 1;
    });
    return group;
  }

  it("ae.text_animate uses Ramp Up + Percent Offset (-100 -> +100) in percentage mode, Index properties only in index mode, selector hierarchy rules, and rolls back on failure", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const easeLog: Array<{ speed: number; influence: number }> = [];

    const createTextLayerHarness = (options?: {
      text?: string;
      failOnProp?: string;
      directSelectorProps?: boolean;
    }) => {
      const tracked: Record<string, ReturnType<typeof makeTrackedProp>> = {};
      const animatorsChildren: Array<Record<string, unknown>> = [];
      let removedAnimators = 0;

      const animators = makeGroupNode("Animators", "ADBE Text Animators", animatorsChildren, () => {
        const animProps = makeGroupNode("Properties", "ADBE Text Animator Properties", [], (mn) => {
          if (options?.failOnProp === mn) {
            throw new Error(`boom adding ${mn}`);
          }
          const t = makeTrackedProp(mn, mn, 0);
          tracked[`animProp:${mn}`] = t;
          return t.prop;
        });
        const selectors = makeGroupNode("Selectors", "ADBE Text Selectors", [], (selMn) => {
          if (selMn === "ADBE Text Selector") {
            const pStart = makeTrackedProp("Start", "ADBE Text Percent Start", 10);
            const pEnd = makeTrackedProp("End", "ADBE Text Percent End", 50);
            const pOffset = makeTrackedProp("Offset", "ADBE Text Percent Offset", 0);
            const iStart = makeTrackedProp("Start", "ADBE Text Index Start", 1);
            const iEnd = makeTrackedProp("End", "ADBE Text Index End", 2);
            const iOffset = makeTrackedProp("Offset", "ADBE Text Index Offset", 0);
            const units = makeTrackedProp("Units", "ADBE Text Range Units", 1);
            const basedOn = makeTrackedProp("Based On", "ADBE Text Range Type2", 1);
            const shape = makeTrackedProp("Shape", "ADBE Text Range Shape", 1);
            const mode = makeTrackedProp("Mode", "ADBE Text Selector Mode", 1);
            const easeLow = makeTrackedProp("Ease Low", "ADBE Text Levels Min Ease", 0);
            tracked["range:percentStart"] = pStart;
            tracked["range:percentEnd"] = pEnd;
            tracked["range:percentOffset"] = pOffset;
            tracked["range:indexStart"] = iStart;
            tracked["range:indexEnd"] = iEnd;
            tracked["range:indexOffset"] = iOffset;
            tracked["range:units"] = units;
            tracked["range:basedOn"] = basedOn;
            tracked["range:shape"] = shape;
            tracked["range:mode"] = mode;
            tracked["range:easeLow"] = easeLow;
            const adv = makeGroupNode("Advanced", "ADBE Text Range Advanced", [
              units.prop,
              basedOn.prop,
              shape.prop,
              mode.prop,
              easeLow.prop,
            ]);
            return makeGroupNode("Range Selector 1", selMn, [
              pStart.prop,
              pEnd.prop,
              pOffset.prop,
              iStart.prop,
              iEnd.prop,
              iOffset.prop,
              adv,
            ]);
          }
          const directBasedOn = makeTrackedProp("Based On", "ADBE Text Range Type2", 1);
          const directMode = makeTrackedProp("Mode", "ADBE Text Selector Mode", 1);
          const advBasedOn = makeTrackedProp("Based On", "ADBE Text Range Type2", 1);
          const advMode = makeTrackedProp("Mode", "ADBE Text Selector Mode", 1);
          const keyPrefix = selMn === "ADBE Text Wiggly Selector" ? "wiggly" : "expr";
          tracked[`${keyPrefix}:directBasedOn`] = directBasedOn;
          tracked[`${keyPrefix}:directMode`] = directMode;
          tracked[`${keyPrefix}:advBasedOn`] = advBasedOn;
          tracked[`${keyPrefix}:advMode`] = advMode;
          const adv = makeGroupNode("Advanced", "ADBE Text Range Advanced", [
            advBasedOn.prop,
            advMode.prop,
          ]);
          const children: Array<Record<string, unknown>> = [adv];
          if (options?.directSelectorProps !== false) {
            children.unshift(directBasedOn.prop, directMode.prop);
          }
          if (selMn === "ADBE Text Expressible Selector") {
            const amt = makeTrackedProp(
              "Amount",
              "ADBE Text Expressible Amount",
              [100, 100, 100],
              PropertyValueType.ThreeD,
            );
            tracked["expr:amount"] = amt;
            children.push(amt.prop);
          }
          return makeGroupNode(selMn, selMn, children);
        });
        const anim = makeGroupNode("Animator 1", "ADBE Text Animator", [animProps, selectors]);
        return anim;
      });

      const origAdd = animators.addProperty as (mn: string) => Record<string, unknown>;
      animators.addProperty = (mn: string) => {
        const anim = origAdd(mn);
        const origRemove = anim.remove as () => void;
        anim.remove = () => {
          removedAnimators += 1;
          origRemove();
        };
        return anim;
      };

      const docProp = makeTrackedProp(
        "Source Text",
        "ADBE Text Document",
        { text: options?.text ?? "Hello world test" },
        PropertyValueType.TEXT_DOCUMENT,
      );
      const textGroup = makeGroupNode("Text", "ADBE Text Properties", [docProp.prop, animators]);
      const layer: Record<string, unknown> = {
        index: 1,
        name: "Title",
        enabled: true,
        inPoint: 0,
        outPoint: 5,
        startTime: 0,
        parent: null,
        numProperties: 1,
        property: (id: string | number) => (id === "ADBE Text Properties" ? textGroup : null),
      };
      const comp = {
        id: 1,
        name: "TextComp",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 5,
        pixelAspect: 1,
        time: 0,
        numLayers: 1,
        selectedLayers: [],
        resolutionFactor: [1, 1],
        layer: () => layer,
      };
      const { vmCtx, TextLayer } = makeVm({ comp, easeLog });
      Object.setPrototypeOf(layer, TextLayer.prototype);
      vm.runInContext(bundle, vmCtx);
      const dispatch = vmCtx.__pulseAeDispatch as (p: string) => string;
      return { dispatch, tracked, animators, getRemovedCount: () => removedAnimators };
    };

    // 1. Percentage mode (default)
    const pct = createTextLayerHarness({ text: "Hello world test" });
    const pctRes = JSON.parse(
      pct.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: {
            layerIndex: 1,
            preset: "fade_up",
            basedOn: "words",
            mode: "subtract",
            startTime: 0.2,
            duration: 0.6,
          },
        }),
      ),
    ) as { ok: boolean };
    expect(pctRes.ok).toBe(true);
    expect(pct.tracked["range:units"]!.prop.value).toBe(1);
    expect(pct.tracked["range:percentStart"]!.prop.value).toBe(0);
    expect(pct.tracked["range:percentStart"]!.keyframes).toEqual([]);
    expect(pct.tracked["range:percentEnd"]!.prop.value).toBe(100);
    expect(pct.tracked["range:shape"]!.prop.value).toBe(2);
    expect(pct.tracked["range:basedOn"]!.prop.value).toBe(3);
    expect(pct.tracked["range:mode"]!.prop.value).toBe(2);
    expect(pct.tracked["range:percentOffset"]!.keyframes).toEqual([
      { time: 0.2, value: -100 },
      { time: 0.8, value: 100 },
    ]);
    expect(pct.tracked["range:percentOffset"]!.eases).toHaveLength(2);
    expect(pct.tracked["range:indexStart"]!.writes).toEqual([]);
    expect(pct.tracked["range:indexEnd"]!.writes).toEqual([]);
    expect(pct.tracked["range:indexOffset"]!.keyframes).toEqual([]);

    // 2. Index mode (units: "index")
    const idx = createTextLayerHarness({ text: "Hello world test" });
    const idxRes = JSON.parse(
      idx.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: {
            layerIndex: 1,
            preset: "fade_up",
            basedOn: "words",
            units: "index",
            startTime: 0,
            duration: 0.5,
          },
        }),
      ),
    ) as { ok: boolean };
    expect(idxRes.ok).toBe(true);
    expect(idx.tracked["range:units"]!.prop.value).toBe(2);
    expect(idx.tracked["range:shape"]!.prop.value).toBe(2);
    expect(idx.tracked["range:indexStart"]!.prop.value).toBe(0);
    expect(idx.tracked["range:indexEnd"]!.prop.value).toBe(3);
    expect(idx.tracked["range:indexOffset"]!.keyframes).toEqual([
      { time: 0, value: -3 },
      { time: 0.5, value: 3 },
    ]);
    expect(idx.tracked["range:percentStart"]!.writes).toEqual([]);
    expect(idx.tracked["range:percentEnd"]!.writes).toEqual([]);
    expect(idx.tracked["range:percentOffset"]!.keyframes).toEqual([]);

    // 2b. Index mode fallback when text is empty
    const idxEmpty = createTextLayerHarness({ text: "" });
    const idxEmptyRes = JSON.parse(
      idxEmpty.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: { layerIndex: 1, units: "index", startTime: 0, duration: 0.5 },
        }),
      ),
    ) as { ok: boolean };
    expect(idxEmptyRes.ok).toBe(true);
    expect(idxEmpty.tracked["range:indexEnd"]!.prop.value).toBe(100);
    expect(idxEmpty.tracked["range:indexOffset"]!.keyframes).toEqual([
      { time: 0, value: -100 },
      { time: 0.5, value: 100 },
    ]);

    // 3. Wiggly selector writes Based On and Mode directly on selector group
    const wig = createTextLayerHarness();
    const wigRes = JSON.parse(
      wig.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: {
            layerIndex: 1,
            selectorMode: "wiggly",
            basedOn: "characters",
            mode: "intersect",
          },
        }),
      ),
    ) as { ok: boolean };
    expect(wigRes.ok).toBe(true);
    expect(wig.tracked["wiggly:directBasedOn"]!.writes).toEqual([1]);
    expect(wig.tracked["wiggly:directMode"]!.writes).toEqual([3]);
    expect(wig.tracked["wiggly:advBasedOn"]!.writes).toEqual([]);
    expect(wig.tracked["wiggly:advMode"]!.writes).toEqual([]);

    // 3b. Expression selector writes Based On and Mode directly on selector group
    const expr = createTextLayerHarness();
    const exprRes = JSON.parse(
      expr.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: {
            layerIndex: 1,
            selectorMode: "expression",
            basedOn: "lines",
            mode: 5,
          },
        }),
      ),
    ) as { ok: boolean };
    expect(exprRes.ok).toBe(true);
    expect(expr.tracked["expr:directBasedOn"]!.writes).toEqual([4]);
    expect(expr.tracked["expr:directMode"]!.writes).toEqual([5]);
    expect(expr.tracked["expr:advBasedOn"]!.writes).toEqual([]);
    expect(expr.tracked["expr:advMode"]!.writes).toEqual([]);

    // 3c. Fallback to Advanced when direct selector lookup returns null
    const wigFallback = createTextLayerHarness({ directSelectorProps: false });
    const wigFallbackRes = JSON.parse(
      wigFallback.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: { layerIndex: 1, selectorMode: "wiggly", basedOn: "words", mode: "add" },
        }),
      ),
    ) as { ok: boolean };
    expect(wigFallbackRes.ok).toBe(true);
    expect(wigFallback.tracked["wiggly:advBasedOn"]!.writes).toEqual([3]);
    expect(wigFallback.tracked["wiggly:advMode"]!.writes).toEqual([1]);

    // 4. Rollback removes orphaned animator when sub-step throws
    const rb = createTextLayerHarness({ failOnProp: "ADBE Text Position 3D" });
    const rbRes = JSON.parse(
      rb.dispatch(
        JSON.stringify({
          method: AE_METHODS.TEXT_ANIMATE,
          params: { layerIndex: 1, preset: "fade_up" },
        }),
      ),
    ) as { ok: boolean };
    expect(rbRes.ok).toBe(false);
    expect(rb.getRemovedCount()).toBe(1);
    expect(rb.animators.numProperties).toBe(0);

    // Every KeyframeEase constructed during text_animate has clamped influence
    expect(easeLog.length).toBeGreaterThan(0);
    for (const e of easeLog) {
      expect(e.influence).toBeGreaterThanOrEqual(0.1);
      expect(e.influence).toBeLessThanOrEqual(100);
    }
  });

  it("ae.set_property evaluates prop.value before reading expressionError, clamps KeyframeEase influences (including via batch_execute), uses keyInTemporalEase arity, and emits self-healing propertyPath hints", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const easeLog: Array<{ speed: number; influence: number }> = [];

    // Property whose expressionError only populates after .value getter runs
    let evaluated = false;
    const exprProp: Record<string, unknown> = {
      name: "Opacity",
      matchName: "ADBE Opacity",
      propertyIndex: 1,
      propertyType: PropertyType.PROPERTY,
      propertyValueType: PropertyValueType.OneD,
      numKeys: 0,
      expressionEnabled: false,
      expression: "",
      get value() {
        if (this.expressionEnabled && this.expression) {
          evaluated = true;
        }
        return 100;
      },
      get expressionError() {
        return evaluated ? "ReferenceError: boom is not defined" : "";
      },
      setValue: () => undefined,
      setValueAtTime: () => undefined,
      nearestKeyIndex: () => 1,
    };

    const recordedEases: Array<{
      name: string;
      inEase: Array<{ speed: number; influence: number }>;
      outEase: Array<{ speed: number; influence: number }>;
    }> = [];
    const makeEaseProp = (name: string, valueType: number, keyEaseLen: number) => ({
      name,
      matchName: name,
      propertyIndex: 1,
      propertyType: PropertyType.PROPERTY,
      propertyValueType: valueType,
      numKeys: 0,
      expression: "",
      expressionEnabled: false,
      expressionError: "",
      value: 0,
      setValue: () => undefined,
      setValueAtTime: () => undefined,
      nearestKeyIndex: () => 1,
      keyInTemporalEase: (k: number) => {
        if (k < 1) {
          throw new Error("Invalid keyIndex");
        }
        return Array.from({ length: keyEaseLen }, () => ({ speed: 0, influence: 33.33 }));
      },
      keyOutTemporalEase: () =>
        Array.from({ length: keyEaseLen }, () => ({ speed: 0, influence: 33.33 })),
      setTemporalEaseAtKey: (
        _k: number,
        inEase: Array<{ speed: number; influence: number }>,
        outEase: Array<{ speed: number; influence: number }>,
      ) => {
        recordedEases.push({ name, inEase, outEase });
      },
    });

    const scale2DWith3Ease = makeEaseProp("Scale", PropertyValueType.TwoD, 3);
    const pos3DSpatialWith1Ease = makeEaseProp("Position", PropertyValueType.ThreeD_SPATIAL, 1);

    const manyChildren = Array.from({ length: 35 }, (_, i) => ({
      name: `Child ${i + 1}`,
      matchName: `ADBE Child ${i + 1}`,
      propertyIndex: i + 1,
      propertyType: PropertyType.PROPERTY,
    }));
    const transformGroup = makeGroupNode("Transform", "ADBE Transform Group", [
      exprProp,
      scale2DWith3Ease,
      pos3DSpatialWith1Ease,
      ...manyChildren,
    ]);

    const layer = {
      index: 1,
      name: "Box",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      numProperties: 1,
      property: (id: string | number) => (id === "Transform" ? transformGroup : null),
    };
    const comp = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: () => layer,
    };
    const { vmCtx, AVLayer } = makeVm({ comp, easeLog });
    Object.setPrototypeOf(layer, AVLayer.prototype);
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (p: string) => string;

    // 1. Expression eval triggered before expressionError readback
    const exprRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: { layerIndex: 1, propertyPath: ["Transform", "Opacity"], expression: "boom" },
        }),
      ),
    ) as { ok: boolean; data: { expressionError: string | null } };
    expect(exprRes.ok).toBe(true);
    expect(exprRes.data.expressionError).toBe("ReferenceError: boom is not defined");

    // 2. Host-layer KeyframeEase clamping via batch_execute (bypasses Zod) + true arity
    const batchRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.BATCH_EXECUTE,
          params: {
            steps: [
              {
                method: AE_METHODS.SET_PROPERTY,
                params: {
                  layerIndex: 1,
                  propertyPath: ["Transform", "Scale"],
                  keyframes: [
                    {
                      time: 0,
                      value: [100, 100],
                      easeIn: { speed: 0, influence: 0 },
                      easeOut: { speed: 0, influence: 150 },
                    },
                  ],
                },
              },
              {
                method: AE_METHODS.SET_PROPERTY,
                params: {
                  layerIndex: 1,
                  propertyPath: ["Transform", "Position"],
                  keyframes: [
                    {
                      time: 0,
                      value: [0, 0, 0],
                      easeIn: { speed: 0, influence: -10 },
                      easeOut: { speed: 0, influence: 200 },
                    },
                  ],
                },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean };
    expect(batchRes.ok).toBe(true);
    expect(recordedEases).toHaveLength(2);
    expect(recordedEases[0]!.inEase).toHaveLength(3);
    expect(recordedEases[0]!.outEase).toHaveLength(3);
    expect(recordedEases[0]!.inEase[0]!.influence).toBe(0.1);
    expect(recordedEases[0]!.outEase[0]!.influence).toBe(100);
    expect(recordedEases[1]!.inEase).toHaveLength(1);
    expect(recordedEases[1]!.outEase).toHaveLength(1);
    expect(recordedEases[1]!.inEase[0]!.influence).toBe(0.1);
    expect(recordedEases[1]!.outEase[0]!.influence).toBe(100);

    // 3. Self-healing propertyPath error message capped at 30 children
    const missingRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: { layerIndex: 1, propertyPath: ["Transform", "Foo"] },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(missingRes.error.message).toContain("Foo");
    expect(missingRes.error.message).toContain("Transform");
    expect(missingRes.error.message).toContain("'Opacity' = ADBE Opacity");
    expect(missingRes.error.message).toContain("'Child 27' = ADBE Child 27");
    expect(missingRes.error.message).not.toContain("ADBE Child 28");
  });

  it("ae.style_text re-asserts justification once on readback mismatch and throws if mismatch persists", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    const createStyleHarness = (flipCount: number) => {
      let currentJust = ParagraphJustification.LEFT_JUSTIFY;
      let writes = 0;
      const srcProp: Record<string, unknown> = {
        name: "Source Text",
        matchName: "ADBE Text Document",
        propertyIndex: 1,
        propertyType: PropertyType.PROPERTY,
        propertyValueType: PropertyValueType.TEXT_DOCUMENT,
        get value() {
          return { text: "Pulse", justification: currentJust };
        },
        setValue: (doc: { justification: number }) => {
          writes += 1;
          currentJust =
            writes <= flipCount ? ParagraphJustification.LEFT_JUSTIFY : doc.justification;
        },
      };
      const textGroup = makeGroupNode("Text", "ADBE Text Properties", [srcProp]);
      const layer = {
        index: 1,
        name: "Title",
        enabled: true,
        inPoint: 0,
        outPoint: 5,
        startTime: 0,
        parent: null,
        numProperties: 1,
        property: (id: string | number) => (id === "ADBE Text Properties" ? textGroup : null),
      };
      const comp = {
        id: 1,
        name: "Main",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 5,
        pixelAspect: 1,
        time: 0,
        numLayers: 1,
        selectedLayers: [],
        resolutionFactor: [1, 1],
        layer: () => layer,
      };
      const { vmCtx, TextLayer } = makeVm({ comp });
      Object.setPrototypeOf(layer, TextLayer.prototype);
      vm.runInContext(bundle, vmCtx);
      return {
        dispatch: vmCtx.__pulseAeDispatch as (p: string) => string,
        getWrites: () => writes,
        getJust: () => currentJust,
      };
    };

    // Flips once on first setValue, persists on retry
    const retryOk = createStyleHarness(1);
    const okRes = JSON.parse(
      retryOk.dispatch(
        JSON.stringify({
          method: AE_METHODS.STYLE_TEXT,
          params: { layerIndex: 1, justification: "center" },
        }),
      ),
    ) as { ok: boolean };
    expect(okRes.ok).toBe(true);
    expect(retryOk.getWrites()).toBe(2);
    expect(retryOk.getJust()).toBe(ParagraphJustification.CENTER_JUSTIFY);

    // Always flips -> throws ERR_HOST_EXECUTION
    const retryFail = createStyleHarness(5);
    const failRes = JSON.parse(
      retryFail.dispatch(
        JSON.stringify({
          method: AE_METHODS.STYLE_TEXT,
          params: { layerIndex: 1, justification: "center" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(failRes.ok).toBe(false);
    expect(failRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(failRes.error.message).toMatch(/justification/i);
    expect(retryFail.getWrites()).toBe(2);
  });

  it("ae.mask_and_matte explicitly resets trackMatteType to NO_TRACK_MATTE after removeTrackMatte()", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    let removeCalled = false;
    const layer: Record<string, unknown> = {
      index: 1,
      name: "Target",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      trackMatteType: TrackMatteType.ALPHA,
      numProperties: 0,
      property: () => null,
      removeTrackMatte: () => {
        // Simulate AE clearing layer link while leaving trackMatteType stale
        removeCalled = true;
      },
    };
    const comp = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: () => layer,
    };
    const { vmCtx, AVLayer } = makeVm({ comp });
    Object.setPrototypeOf(layer, AVLayer.prototype);
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (p: string) => string;

    const res = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MASK_AND_MATTE,
          params: { layerIndex: 1, trackMatte: { type: "none" } },
        }),
      ),
    ) as { ok: boolean; data: { trackMatteType: string; matteLayerIndex: null } };
    expect(res.ok).toBe(true);
    expect(removeCalled).toBe(true);
    expect(layer.trackMatteType).toBe(TrackMatteType.NO_TRACK_MATTE);
    expect(res.data.trackMatteType).toBe("none");
    expect(res.data.matteLayerIndex).toBeNull();
  });

  it("ae.apply_effect defaults Repeat Edge Pixels to 0 for Gaussian Blur on text and shape layers unless overridden, leaving solid/av layers untouched", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    const createBlurHarness = (
      layerKind: "text" | "shape" | "av",
      useDisplayNameOnlyProp = false,
    ) => {
      const repeatProp = makeTrackedProp(
        "Repeat Edge Pixels",
        useDisplayNameOnlyProp ? "ADBE Other-0003" : "ADBE Gaussian Blur 2-0003",
        1,
      );
      const blurProp = makeTrackedProp("Blurriness", "ADBE Gaussian Blur 2-0001", 0);
      const effGroup = makeGroupNode("Gaussian Blur", "ADBE Gaussian Blur 2", [
        blurProp.prop,
        repeatProp.prop,
      ]);
      const effectsParade = makeGroupNode("Effects", "ADBE Effect Parade", [], () => effGroup);
      const layer: Record<string, unknown> = {
        index: 1,
        name: "Layer",
        enabled: true,
        inPoint: 0,
        outPoint: 5,
        startTime: 0,
        parent: null,
        numProperties: 1,
        property: (id: string | number) => (id === "ADBE Effect Parade" ? effectsParade : null),
      };
      const comp = {
        id: 1,
        name: "Main",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 5,
        pixelAspect: 1,
        time: 0,
        numLayers: 1,
        selectedLayers: [],
        resolutionFactor: [1, 1],
        layer: () => layer,
      };
      const { vmCtx, TextLayer, ShapeLayer, AVLayer } = makeVm({
        comp,
        effects: [
          {
            displayName: "Gaussian Blur",
            matchName: "ADBE Gaussian Blur 2",
            category: "Blur & Sharpen",
            version: "2.0",
          },
        ],
      });
      if (layerKind === "text") {
        Object.setPrototypeOf(layer, TextLayer.prototype);
      } else if (layerKind === "shape") {
        Object.setPrototypeOf(layer, ShapeLayer.prototype);
      } else {
        Object.setPrototypeOf(layer, AVLayer.prototype);
      }
      vm.runInContext(bundle, vmCtx);
      return { dispatch: vmCtx.__pulseAeDispatch as (p: string) => string, repeatProp };
    };

    // Text layer default -> 0
    const textDefault = createBlurHarness("text");
    const r1 = JSON.parse(
      textDefault.dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: { layerIndex: 1, action: "add", matchName: "ADBE Gaussian Blur 2" },
        }),
      ),
    ) as { ok: boolean };
    expect(r1.ok).toBe(true);
    expect(textDefault.repeatProp.prop.value).toBe(0);

    // Shape layer by displayName with fallback "Repeat Edge Pixels" lookup -> 0
    const shapeDefault = createBlurHarness("shape", true);
    const r2 = JSON.parse(
      shapeDefault.dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: { layerIndex: 1, action: "add", displayName: "Gaussian Blur" },
        }),
      ),
    ) as { ok: boolean };
    expect(r2.ok).toBe(true);
    expect(shapeDefault.repeatProp.prop.value).toBe(0);

    // Text layer explicit override by display name -> stays 1
    const textOverrideName = createBlurHarness("text");
    const r3 = JSON.parse(
      textOverrideName.dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: {
            layerIndex: 1,
            action: "add",
            matchName: "ADBE Gaussian Blur 2",
            params: { "Repeat Edge Pixels": 1 },
          },
        }),
      ),
    ) as { ok: boolean };
    expect(r3.ok).toBe(true);
    expect(textOverrideName.repeatProp.prop.value).toBe(1);

    // Text layer explicit override by matchName -> stays 1
    const textOverrideMatch = createBlurHarness("text");
    const r4 = JSON.parse(
      textOverrideMatch.dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: {
            layerIndex: 1,
            action: "add",
            matchName: "ADBE Gaussian Blur 2",
            params: { "ADBE Gaussian Blur 2-0003": 1 },
          },
        }),
      ),
    ) as { ok: boolean };
    expect(r4.ok).toBe(true);
    expect(textOverrideMatch.repeatProp.prop.value).toBe(1);

    // AV layer default -> stays 1 (untouched)
    const avDefault = createBlurHarness("av");
    const r5 = JSON.parse(
      avDefault.dispatch(
        JSON.stringify({
          method: AE_METHODS.APPLY_EFFECT,
          params: { layerIndex: 1, action: "add", matchName: "ADBE Gaussian Blur 2" },
        }),
      ),
    ) as { ok: boolean };
    expect(r5.ok).toBe(true);
    expect(avDefault.repeatProp.prop.value).toBe(1);
  });

  it("preflight_render detects missing active footage (incl. 1-level nested comp, ignoring disabled layers) and non-DONE RQ output path collisions (ignoring DONE)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}

    const nestedComp = Object.assign(Object.create(CompItem.prototype), {
      id: 202,
      name: "Nested Precomp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      numLayers: 2,
      layer: (idx: number) => {
        if (idx === 1) {
          return {
            index: 1,
            name: "Nested Missing Clip",
            enabled: true,
            source: {
              name: "gone.mov",
              footageMissing: true,
              mainSource: { file: { name: "gone.mov", fsName: "D:\\Media\\gone.mov" } },
            },
          };
        }
        return {
          index: 2,
          name: "Nested Disabled Missing",
          enabled: false,
          source: {
            name: "ignored.mov",
            footageMissing: true,
            file: { name: "ignored.mov", fsName: "D:\\Media\\ignored.mov" },
          },
        };
      },
    });

    const mainComp = Object.assign(Object.create(CompItem.prototype), {
      id: 201,
      name: "Main Preflight",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      numLayers: 3,
      layer: (idx: number) => {
        if (idx === 1) {
          return {
            index: 1,
            name: "Active Missing Logo",
            enabled: true,
            source: {
              name: "logo.png",
              footageMissing: true,
              file: { name: "logo.png", fsName: "D:\\Assets\\logo.png" },
            },
          };
        }
        if (idx === 2) {
          return {
            index: 2,
            name: "Disabled Missing B-Roll",
            enabled: false,
            source: {
              name: "disabled.mp4",
              footageMissing: true,
              file: { name: "disabled.mp4", fsName: "D:\\Assets\\disabled.mp4" },
            },
          };
        }
        return {
          index: 3,
          name: "Precomp Layer",
          enabled: true,
          source: nestedComp,
        };
      },
    });

    const rqItems = [
      {
        status: 3019, // DONE
        numOutputModules: 1,
        outputModule: () => ({ file: { fsName: "D:\\Renders\\Hero.mov" } }),
      },
      {
        status: 3015, // QUEUED
        numOutputModules: 1,
        outputModule: () => ({ file: { fsName: "d:/renders/hero.mov" } }),
      },
      {
        status: 3014, // UNQUEUED
        numOutputModules: 1,
        outputModule: () => ({ file: { fsName: "D:\\Renders\\Other.mov" } }),
      },
    ];

    const vmCtx = vm.createContext({
      $: { global: {} },
      RQItemStatus: {
        WILL_CONTINUE: 3012,
        NEEDS_OUTPUT: 3013,
        UNQUEUED: 3014,
        QUEUED: 3015,
        RENDERING: 3016,
        USER_STOPPED: 3017,
        ERR_STOPPED: 3018,
        DONE: 3019,
      },
      app: {
        version: "25.1.0",
        effects: [],
        project: {
          file: { name: "Demo.aep", fsName: "D:\\Projects\\Demo.aep" },
          numItems: 2,
          activeItem: mainComp,
          item: (idx: number) => (idx === 1 ? mainComp : nestedComp),
          renderQueue: {
            numItems: rqItems.length,
            item: (idx: number) => rqItems[idx - 1] ?? null,
            items: {
              add: () => {
                throw new Error("preflight must not add RQ items");
              },
            },
          },
        },
      },
      CompItem,
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      AVLayer: function AVLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: { NO_VALUE: 6412 },
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const res = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "preflight_render",
            outputPath: "D:\\Renders\\Hero.mov",
          },
        }),
      ),
    ) as {
      ok: boolean;
      data: {
        compName: string;
        missingFootage: Array<{ layerName: string; itemName: string; path: string }>;
        rqCollisions: Array<{
          rqIndex: number;
          status: number;
          outputModuleIndex: number;
          outputPath: string;
        }>;
      };
    };

    expect(res.ok).toBe(true);
    expect(res.data).toEqual({
      compName: "Main Preflight",
      missingFootage: [
        {
          layerName: "Active Missing Logo",
          itemName: "logo.png",
          path: "D:\\Assets\\logo.png",
        },
        {
          layerName: "Nested Missing Clip",
          itemName: "gone.mov",
          path: "D:\\Media\\gone.mov",
        },
      ],
      rqCollisions: [
        {
          rqIndex: 2,
          status: 3015,
          outputModuleIndex: 1,
          outputPath: "d:/renders/hero.mov",
        },
      ],
    });
  });
});

describe("Task 2.0: Full .aep Deep Introspection (ae.get_comp_detail, ae.get_layer_properties)", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("extracts layer metadata (blendMode, AE 23+ & legacy trackMatte, flags, precomp sourceCompId) safely without throwing on Solid/Camera/Light/missing footage", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}
    function AVLayer() {}
    function CameraLayer() {}
    function LightLayer() {}

    const nestedComp = { id: 42, name: "Card Precomp", numLayers: 2 };
    Object.setPrototypeOf(nestedComp, CompItem.prototype);

    const BlendingMode = {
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
    const TrackMatteType = {
      NO_TRACK_MATTE: 5012,
      ALPHA: 5013,
      ALPHA_INVERTED: 5014,
      LUMA: 5015,
      LUMA_INVERTED: 5016,
    };

    // Layer 1: Top layer with legacy matte (no trackMatteLayer, index=1 -> matteLayerIndex: null) + Solid source
    const solidLayer = {
      index: 1,
      name: "BG Solid",
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      startTime: 0,
      parent: null,
      blendingMode: BlendingMode.NORMAL,
      trackMatteType: TrackMatteType.ALPHA,
      motionBlur: false,
      threeDLayer: false,
      collapseTransformation: false,
      solo: false,
      shy: true,
      locked: true,
      source: { id: 10, name: "Dark Solid", mainSource: { color: [0, 0, 0] } },
      numProperties: 0,
      property: () => null,
    };
    Object.setPrototypeOf(solidLayer, AVLayer.prototype);

    // Layer 2: AE 23+ precomp layer with explicit non-adjacent trackMatteLayer (index 5)
    const precompLayer = {
      index: 2,
      name: "Hero Card",
      enabled: true,
      inPoint: 0,
      outPoint: 6,
      startTime: 0,
      parent: { index: 1 },
      blendingMode: BlendingMode.SCREEN,
      trackMatteType: TrackMatteType.ALPHA_INVERTED,
      trackMatteLayer: { index: 5 },
      motionBlur: true,
      threeDLayer: true,
      collapseTransformation: true,
      solo: true,
      shy: false,
      locked: false,
      source: nestedComp,
      numProperties: 0,
      property: () => null,
    };
    Object.setPrototypeOf(precompLayer, AVLayer.prototype);

    // Layer 3: Legacy AE (<23) track matte without trackMatteLayer -> falls back to layer.index - 1 = 2
    const legacyMatteLayer = {
      index: 3,
      name: "Legacy Luma Masked",
      enabled: true,
      inPoint: 0,
      outPoint: 6,
      startTime: 0,
      parent: null,
      blendingMode: BlendingMode.ADD,
      trackMatteType: TrackMatteType.LUMA,
      source: { id: 77, name: "clip.mov", footageMissing: true },
      numProperties: 0,
      property: () => null,
    };
    Object.setPrototypeOf(legacyMatteLayer, AVLayer.prototype);

    // Layer 4: Camera layer with throwing source/blendingMode/trackMatteType getters
    const cameraLayer: Record<string, unknown> = {
      index: 4,
      name: "Main Camera",
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      startTime: 0,
      parent: null,
      threeDLayer: true,
      numProperties: 0,
      property: () => null,
      get source() {
        throw new Error("Camera has no source");
      },
      get blendingMode() {
        throw new Error("Camera has no blendingMode");
      },
      get trackMatteType() {
        throw new Error("Camera has no trackMatteType");
      },
    };
    Object.setPrototypeOf(cameraLayer, CameraLayer.prototype);

    // Layer 5: Light layer with NO_TRACK_MATTE and null source
    const lightLayer = {
      index: 5,
      name: "Key Light",
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      startTime: 0,
      parent: null,
      trackMatteType: TrackMatteType.NO_TRACK_MATTE,
      source: null,
      numProperties: 0,
      property: () => null,
    };
    Object.setPrototypeOf(lightLayer, LightLayer.prototype);

    const allLayers = [solidLayer, precompLayer, legacyMatteLayer, cameraLayer, lightLayer];
    const comp = {
      id: 1,
      name: "Deep Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 10,
      pixelAspect: 1,
      time: 0,
      numLayers: allLayers.length,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: (idx: number) => allLayers[idx - 1],
    };
    Object.setPrototypeOf(comp, CompItem.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        project: {
          file: { name: "Deep.aep", fsName: "D:\\Projects\\Deep.aep" },
          numItems: 2,
          activeItem: comp,
          item: (idx: number) => (idx === 1 ? comp : nestedComp),
        },
      },
      CompItem,
      AVLayer,
      TextLayer: function TextLayer() {},
      ShapeLayer: function ShapeLayer() {},
      CameraLayer,
      LightLayer,
      BlendingMode,
      TrackMatteType,
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: { NO_VALUE: 6412 },
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const res = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_COMP_DETAIL, params: {} })),
    ) as { ok: boolean; data: unknown };
    expect(res.ok).toBe(true);
    const parsed = AeCompDetailResultSchema.parse(res.data);
    expect(parsed.layers).toHaveLength(5);

    // Layer 1: Solid, index 1 legacy matte -> matteLayerIndex null, no sourceCompId
    expect(parsed.layers[0]).toMatchObject({
      index: 1,
      layerType: "solid",
      blendMode: "normal",
      trackMatteType: "alpha",
      matteLayerIndex: null,
      motionBlur: false,
      threeD: false,
      collapseTransformation: false,
      solo: false,
      shy: true,
      locked: true,
      sourceName: "Dark Solid",
    });
    expect(parsed.layers[0]?.sourceCompId).toBeUndefined();

    // Layer 2: Precomp with AE 23+ trackMatteLayer.index = 5
    expect(parsed.layers[1]).toMatchObject({
      index: 2,
      blendMode: "screen",
      trackMatteType: "alpha_inverted",
      matteLayerIndex: 5,
      motionBlur: true,
      threeD: true,
      collapseTransformation: true,
      solo: true,
      shy: false,
      locked: false,
      sourceCompId: 42,
      sourceName: "Card Precomp",
    });

    // Layer 3: Legacy matte fallback (index 3 -> 2), missing footage does not throw
    expect(parsed.layers[2]).toMatchObject({
      index: 3,
      blendMode: "add",
      trackMatteType: "luma",
      matteLayerIndex: 2,
      sourceName: "clip.mov",
    });
    expect(parsed.layers[2]?.sourceCompId).toBeUndefined();

    // Layer 4: Camera with throwing getters handled cleanly
    expect(parsed.layers[3]).toMatchObject({
      index: 4,
      layerType: "camera",
      threeD: true,
    });
    expect(parsed.layers[3]?.blendMode).toBeUndefined();
    expect(parsed.layers[3]?.trackMatteType).toBeUndefined();
    expect(parsed.layers[3]?.sourceCompId).toBeUndefined();
    expect(parsed.layers[3]?.sourceName).toBeUndefined();

    // Layer 5: Light with NO_TRACK_MATTE -> none / null
    expect(parsed.layers[4]).toMatchObject({
      index: 5,
      layerType: "light",
      trackMatteType: "none",
      matteLayerIndex: null,
    });
    expect(parsed.layers[4]?.sourceCompId).toBeUndefined();
  });

  it("extracts bounded keyframes, temporal/spatial ease, Bezier shapes, TextDocument typography, and applies nonDefaultOnly filtering in get_layer_properties", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const PropertyValueType = {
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
    const KeyframeInterpolationType = {
      LINEAR: 6612,
      BEZIER: 6613,
      HOLD: 6614,
    };
    const ParagraphJustification = {
      LEFT_JUSTIFY: 7413,
      RIGHT_JUSTIFY: 7414,
      CENTER_JUSTIFY: 7415,
      FULL_JUSTIFY_LASTLINE_LEFT: 7416,
      FULL_JUSTIFY_LASTLINE_RIGHT: 7417,
      FULL_JUSTIFY_LASTLINE_CENTER: 7418,
      FULL_JUSTIFY_LASTLINE_FULL: 7419,
    };
    const FontCapsOption = {
      FONT_NORMAL_CAPS: 1,
      FONT_ALL_CAPS: 2,
      FONT_ALL_SMALL_CAPS: 3,
      FONT_SMALL_CAPS: 4,
    };

    // Animated spatial Position with 5 keyframes (to test maxKeyframesPerProperty truncation + Hold ease throw)
    const positionProp = {
      name: "Position",
      matchName: "ADBE Position",
      propertyType: 6212,
      propertyValueType: PropertyValueType.ThreeD_SPATIAL,
      value: [960, 540, 0],
      numKeys: 5,
      isModified: true,
      expressionEnabled: false,
      keyTime: (k: number) => (k - 1) * 0.5,
      keyValue: (k: number) => [100 * k, 200 * k, 0],
      keyInInterpolationType: (k: number) =>
        k === 2 ? KeyframeInterpolationType.HOLD : KeyframeInterpolationType.BEZIER,
      keyOutInterpolationType: (k: number) =>
        k === 1 ? KeyframeInterpolationType.LINEAR : KeyframeInterpolationType.BEZIER,
      keyInTemporalEase: (k: number) => {
        if (k === 2) {
          throw new Error("Hold keyframe has no temporal ease");
        }
        return [{ speed: 0, influence: 0.01 }]; // should clamp to 0.1
      },
      keyOutTemporalEase: (k: number) => {
        if (k === 2) {
          throw new Error("Hold keyframe has no temporal ease");
        }
        return [{ speed: 250, influence: 150 }]; // should clamp to 100
      },
      keyInSpatialTangent: (k: number) => {
        if (k === 2) {
          throw new Error("Spatial tangent unavailable");
        }
        return [-40, 0, 0];
      },
      keyOutSpatialTangent: () => [40, 0, 0],
    };

    // Unmodified Opacity (should be pruned by nonDefaultOnly)
    const unmodifiedOpacity = {
      name: "Opacity",
      matchName: "ADBE Opacity",
      propertyType: 6212,
      propertyValueType: PropertyValueType.OneD,
      value: 100,
      numKeys: 0,
      isModified: false,
      expressionEnabled: false,
    };

    // Expression-bearing Rotation (not marked isModified, 0 keys, but expressionEnabled: true -> retained!)
    const exprRotation = {
      name: "Rotation",
      matchName: "ADBE Rotate Z",
      propertyType: 6212,
      propertyValueType: PropertyValueType.OneD,
      value: 0,
      numKeys: 0,
      isModified: false,
      canSetExpression: true,
      expressionEnabled: true,
      expression: "time * 30",
    };

    // Non-spatial keyed Scale (isModified: false, expressionEnabled: false, numKeys: 1 -> retained, no spatial tangents!)
    const keyedScale = {
      name: "Scale",
      matchName: "ADBE Scale",
      propertyType: 6212,
      propertyValueType: PropertyValueType.TwoD,
      value: [100, 100],
      numKeys: 1,
      isModified: false,
      expressionEnabled: false,
      keyTime: () => 0,
      keyValue: () => [100, 100],
      keyInInterpolationType: () => KeyframeInterpolationType.LINEAR,
      keyOutInterpolationType: () => KeyframeInterpolationType.LINEAR,
      keyInSpatialTangent: () => [99, 99], // must NOT be emitted on TwoD (non-spatial)
      keyOutSpatialTangent: () => [99, 99],
    };

    const transformGroup = {
      name: "Transform",
      matchName: "ADBE Transform Group",
      propertyType: 6214,
      isModified: true,
      numProperties: 4,
      property: (idx: number) =>
        idx === 1
          ? positionProp
          : idx === 2
            ? unmodifiedOpacity
            : idx === 3
              ? exprRotation
              : idx === 4
                ? keyedScale
                : null,
    };

    // Unmodified group (all children unmodified -> pruned by nonDefaultOnly)
    const audioLevels = {
      name: "Audio Levels",
      matchName: "ADBE Audio Levels",
      propertyType: 6212,
      propertyValueType: PropertyValueType.TwoD,
      value: [0, 0],
      numKeys: 0,
      isModified: false,
      expressionEnabled: false,
    };
    const audioGroup = {
      name: "Audio",
      matchName: "ADBE Audio Group",
      propertyType: 6214,
      isModified: false,
      numProperties: 1,
      property: (idx: number) => (idx === 1 ? audioLevels : null),
    };

    // SHAPE path property (animated with 2 keys)
    const shapeProp = {
      name: "Path",
      matchName: "ADBE Vector Shape",
      propertyType: 6212,
      propertyValueType: PropertyValueType.SHAPE,
      value: {
        vertices: [
          [0, 0],
          [100, 0],
          [100, 50],
        ],
        inTangents: [
          [0, 0],
          [-10, 0],
          [0, -10],
        ],
        outTangents: [
          [10, 0],
          [0, 10],
          [-10, 0],
        ],
        closed: true,
      },
      numKeys: 2,
      isModified: false,
      expressionEnabled: false,
      keyTime: (k: number) => k - 1,
      keyValue: (k: number) => ({
        vertices: [
          [0, 0],
          [100 * k, 0],
        ],
        inTangents: [],
        outTangents: [],
        closed: false,
      }),
      keyInInterpolationType: () => KeyframeInterpolationType.LINEAR,
      keyOutInterpolationType: () => KeyframeInterpolationType.LINEAR,
    };
    const shapeGroup = {
      name: "Contents",
      matchName: "ADBE Root Vectors Group",
      propertyType: 6214,
      isModified: false,
      numProperties: 1,
      property: (idx: number) => (idx === 1 ? shapeProp : null),
    };

    // TEXT_DOCUMENT property where fillColor throws when applyFill === false
    const textDocObj = {
      text: "HELLO PULSE",
      font: "Inter-Bold",
      fontSize: 64,
      applyFill: false,
      get fillColor() {
        throw new Error("fillColor unreadable when applyFill is false");
      },
      applyStroke: true,
      strokeColor: [1.5, -0.2, 0.5], // should clamp to [1, 0, 0.5]
      strokeWidth: 3,
      strokeOverFill: true,
      tracking: 25,
      leading: 72,
      autoLeading: false,
      justification: ParagraphJustification.CENTER_JUSTIFY,
      horizontalScale: 1,
      verticalScale: 1.1,
      baselineShift: -2,
      fontCapsOption: FontCapsOption.FONT_ALL_CAPS,
      fauxBold: false,
      fauxItalic: true,
    };
    const sourceTextProp = {
      name: "Source Text",
      matchName: "ADBE Text Document",
      propertyType: 6212,
      propertyValueType: PropertyValueType.TEXT_DOCUMENT,
      value: textDocObj,
      numKeys: 0,
      isModified: false,
      expressionEnabled: false,
    };
    const textGroup = {
      name: "Text",
      matchName: "ADBE Text Properties",
      propertyType: 6214,
      isModified: false,
      numProperties: 1,
      property: (idx: number) => (idx === 1 ? sourceTextProp : null),
    };

    const testLayer = {
      index: 1,
      name: "Hero Layer",
      numProperties: 4,
      property: (idx: number) =>
        idx === 1
          ? transformGroup
          : idx === 2
            ? audioGroup
            : idx === 3
              ? shapeGroup
              : idx === 4
                ? textGroup
                : null,
    };
    const comp = {
      id: 1,
      name: "Introspect Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      resolutionFactor: [1, 1],
      layer: () => testLayer,
    };

    function CompItem() {}
    function TextLayer() {}
    Object.setPrototypeOf(comp, CompItem.prototype);
    Object.setPrototypeOf(testLayer, TextLayer.prototype);

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "26.5.0",
        effects: [],
        project: {
          file: { name: "Introspect.aep", fsName: "D:\\Projects\\Introspect.aep" },
          numItems: 1,
          activeItem: comp,
          item: (idx: number) => (idx === 1 ? comp : null),
          itemByID: (id: number) => (id === 1 ? comp : null),
        },
      },
      CompItem,
      AVLayer: function AVLayer() {},
      TextLayer,
      ShapeLayer: function ShapeLayer() {},
      CameraLayer: function CameraLayer() {},
      LightLayer: function LightLayer() {},
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType,
      KeyframeInterpolationType,
      ParagraphJustification,
      FontCapsOption,
      File: function File(this: { fsName: string }, p: string) {
        this.fsName = p;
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

    // 1. Default call: backward compatible — no keyframes, no shape value, no textDocument, all groups present
    const defaultRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.GET_LAYER_PROPERTIES,
          params: { layerIndex: 1 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(defaultRes.ok).toBe(true);
    const defaultParsed = AeLayerPropertiesResultSchema.parse(defaultRes.data);
    expect(defaultParsed.properties.map((p) => p.matchName)).toEqual([
      "ADBE Transform Group",
      "ADBE Audio Group",
      "ADBE Root Vectors Group",
      "ADBE Text Properties",
    ]);
    const defaultPos = defaultParsed.properties[0]?.children?.[0];
    expect(defaultPos?.isModified).toBe(true);
    expect(defaultPos?.keyframes).toBeUndefined();
    expect(defaultPos?.keyframesTruncated).toBeUndefined();
    const defaultShape = defaultParsed.properties[2]?.children?.[0];
    expect(defaultShape?.value).toBeUndefined();
    const defaultText = defaultParsed.properties[3]?.children?.[0];
    expect(defaultText?.value).toBe("HELLO PULSE");
    expect(defaultText?.textDocument).toBeUndefined();

    // 2. Deep introspection call: includeKeyframes + includeShapePaths + nonDefaultOnly + maxKeyframesPerProperty: 3
    const deepRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.GET_LAYER_PROPERTIES,
          params: {
            layerIndex: 1,
            maxDepth: 12,
            includeKeyframes: true,
            includeShapePaths: true,
            nonDefaultOnly: true,
            maxKeyframesPerProperty: 3,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(deepRes.ok).toBe(true);
    const deepParsed = AeLayerPropertiesResultSchema.parse(deepRes.data);

    // Audio group pruned because all children unmodified; Transform, Contents (SHAPE), Text retained
    expect(deepParsed.properties.map((p) => p.matchName)).toEqual([
      "ADBE Transform Group",
      "ADBE Root Vectors Group",
      "ADBE Text Properties",
    ]);

    // Transform: Opacity pruned; Position (keyframed + modified), Rotation (expressionEnabled only), and Scale (keyed non-spatial) retained
    const transformChildren = deepParsed.properties[0]?.children ?? [];
    expect(transformChildren.map((c) => c.matchName)).toEqual([
      "ADBE Position",
      "ADBE Rotate Z",
      "ADBE Scale",
    ]);

    // Non-spatial TwoD Scale must NOT include inSpatialTangent / outSpatialTangent
    const scaleNode = transformChildren[2];
    expect(scaleNode?.keyframes?.[0]?.inSpatialTangent).toBeUndefined();
    expect(scaleNode?.keyframes?.[0]?.outSpatialTangent).toBeUndefined();

    const posNode = transformChildren[0];
    expect(posNode?.numKeys).toBe(5);
    expect(posNode?.keyframesTruncated).toBe(true);
    expect(posNode?.keyframes).toHaveLength(3);
    expect(posNode?.keyframes?.[0]).toEqual({
      index: 1,
      time: 0,
      value: [100, 200, 0],
      inInterpolation: "bezier",
      outInterpolation: "linear",
      inEase: [{ speed: 0, influence: 0.1 }],
      outEase: [{ speed: 250, influence: 100 }],
      inSpatialTangent: [-40, 0, 0],
      outSpatialTangent: [40, 0, 0],
    });
    // Keyframe 2: Hold keyframe whose ease + inSpatialTangent throw -> no crash, graceful omission
    expect(posNode?.keyframes?.[1]).toEqual({
      index: 2,
      time: 0.5,
      value: [200, 400, 0],
      inInterpolation: "hold",
      outInterpolation: "bezier",
      outSpatialTangent: [40, 0, 0],
    });

    // Shape node: serialized value + 2 keyframes (not truncated)
    const shapeNode = deepParsed.properties[1]?.children?.[0];
    expect(shapeNode?.value).toEqual({
      vertices: [
        [0, 0],
        [100, 0],
        [100, 50],
      ],
      inTangents: [
        [0, 0],
        [-10, 0],
        [0, -10],
      ],
      outTangents: [
        [10, 0],
        [0, 10],
        [-10, 0],
      ],
      closed: true,
    });
    expect(shapeNode?.keyframesTruncated).toBeUndefined();
    expect(shapeNode?.keyframes).toHaveLength(2);
    expect(shapeNode?.keyframes?.[1]?.value).toEqual({
      vertices: [
        [0, 0],
        [200, 0],
      ],
      inTangents: [],
      outTangents: [],
      closed: false,
    });

    // Text node: value stays string AND textDocument has typography (with throwing fillColor omitted, strokeColor clamped)
    const textNode = deepParsed.properties[2]?.children?.[0];
    expect(textNode?.value).toBe("HELLO PULSE");
    expect(textNode?.textDocument).toEqual({
      text: "HELLO PULSE",
      font: "Inter-Bold",
      fontSize: 64,
      applyFill: false,
      strokeColor: [1, 0, 0.5],
      strokeWidth: 3,
      applyStroke: true,
      strokeOverFill: true,
      tracking: 25,
      leading: 72,
      autoLeading: false,
      justification: "center",
      horizontalScale: 1,
      verticalScale: 1.1,
      baselineShift: -2,
      allCaps: true,
      smallCaps: false,
      fauxBold: false,
      fauxItalic: true,
    });

    // 3. Depth cap + nonDefaultOnly: at depth === maxDepth, keep modified group and prune unmodified group
    const shallowRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.GET_LAYER_PROPERTIES,
          params: {
            layerIndex: 1,
            maxDepth: 1,
            nonDefaultOnly: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(shallowRes.ok).toBe(true);
    const shallowParsed = AeLayerPropertiesResultSchema.parse(shallowRes.data);
    // Only transformGroup has isModified === true at depth 1 (audioGroup, shapeGroup, textGroup have isModified: false)
    expect(shallowParsed.properties.map((p) => p.matchName)).toEqual(["ADBE Transform Group"]);
  });
});

interface MockKeyframe {
  time: number;
  value: unknown;
}

interface MockAeProp {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  propertyValueType: number;
  value: unknown;
  numKeys: number;
  expressionEnabled: boolean;
  expression: string;
  dimensionsSeparated?: boolean;
  keyframes: MockKeyframe[];
  setValueCalls: unknown[];
  setValue(next: unknown): void;
  setValueAtTime(time: number, next: unknown): void;
  setValueAtKey(keyIndex: number, next: unknown): void;
  valueAtTime(time: number, preExpression?: boolean): unknown;
  keyTime(keyIndex: number): number;
  keyValue(keyIndex: number): unknown;
  nearestKeyIndex(time: number): number;
}

function makeLayoutProp(
  name: string,
  matchName: string,
  valueType: number,
  initialValue: unknown,
  opts?: {
    keyframes?: MockKeyframe[];
    dimensionsSeparated?: boolean;
    throwOnSetValue?: boolean;
  },
): MockAeProp {
  const kfs: MockKeyframe[] = (opts?.keyframes ?? []).map((k) => ({
    time: k.time,
    value: Array.isArray(k.value) ? [...k.value] : k.value,
  }));
  const prop: MockAeProp = {
    name,
    matchName,
    propertyIndex: 1,
    propertyType: 6212,
    propertyValueType: valueType,
    value: Array.isArray(initialValue) ? [...initialValue] : initialValue,
    get numKeys() {
      return kfs.length;
    },
    expressionEnabled: false,
    expression: "",
    dimensionsSeparated: opts?.dimensionsSeparated,
    keyframes: kfs,
    setValueCalls: [],
    setValue(next: unknown) {
      if (opts?.throwOnSetValue) {
        throw new Error(`setValue forbidden on ${matchName}`);
      }
      prop.setValueCalls.push(Array.isArray(next) ? [...next] : next);
      prop.value = Array.isArray(next) ? [...next] : next;
    },
    setValueAtTime(time: number, next: unknown) {
      if (opts?.throwOnSetValue) {
        throw new Error(`setValueAtTime forbidden on ${matchName}`);
      }
      const existing = kfs.find((k) => Math.abs(k.time - time) < 1e-6);
      const copy = Array.isArray(next) ? [...next] : next;
      if (existing) {
        existing.value = copy;
      } else {
        kfs.push({ time, value: copy });
        kfs.sort((a, b) => a.time - b.time);
      }
      prop.value = copy;
    },
    setValueAtKey(keyIndex: number, next: unknown) {
      if (opts?.throwOnSetValue) {
        throw new Error(`setValueAtKey forbidden on ${matchName}`);
      }
      const kf = kfs[keyIndex - 1];
      if (!kf) {
        throw new Error(`Invalid keyIndex ${keyIndex}`);
      }
      const copy = Array.isArray(next) ? [...next] : next;
      kf.value = copy;
      if (keyIndex === 1) {
        prop.value = copy;
      }
    },
    valueAtTime(time: number) {
      if (kfs.length === 0) {
        return Array.isArray(prop.value) ? [...prop.value] : prop.value;
      }
      if (time <= kfs[0]!.time) {
        const v = kfs[0]!.value;
        return Array.isArray(v) ? [...v] : v;
      }
      for (let i = 0; i < kfs.length - 1; i += 1) {
        const a = kfs[i]!;
        const b = kfs[i + 1]!;
        if (time >= a.time && time <= b.time) {
          const frac = b.time === a.time ? 0 : (time - a.time) / (b.time - a.time);
          if (typeof a.value === "number" && typeof b.value === "number") {
            return a.value + (b.value - a.value) * frac;
          }
          if (Array.isArray(a.value) && Array.isArray(b.value)) {
            return a.value.map((av, idx) => {
              const bv = (b.value as number[])[idx] ?? 0;
              return (av as number) + (bv - (av as number)) * frac;
            });
          }
          return a.value;
        }
      }
      const last = kfs[kfs.length - 1]!.value;
      return Array.isArray(last) ? [...last] : last;
    },
    keyTime(keyIndex: number) {
      return kfs[keyIndex - 1]!.time;
    },
    keyValue(keyIndex: number) {
      const v = kfs[keyIndex - 1]!.value;
      return Array.isArray(v) ? [...v] : v;
    },
    nearestKeyIndex(time: number) {
      let best = 1;
      let bestDiff = Infinity;
      for (let i = 0; i < kfs.length; i += 1) {
        const diff = Math.abs(kfs[i]!.time - time);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = i + 1;
        }
      }
      return best;
    },
  };
  return prop;
}

interface LayoutLayerSpec {
  index: number;
  name: string;
  anchor?: number[];
  anchorKeyframes?: MockKeyframe[];
  position?: number[];
  positionKeyframes?: MockKeyframe[];
  dimensionsSeparated?: boolean;
  posX?: number;
  posXKeyframes?: MockKeyframe[];
  posY?: number;
  posYKeyframes?: MockKeyframe[];
  scale?: number[];
  scaleKeyframes?: MockKeyframe[];
  rotation?: number;
  rotationKeyframes?: MockKeyframe[];
  rect?: { left: number; top: number; width: number; height: number } | null;
  source?: { width?: number; height?: number } | null;
  locked?: boolean;
  selected?: boolean;
}

function createLayoutVmHarness(
  bundle: string,
  specs: LayoutLayerSpec[],
  compOpts?: { width?: number; height?: number; time?: number },
) {
  const undoEvents: string[] = [];
  const layersByIndex = new Map<number, Record<string, unknown>>();
  const propsByIndex = new Map<
    number,
    {
      anchor: MockAeProp;
      position: MockAeProp;
      posX: MockAeProp;
      posY: MockAeProp;
      scale: MockAeProp;
      rotation: MockAeProp;
    }
  >();

  const layers: Array<Record<string, unknown>> = [];
  const selectedLayers: Array<Record<string, unknown>> = [];

  for (const spec of specs) {
    const anchor = makeLayoutProp(
      "Anchor Point",
      "ADBE Anchor Point",
      6415,
      spec.anchor ?? [0, 0],
      { keyframes: spec.anchorKeyframes },
    );
    const position = makeLayoutProp(
      "Position",
      "ADBE Position",
      spec.position && spec.position.length === 3 ? 6413 : 6415,
      spec.position ?? [0, 0],
      {
        keyframes: spec.positionKeyframes,
        dimensionsSeparated: spec.dimensionsSeparated === true,
        throwOnSetValue: spec.dimensionsSeparated === true,
      },
    );
    const posX = makeLayoutProp("X Position", "ADBE Position_0", 6417, spec.posX ?? 0, {
      keyframes: spec.posXKeyframes,
    });
    const posY = makeLayoutProp("Y Position", "ADBE Position_1", 6417, spec.posY ?? 0, {
      keyframes: spec.posYKeyframes,
    });
    const scale = makeLayoutProp("Scale", "ADBE Scale", 6416, spec.scale ?? [100, 100], {
      keyframes: spec.scaleKeyframes,
    });
    const rotation = makeLayoutProp("Rotation", "ADBE Rotate Z", 6417, spec.rotation ?? 0, {
      keyframes: spec.rotationKeyframes,
    });

    propsByIndex.set(spec.index, { anchor, position, posX, posY, scale, rotation });

    const transformGroup = {
      name: "Transform",
      matchName: "ADBE Transform Group",
      propertyIndex: 1,
      propertyType: 6214,
      numProperties: 6,
      property(key: string | number) {
        if (key === "ADBE Anchor Point" || key === "Anchor Point") return anchor;
        if (key === "ADBE Position" || key === "Position") return position;
        if (key === "ADBE Position_0" || key === "X Position") return posX;
        if (key === "ADBE Position_1" || key === "Y Position") return posY;
        if (key === "ADBE Scale" || key === "Scale") return scale;
        if (key === "ADBE Rotate Z" || key === "ADBE Rotation" || key === "Rotation") {
          return rotation;
        }
        return null;
      },
    };

    const layer: Record<string, unknown> = {
      index: spec.index,
      name: spec.name,
      enabled: true,
      locked: spec.locked === true,
      inPoint: 0,
      outPoint: 10,
      startTime: 0,
      parent: null as Record<string, unknown> | null,
      source: spec.source ?? null,
      numProperties: 1,
      property(key: string | number) {
        if (key === "ADBE Transform Group" || key === "Transform" || key === 1) {
          return transformGroup;
        }
        return null;
      },
    };
    if (spec.rect !== null) {
      const r = spec.rect ?? { left: 0, top: 0, width: 200, height: 100 };
      layer.sourceRectAtTime = () => ({ ...r });
    }

    layersByIndex.set(spec.index, layer);
    layers.push(layer);
    if (spec.selected) {
      selectedLayers.push(layer);
    }
  }

  const comp = {
    id: 1,
    name: "LayoutComp",
    width: compOpts?.width ?? 1920,
    height: compOpts?.height ?? 1080,
    frameRate: 30,
    duration: 10,
    pixelAspect: 1,
    time: compOpts?.time ?? 0,
    numLayers: layers.length,
    selectedLayers,
    resolutionFactor: [1, 1] as [number, number],
    layer: (idx: number) => {
      const found = layersByIndex.get(idx);
      if (!found) {
        throw new Error(`Layer index ${idx} out of range`);
      }
      return found;
    },
  };
  function CompItem() {}
  Object.setPrototypeOf(comp, CompItem.prototype);

  const vmCtx = vm.createContext({
    $: { global: {} },
    app: {
      version: "26.5.0",
      effects: [],
      beginUndoGroup: (label: string) => undoEvents.push("begin:" + label),
      endUndoGroup: () => undoEvents.push("end"),
      executeCommand: () => undefined,
      project: {
        file: { name: "Layout.aep", fsName: "D:\\Projects\\Layout.aep" },
        numItems: 1,
        activeItem: comp,
        item: (idx: number) => (idx === 1 ? comp : null),
        itemByID: (id: number) => (id === 1 ? comp : null),
      },
    },
    CompItem,
    AVLayer: function AVLayer() {},
    TextLayer: function TextLayer() {},
    ShapeLayer: function ShapeLayer() {},
    CameraLayer: function CameraLayer() {},
    LightLayer: function LightLayer() {},
    PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
    PropertyValueType: {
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
    },
    KeyframeInterpolationType: { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 },
    File: function File(this: { fsName: string }, p: string) {
      this.fsName = p;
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

  return {
    comp,
    layersByIndex,
    propsByIndex,
    undoEvents,
    dispatch: (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        (vmCtx.__pulseAeDispatch as (payload: string) => string)(
          JSON.stringify({ method, params }),
        ),
      ) as { ok: boolean; data?: unknown; error?: { code: string; message: string } },
  };
}

describe("ae.layout host & dynamic permission tiers (Task 2.1)", () => {
  it("classifies ae.layout dynamically in resolveAeMethodTier (get_bounds -> read, all else -> mutate)", () => {
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, { action: "get_bounds" })).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT)).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, {})).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, { action: "set_anchor" })).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, { action: "align_layers" })).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, { action: "distribute_layers" })).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, { action: "resize_comp" })).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.LAYOUT, { action: "$step0.action" })).toBe("mutate");
  });

  it("enforces dynamic read vs mutate tier in AeCepHostAdapter for ae.layout", async () => {
    const evalScript = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          action: "get_bounds",
          compName: "LayoutComp",
          compWidth: 1920,
          compHeight: 1080,
          time: 0,
          bounds: [],
          updatedLayers: [],
          warnings: [],
        },
      }),
    );
    const adapter = new AeCepHostAdapter({ evalScript });

    await expect(
      adapter.execute(
        AE_METHODS.LAYOUT,
        { action: "get_bounds", layerIndex: 1 },
        { ...defaultCtx, tier: "read" },
      ),
    ).resolves.toMatchObject({ action: "get_bounds" });

    await expect(
      adapter.execute(
        AE_METHODS.LAYOUT,
        { action: "set_anchor", layerIndex: 1, anchorPreset: "center" },
        { ...defaultCtx, tier: "read" },
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
  });

  it("computes get_bounds read-only (no undo group) with rotation, scale, parent chain, and source fallbacks", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "ParentNull",
        anchor: [0, 0],
        position: [500, 300],
        scale: [200, 100],
        rotation: 90,
        rect: null,
        source: null,
      },
      {
        index: 2,
        name: "ChildBox",
        anchor: [50, 25],
        position: [100, 0],
        scale: [100, 100],
        rotation: 0,
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
      {
        index: 3,
        name: "SourceFallback",
        anchor: [0, 0],
        position: [10, 20],
        rect: null,
        source: { width: 320, height: 180 },
      },
    ]);
    env.layersByIndex.get(2)!.parent = env.layersByIndex.get(1)!;

    const res = env.dispatch(AE_METHODS.LAYOUT, {
      action: "get_bounds",
      layerIndices: [1, 2, 3],
      time: 0,
    });
    expect(res.ok).toBe(true);
    expect(env.undoEvents).toEqual([]);

    const parsed = AeLayoutResultSchema.parse(res.data);
    expect(parsed.bounds).toHaveLength(3);
    // ParentNull fell back to zero-size origin with a warning
    expect(parsed.bounds?.[0]?.localRect.width).toBe(0);
    expect(parsed.warnings.length).toBeGreaterThanOrEqual(1);

    // ChildBox: local [0..100, 0..50], anchor [50,25] => centered [-50..50, -25..25] at child pos [100,0]
    // In parent local: x in [50..150], y in [-25..25]
    // Parent M: sx=2, sy=1, rot=90deg (cos=0, sin=1) => a=0, b=2, c=-1, d=0, tx=500, ty=300
    // x' = -y + 500 -> [475..525], y' = 2*x + 300 -> [400..600]
    const childBounds = parsed.bounds?.[1]?.compBounds;
    expect(childBounds?.left).toBeCloseTo(475, 5);
    expect(childBounds?.right).toBeCloseTo(525, 5);
    expect(childBounds?.top).toBeCloseTo(400, 5);
    expect(childBounds?.bottom).toBeCloseTo(600, 5);
    expect(childBounds?.centerX).toBeCloseTo(500, 5);
    expect(childBounds?.centerY).toBeCloseTo(500, 5);

    // SourceFallback fell back to source.width / source.height
    expect(parsed.bounds?.[2]?.compBounds).toMatchObject({
      left: 10,
      top: 20,
      width: 320,
      height: 180,
      right: 330,
      bottom: 200,
    });
  });

  it("Review Focus #2 & #3: set_anchor applies exact per-keyframe 2D rotation+scale matrix, preserves 3D Z, and refuses keyframed anchorPoint before mutating", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Keyframed Anchor Point refusal (multi-layer: layer 1 static, layer 2 keyed -> NEITHER mutated)
    const keyedEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "StaticAnchor",
        anchor: [0, 0],
        position: [400, 300],
        rect: { left: 0, top: 0, width: 200, height: 100 },
      },
      {
        index: 2,
        name: "KeyedAnchor",
        anchor: [0, 0],
        anchorKeyframes: [{ time: 0, value: [0, 0] }],
        position: [600, 300],
        rect: { left: 0, top: 0, width: 200, height: 100 },
      },
    ]);
    const keyedErr = keyedEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "set_anchor",
      layerIndices: [1, 2],
      anchorPreset: "center",
    });
    expect(keyedErr.ok).toBe(false);
    expect(keyedErr.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(keyedEnv.propsByIndex.get(1)!.anchor.value).toEqual([0, 0]);
    expect(keyedEnv.propsByIndex.get(1)!.position.value).toEqual([400, 300]);
    expect(keyedEnv.undoEvents).toEqual([]);

    // 2. Per-keyframe 2D rotation + scale matrix compensation preserving 3D Z
    // Rect [0..200, 0..100], old anchor [0, 0] -> new center anchor [100, 50] => dax=100, day=50
    // At t=0: rot=90deg (cos=0, sin=1), scale=[200, 50] => dx = 0 - 0.5*50 = -25, dy = 2*100 + 0 = 200
    // At t=1: rot=0deg (cos=1, sin=0), scale=[150, 200] => dx = 1.5*100 = 150, dy = 2*50 = 100
    const kfEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "HeroCard3D",
        anchor: [0, 0, 7],
        position: [500, 400, 42],
        positionKeyframes: [
          { time: 0, value: [500, 400, 42] },
          { time: 1, value: [900, 600, 99] },
        ],
        scale: [200, 50, 100],
        scaleKeyframes: [
          { time: 0, value: [200, 50, 100] },
          { time: 1, value: [150, 200, 100] },
        ],
        rotation: 90,
        rotationKeyframes: [
          { time: 0, value: 90 },
          { time: 1, value: 0 },
        ],
        rect: { left: 0, top: 0, width: 200, height: 100 },
      },
    ]);

    const okRes = kfEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "set_anchor",
      layerIndex: 1,
      anchorPreset: "center",
      preserveVisualPosition: true,
    });
    expect(okRes.ok).toBe(true);
    expect(kfEnv.undoEvents).toEqual(["begin:Pulse: ae.layout", "end"]);

    const parsed = AeLayoutResultSchema.parse(okRes.data);
    expect(parsed.updatedLayers[0]?.anchorPoint).toEqual([100, 50]);
    expect(parsed.updatedLayers[0]?.keyframesUpdated).toBe(2);

    const props = kfEnv.propsByIndex.get(1)!;
    expect(props.anchor.value).toEqual([100, 50, 7]);
    const kf1 = props.position.keyValue(1) as number[];
    const kf2 = props.position.keyValue(2) as number[];
    expect(kf1[0]).toBeCloseTo(475, 5);
    expect(kf1[1]).toBeCloseTo(600, 5);
    expect(kf1[2]).toBe(42);
    expect(kf2[0]).toBeCloseTo(1050, 5);
    expect(kf2[1]).toBeCloseTo(700, 5);
    expect(kf2[2]).toBe(99);
  });

  it("Review Focus #1: handles separated Position dimensions (ADBE Position_0 / Position_1) for static & keyframed set_anchor, align, distribute, and resize_comp", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "SeparatedKeyed",
        anchor: [0, 0],
        dimensionsSeparated: true,
        posX: 200,
        posXKeyframes: [
          { time: 0, value: 200 },
          { time: 1, value: 400 },
        ],
        posY: 100,
        posYKeyframes: [
          { time: 0, value: 100 },
          { time: 1, value: 300 },
        ],
        scale: [200, 100],
        rotation: 0,
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
      {
        index: 2,
        name: "SeparatedStatic",
        anchor: [0, 0],
        dimensionsSeparated: true,
        posX: 600,
        posY: 200,
        scale: [100, 100],
        rotation: 0,
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
    ]);

    // set_anchor on separated keyframed layer: dax=50, day=25, sx=2, sy=1 => dx=100, dy=25
    const anchorRes = env.dispatch(AE_METHODS.LAYOUT, {
      action: "set_anchor",
      layerIndex: 1,
      anchorPreset: "center",
    });
    expect(anchorRes.ok).toBe(true);
    const p1 = env.propsByIndex.get(1)!;
    expect(p1.position.setValueCalls).toEqual([]);
    expect(p1.posX.keyValue(1)).toBeCloseTo(300, 5);
    expect(p1.posX.keyValue(2)).toBeCloseTo(500, 5);
    expect(p1.posY.keyValue(1)).toBeCloseTo(125, 5);
    expect(p1.posY.keyValue(2)).toBeCloseTo(325, 5);

    // align_layers on separated static layer to left of comp with marginPx=40
    const alignRes = env.dispatch(AE_METHODS.LAYOUT, {
      action: "align_layers",
      layerIndex: 2,
      align: "left",
      reference: "comp",
      marginPx: 40,
    });
    expect(alignRes.ok).toBe(true);
    const p2 = env.propsByIndex.get(2)!;
    expect(p2.position.setValueCalls).toEqual([]);
    expect(p2.posX.value).toBeCloseTo(40, 5);
    expect(p2.posY.value).toBeCloseTo(200, 5);
  });

  it("Review Focus #2: align_layers inverts rotated+scaled parent chain matrix, handles safe_title/safe_action/selection, and fails cleanly on singular 0% parent scale", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "ParentScaledRotated",
        anchor: [0, 0],
        position: [500, 300],
        scale: [200, 50],
        rotation: 90,
        rect: { left: 0, top: 0, width: 100, height: 100 },
      },
      {
        index: 2,
        name: "ChildCard",
        anchor: [0, 0],
        position: [100, 100],
        scale: [100, 100],
        rotation: 0,
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
      {
        index: 3,
        name: "Standalone",
        anchor: [0, 0],
        position: [500, 500],
        rect: { left: 0, top: 0, width: 200, height: 100 },
      },
    ]);
    env.layersByIndex.get(2)!.parent = env.layersByIndex.get(1)!;

    // Align parented ChildCard to comp center (960, 540)
    const alignChild = env.dispatch(AE_METHODS.LAYOUT, {
      action: "align_layers",
      layerIndex: 2,
      align: "center",
      reference: "comp",
    });
    expect(alignChild.ok).toBe(true);

    // Verify ChildCard compBounds center is now (960, 540)!
    const verifyBounds = env.dispatch(AE_METHODS.LAYOUT, {
      action: "get_bounds",
      layerIndex: 2,
    });
    const parsedBounds = AeLayoutResultSchema.parse(verifyBounds.data);
    expect(parsedBounds.bounds?.[0]?.compBounds.centerX).toBeCloseTo(960, 4);
    expect(parsedBounds.bounds?.[0]?.compBounds.centerY).toBeCloseTo(540, 4);

    // Align Standalone to safe_title left with marginPx=20 -> safe_title.left = 192, +20 = 212
    const alignSafe = env.dispatch(AE_METHODS.LAYOUT, {
      action: "align_layers",
      layerIndex: 3,
      align: "left",
      reference: "safe_title",
      marginPx: 20,
    });
    expect(alignSafe.ok).toBe(true);
    expect((env.propsByIndex.get(3)!.position.value as number[])[0]).toBeCloseTo(212, 4);

    // Singular 0% parent scale -> must fail cleanly with ERR_HOST_EXECUTION without writing NaN/Infinity
    const singularEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "ZeroScaleParent",
        anchor: [0, 0],
        position: [500, 300],
        scale: [0, 100],
        rotation: 0,
        rect: { left: 0, top: 0, width: 100, height: 100 },
      },
      {
        index: 2,
        name: "ChildOfZero",
        anchor: [0, 0],
        position: [120, 80],
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
    ]);
    singularEnv.layersByIndex.get(2)!.parent = singularEnv.layersByIndex.get(1)!;

    const singularRes = singularEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "align_layers",
      layerIndex: 2,
      align: "left",
      reference: "comp",
    });
    expect(singularRes.ok).toBe(false);
    expect(singularRes.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(singularEnv.propsByIndex.get(2)!.position.value).toEqual([120, 80]);
  });

  it("supports distribute_layers (even gaps/centers and fixed spacingPx) and resize_comp (none/fit/fill + locked warning)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. distribute_layers even gaps across 3 layers (sorted by centerX)
    const distEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "A",
        position: [0, 100],
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
      {
        index: 2,
        name: "B",
        position: [150, 100],
        rect: { left: 0, top: 0, width: 200, height: 50 },
      },
      {
        index: 3,
        name: "C",
        position: [500, 100],
        rect: { left: 0, top: 0, width: 100, height: 50 },
      },
    ]);
    // totalSpan = 600 - 0 = 600, sumSizes = 100+200+100 = 400, gap = 100 => B.left = 200
    const distGaps = distEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "distribute_layers",
      layerIndices: [3, 1, 2],
      axis: "horizontal",
      mode: "gaps",
    });
    expect(distGaps.ok).toBe(true);
    expect((distEnv.propsByIndex.get(2)!.position.value as number[])[0]).toBeCloseTo(200, 5);

    // Fixed spacingPx=25 in gaps mode for 2 layers: A=[0..100], B placed at 125
    const distFixed = distEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "distribute_layers",
      layerIndices: [1, 2],
      axis: "horizontal",
      mode: "gaps",
      spacingPx: 25,
    });
    expect(distFixed.ok).toBe(true);
    expect((distEnv.propsByIndex.get(2)!.position.value as number[])[0]).toBeCloseTo(125, 5);

    // 2. resize_comp with scaleLayers: "fit", anchorPin: "center", locked layer warning, parented layer skipped, separated pos supported
    const resizeEnv = createLayoutVmHarness(
      bundle,
      [
        {
          index: 1,
          name: "RootLayer",
          position: [1920, 540],
          scale: [100, 100, 100],
          rect: { left: 0, top: 0, width: 100, height: 100 },
        },
        {
          index: 2,
          name: "ChildLayer",
          position: [50, 50],
          scale: [100, 100],
          rect: { left: 0, top: 0, width: 50, height: 50 },
        },
        {
          index: 3,
          name: "LockedLayer",
          position: [960, 540],
          locked: true,
          rect: { left: 0, top: 0, width: 100, height: 100 },
        },
        {
          index: 4,
          name: "SeparatedRoot",
          dimensionsSeparated: true,
          posX: 960,
          posY: 1080,
          scale: [100, 100],
          rect: { left: 0, top: 0, width: 100, height: 100 },
        },
      ],
      { width: 1920, height: 1080 },
    );
    resizeEnv.layersByIndex.get(2)!.parent = resizeEnv.layersByIndex.get(1)!;

    // 1920x1080 -> 1080x1920, fit => k = min(1080/1920, 1920/1080) = 0.5625
    // anchorOld = [960, 540], anchorNew = [540, 960]
    // RootLayer [1920, 540] -> [540 + 960*0.5625, 960 + 0] = [1080, 960], scale -> [56.25, 56.25, 100]
    // SeparatedRoot [960, 1080] -> [540, 960 + 540*0.5625] = [540, 1263.75]
    const resizeRes = resizeEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "resize_comp",
      width: 1080,
      height: 1920,
      anchorPin: "center",
      scaleLayers: "fit",
    });
    expect(resizeRes.ok).toBe(true);
    const parsedResize = AeLayoutResultSchema.parse(resizeRes.data);
    expect(parsedResize.compWidth).toBe(1080);
    expect(parsedResize.compHeight).toBe(1920);
    expect(parsedResize.warnings.some((w) => w.includes("LockedLayer"))).toBe(true);

    expect(resizeEnv.comp.width).toBe(1080);
    expect(resizeEnv.comp.height).toBe(1920);
    expect((resizeEnv.propsByIndex.get(1)!.position.value as number[])[0]).toBeCloseTo(1080, 4);
    expect((resizeEnv.propsByIndex.get(1)!.position.value as number[])[1]).toBeCloseTo(960, 4);
    expect(resizeEnv.propsByIndex.get(1)!.scale.value).toEqual([56.25, 56.25, 100]);
    // Child layer untouched by resize_comp (inherits parent transform)
    expect(resizeEnv.propsByIndex.get(2)!.position.value).toEqual([50, 50]);
    // Locked layer untouched
    expect(resizeEnv.propsByIndex.get(3)!.position.value).toEqual([960, 540]);
    // Separated root layer updated via Position_0 / Position_1
    expect(resizeEnv.propsByIndex.get(4)!.posX.value).toBeCloseTo(540, 4);
    expect(resizeEnv.propsByIndex.get(4)!.posY.value).toBeCloseTo(1263.75, 4);
  });

  it("supports ae.layout inside ae.batch_execute without opening nested undo groups", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "Card",
        anchor: [0, 0],
        position: [100, 100],
        rect: { left: 0, top: 0, width: 200, height: 100 },
      },
    ]);

    const batchRes = env.dispatch(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: layout batch",
      steps: [
        {
          id: "anchor",
          method: AE_METHODS.LAYOUT,
          params: { action: "set_anchor", layerIndex: 1, anchorPreset: "center" },
        },
        {
          id: "align",
          method: AE_METHODS.LAYOUT,
          params: { action: "align_layers", layerIndex: 1, align: "center", reference: "comp" },
        },
      ],
    });
    expect(batchRes.ok).toBe(true);
    expect(env.undoEvents).toEqual(["begin:Pulse: layout batch", "end"]);
    expect(env.propsByIndex.get(1)!.anchor.value).toEqual([100, 50]);
    expect(env.propsByIndex.get(1)!.position.value).toEqual([960, 540]);
  });

  it("handles parent cycle guard, multi-level parent chain, selection/safe_action alignment, centers distribution, selectedLayers fallback, and preserveVisualPosition:false", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Cycle guard: cyclic parent chain does not hang
    const cycleEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "P1",
        position: [100, 50],
        rect: { left: 0, top: 0, width: 50, height: 50 },
      },
      {
        index: 2,
        name: "P2",
        position: [20, 30],
        rect: { left: 0, top: 0, width: 50, height: 50 },
      },
    ]);
    cycleEnv.layersByIndex.get(1)!.parent = cycleEnv.layersByIndex.get(2)!;
    cycleEnv.layersByIndex.get(2)!.parent = cycleEnv.layersByIndex.get(1)!;
    const cycleRes = cycleEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "get_bounds",
      layerIndex: 1,
    });
    expect(cycleRes.ok).toBe(true);

    // 2. selectedLayers fallback + error when none specified & none selected
    const selEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "SelectedA",
        position: [100, 100],
        rect: { left: 0, top: 0, width: 100, height: 40 },
        selected: true,
      },
      {
        index: 2,
        name: "SelectedB",
        position: [300, 260],
        rect: { left: 0, top: 0, width: 100, height: 40 },
        selected: true,
      },
    ]);
    // Align selectedLayers to selection right -> both right edges become 400
    const alignSel = selEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "align_layers",
      align: "right",
      reference: "selection",
    });
    expect(alignSel.ok).toBe(true);
    expect((selEnv.propsByIndex.get(1)!.position.value as number[])[0]).toBeCloseTo(300, 5);
    expect((selEnv.propsByIndex.get(2)!.position.value as number[])[0]).toBeCloseTo(300, 5);

    // No target layers and empty selectedLayers -> ERR_HOST_EXECUTION
    selEnv.comp.selectedLayers.length = 0;
    const noTargetErr = selEnv.dispatch(AE_METHODS.LAYOUT, { action: "get_bounds" });
    expect(noTargetErr.ok).toBe(false);
    expect(noTargetErr.error?.code).toBe("ERR_HOST_EXECUTION");

    // 3. set_anchor with explicit anchorPoint and preserveVisualPosition: false
    const anchorNoPreserve = selEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "set_anchor",
      layerIndex: 1,
      anchorPoint: [25, 15],
      preserveVisualPosition: false,
    });
    expect(anchorNoPreserve.ok).toBe(true);
    expect(selEnv.propsByIndex.get(1)!.anchor.value).toEqual([25, 15]);
    expect((selEnv.propsByIndex.get(1)!.position.value as number[])[0]).toBeCloseTo(300, 5);

    // 4. distribute_layers vertical centers (even across 3 layers + error for 2 layers without spacingPx)
    const distVertEnv = createLayoutVmHarness(bundle, [
      {
        index: 1,
        name: "Top",
        position: [100, 0],
        rect: { left: 0, top: 0, width: 100, height: 100 },
      },
      {
        index: 2,
        name: "Mid",
        position: [100, 80],
        rect: { left: 0, top: 0, width: 100, height: 40 },
      },
      {
        index: 3,
        name: "Bot",
        position: [100, 400],
        rect: { left: 0, top: 0, width: 100, height: 100 },
      },
    ]);
    // Centers: Top=50, Bot=450 -> Mid target center = 250 -> Mid top = 230
    const distCenters = distVertEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "distribute_layers",
      layerIndices: [1, 2, 3],
      axis: "vertical",
      mode: "centers",
    });
    expect(distCenters.ok).toBe(true);
    expect((distVertEnv.propsByIndex.get(2)!.position.value as number[])[1]).toBeCloseTo(230, 5);

    const tooFewErr = distVertEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "distribute_layers",
      layerIndices: [1, 2],
      axis: "vertical",
    });
    expect(tooFewErr.ok).toBe(false);
    expect(tooFewErr.error?.code).toBe("ERR_INVALID_PARAMS");

    // 5. resize_comp with scaleLayers: "fill", keyframed Position & Scale
    const fillEnv = createLayoutVmHarness(
      bundle,
      [
        {
          index: 1,
          name: "KeyedRoot",
          position: [960, 540],
          positionKeyframes: [
            { time: 0, value: [960, 540] },
            { time: 1, value: [1920, 1080] },
          ],
          scale: [100, 100],
          scaleKeyframes: [
            { time: 0, value: [100, 100] },
            { time: 1, value: [200, 200] },
          ],
          rect: { left: 0, top: 0, width: 100, height: 100 },
        },
      ],
      { width: 1920, height: 1080 },
    );
    // 1920x1080 -> 3840x1080, anchorPin: top_left (0,0), fill => k = max(2, 1) = 2
    const fillRes = fillEnv.dispatch(AE_METHODS.LAYOUT, {
      action: "resize_comp",
      width: 3840,
      height: 1080,
      anchorPin: "top_left",
      scaleLayers: "fill",
    });
    expect(fillRes.ok).toBe(true);
    const kp = fillEnv.propsByIndex.get(1)!;
    expect(kp.position.keyValue(1)).toEqual([1920, 1080]);
    expect(kp.position.keyValue(2)).toEqual([3840, 2160]);
    expect(kp.scale.keyValue(1)).toEqual([200, 200]);
    expect(kp.scale.keyValue(2)).toEqual([400, 400]);
  });
});

interface MockShapePropNode {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  value?: unknown;
  numKeys?: number;
  children?: MockShapePropNode[];
  setValue?: (v: unknown) => void;
  setValueAtTime?: (t: number, v: unknown) => void;
  addProperty?: (matchName: string) => MockShapePropNode;
  property?: (indexOrName: number | string) => MockShapePropNode | null;
  remove?: () => void;
  readonly numProperties?: number;
}

function createShapeOpsVmHarness(
  bundle: string,
  options?: {
    onExecuteCommand?: (
      cmdId: number,
      ctx: { comp: Record<string, unknown>; layers: Array<Record<string, unknown>> },
    ) => void;
  },
) {
  const PropertyTypeConst = { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 };
  const TrackMatteTypeConst = {
    NO_TRACK_MATTE: 5012,
    ALPHA: 5013,
    ALPHA_INVERTED: 5014,
    LUMA: 5015,
    LUMA_INVERTED: 5016,
  };

  function makeProp(matchName: string, name: string, initialValue: unknown = 0): MockShapePropNode {
    const node: MockShapePropNode = {
      name,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyTypeConst.PROPERTY,
      value: initialValue,
      numKeys: 0,
      setValue(v: unknown) {
        node.value = v;
      },
      setValueAtTime(_t: number, v: unknown) {
        node.value = v;
      },
      property() {
        return null;
      },
    };
    return node;
  }

  function makeGroup(
    matchName: string,
    name: string,
    initialChildren: MockShapePropNode[] = [],
  ): MockShapePropNode {
    const children: MockShapePropNode[] = [...initialChildren];
    const reindex = () => {
      children.forEach((c, idx) => {
        c.propertyIndex = idx + 1;
      });
    };
    reindex();

    const group: MockShapePropNode = {
      name,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyTypeConst.NAMED_GROUP,
      children,
      get numProperties() {
        return children.length;
      },
      property(indexOrName: number | string): MockShapePropNode | null {
        if (typeof indexOrName === "number") {
          return children[indexOrName - 1] ?? null;
        }
        return children.find((c) => c.matchName === indexOrName || c.name === indexOrName) ?? null;
      },
      addProperty(childMatchName: string): MockShapePropNode {
        let created: MockShapePropNode;
        if (childMatchName === "ADBE Vector Group") {
          const innerContents = makeGroup("ADBE Vectors Group", "Contents");
          const groupTransform = makeGroup("ADBE Vector Transform Group", "Transform", [
            makeProp("ADBE Vector Anchor", "Anchor Point", [0, 0]),
            makeProp("ADBE Vector Position", "Position", [0, 0]),
            makeProp("ADBE Vector Scale", "Scale", [100, 100]),
            makeProp("ADBE Vector Rotation", "Rotation", 0),
            makeProp("ADBE Vector Group Opacity", "Opacity", 100),
            makeProp("ADBE Vector Skew", "Skew", 0),
            makeProp("ADBE Vector Skew Axis", "Skew Axis", 0),
          ]);
          created = makeGroup("ADBE Vector Group", `Group ${children.length + 1}`, [
            innerContents,
            groupTransform,
          ]);
        } else if (childMatchName === "ADBE Vector Shape - Rect") {
          created = makeGroup(childMatchName, "Rectangle Path 1", [
            makeProp("ADBE Vector Rect Size", "Size", [100, 100]),
            makeProp("ADBE Vector Rect Position", "Position", [0, 0]),
            makeProp("ADBE Vector Rect Roundness", "Roundness", 0),
          ]);
        } else if (childMatchName === "ADBE Vector Shape - Ellipse") {
          created = makeGroup(childMatchName, "Ellipse Path 1", [
            makeProp("ADBE Vector Ellipse Size", "Size", [100, 100]),
            makeProp("ADBE Vector Ellipse Position", "Position", [0, 0]),
          ]);
        } else if (childMatchName === "ADBE Vector Shape - Star") {
          created = makeGroup(childMatchName, "Polystar Path 1", [
            makeProp("ADBE Vector Star Type", "Type", 1),
            makeProp("ADBE Vector Star Points", "Points", 5),
            makeProp("ADBE Vector Star Position", "Position", [0, 0]),
            makeProp("ADBE Vector Star Outer Radius", "Outer Radius", 50),
            makeProp("ADBE Vector Star Inner Radius", "Inner Radius", 25),
          ]);
        } else if (childMatchName === "ADBE Vector Shape - Group") {
          created = makeGroup(childMatchName, "Path 1", [
            makeProp("ADBE Vector Shape", "Path", null),
          ]);
        } else if (childMatchName === "ADBE Vector Graphic - Fill") {
          created = makeGroup(childMatchName, "Fill 1", [
            makeProp("ADBE Vector Fill Color", "Color", [1, 1, 1]),
            makeProp("ADBE Vector Fill Opacity", "Opacity", 100),
          ]);
        } else if (childMatchName === "ADBE Vector Graphic - Stroke") {
          const dashes = makeGroup("ADBE Vector Stroke Dashes", "Dashes");
          created = makeGroup(childMatchName, "Stroke 1", [
            makeProp("ADBE Vector Stroke Color", "Color", [1, 1, 1]),
            makeProp("ADBE Vector Stroke Width", "Stroke Width", 2),
            makeProp("ADBE Vector Stroke Opacity", "Opacity", 100),
            makeProp("ADBE Vector Stroke Line Cap", "Line Cap", 1),
            makeProp("ADBE Vector Stroke Line Join", "Line Join", 1),
            makeProp("ADBE Vector Stroke Miter Limit", "Miter Limit", 4),
            dashes,
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Trim") {
          created = makeGroup(childMatchName, "Trim Paths 1", [
            makeProp("ADBE Vector Trim Start", "Start", 0),
            makeProp("ADBE Vector Trim End", "End", 100),
            makeProp("ADBE Vector Trim Offset", "Offset", 0),
            makeProp("ADBE Vector Trim Type", "Trim Multiple Shapes", 1),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Repeater") {
          const repTransform = makeGroup("ADBE Vector Repeater Transform", "Transform", [
            makeProp("ADBE Vector Repeater Anchor", "Anchor Point", [0, 0]),
            makeProp("ADBE Vector Repeater Position", "Position", [100, 0]),
            makeProp("ADBE Vector Repeater Scale", "Scale", [100, 100]),
            makeProp("ADBE Vector Repeater Rotation", "Rotation", 0),
            makeProp("ADBE Vector Repeater Opacity 1", "Start Opacity", 100),
            makeProp("ADBE Vector Repeater Opacity 2", "End Opacity", 100),
          ]);
          created = makeGroup(childMatchName, "Repeater 1", [
            makeProp("ADBE Vector Repeater Copies", "Copies", 3),
            makeProp("ADBE Vector Repeater Offset", "Offset", 0),
            makeProp("ADBE Vector Repeater Order", "Composite", 1),
            repTransform,
          ]);
        } else if (childMatchName === "ADBE Vector Filter - RC") {
          created = makeGroup(childMatchName, "Round Corners 1", [
            makeProp("ADBE Vector RoundCorner Radius", "Radius", 10),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Merge") {
          created = makeGroup(childMatchName, "Merge Paths 1", [
            makeProp("ADBE Vector Merge Type", "Mode", 1),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Offset") {
          created = makeGroup(childMatchName, "Offset Paths 1", [
            makeProp("ADBE Vector Offset Amount", "Amount", 10),
            makeProp("ADBE Vector Offset Line Join", "Line Join", 1),
            makeProp("ADBE Vector Offset Miter Limit", "Miter Limit", 4),
            makeProp("ADBE Vector Offset Copies", "Copies", 1),
            makeProp("ADBE Vector Offset Copy Offset", "Copy Offset", 0),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Roughen") {
          created = makeGroup(childMatchName, "Wiggle Paths 1", [
            makeProp("ADBE Vector Roughen Size", "Size", 10),
            makeProp("ADBE Vector Roughen Detail", "Detail", 10),
            makeProp("ADBE Vector Roughen Points", "Points", 1),
            makeProp("ADBE Vector Temporal Freq", "Wiggles/Second", 2),
            makeProp("ADBE Vector Correlation", "Correlation", 50),
            makeProp("ADBE Vector Temporal Phase", "Temporal Phase", 0),
            makeProp("ADBE Vector Spatial Phase", "Spatial Phase", 0),
            makeProp("ADBE Vector Random Seed", "Random Seed", 0),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Wiggler") {
          const wigTransform = makeGroup("ADBE Vector Wiggler Transform", "Transform", [
            makeProp("ADBE Vector Wiggler Anchor", "Anchor Point", [0, 0]),
            makeProp("ADBE Vector Wiggler Position", "Position", [0, 0]),
            makeProp("ADBE Vector Wiggler Scale", "Scale", [100, 100]),
            makeProp("ADBE Vector Wiggler Rotation", "Rotation", 0),
          ]);
          created = makeGroup(childMatchName, "Wiggle Transform 1", [
            makeProp("ADBE Vector Wiggler Freq", "Wiggles/Second", 2),
            makeProp("ADBE Vector Wiggler Correlation", "Correlation", 50),
            makeProp("ADBE Vector Wiggler Temporal Phase", "Temporal Phase", 0),
            makeProp("ADBE Vector Wiggler Spatial Phase", "Spatial Phase", 0),
            makeProp("ADBE Vector Wiggler Random Seed", "Random Seed", 0),
            wigTransform,
          ]);
        } else if (childMatchName === "ADBE Vector Filter - PB") {
          created = makeGroup(childMatchName, "Pucker & Bloat 1", [
            makeProp("ADBE Vector PuckerBloat Amount", "Amount", 10),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Twist") {
          created = makeGroup(childMatchName, "Twist 1", [
            makeProp("ADBE Vector Twist Angle", "Angle", 0),
            makeProp("ADBE Vector Twist Center", "Center", [0, 0]),
          ]);
        } else if (childMatchName === "ADBE Vector Filter - Zigzag") {
          created = makeGroup(childMatchName, "Zig Zag 1", [
            makeProp("ADBE Vector Zigzag Size", "Size", 10),
            makeProp("ADBE Vector Zigzag Detail", "Ridges per segment", 5),
            makeProp("ADBE Vector Zigzag Points", "Points", 1),
          ]);
        } else if (
          childMatchName.startsWith("ADBE Vector Stroke Dash") ||
          childMatchName.startsWith("ADBE Vector Stroke Gap") ||
          childMatchName === "ADBE Vector Stroke Offset"
        ) {
          created = makeProp(childMatchName, childMatchName, 0);
        } else {
          created = makeGroup(childMatchName, childMatchName);
        }

        created.remove = () => {
          const idx = children.indexOf(created);
          if (idx >= 0) {
            children.splice(idx, 1);
            reindex();
          }
        };
        children.push(created);
        reindex();
        return created;
      },
    };
    return group;
  }

  function CompItemCtor() {}
  function ShapeLayerCtor() {}
  function TextLayerCtor() {}
  function AVLayerCtor() {}
  function CameraLayerCtor() {}
  function LightLayerCtor() {}
  function ShapeCtor(this: Record<string, unknown>) {
    this.vertices = [];
    this.inTangents = [];
    this.outTangents = [];
    this.closed = true;
  }

  const layers: Array<Record<string, unknown>> = [];
  const undoEvents: string[] = [];
  const commandCalls: Array<{ cmdId: number; selectedAtCall: string[] }> = [];
  let viewerOpenedCount = 0;

  function reindexLayers() {
    layers.forEach((l, i) => {
      l.index = i + 1;
    });
  }

  function makeLayer(
    kind: "shape" | "text" | "vector_av" | "solid" | "null" | "adjustment" | "camera" | "light",
    name: string,
    opts?: { selected?: boolean; threeDLayer?: boolean; trackMatteType?: number },
  ): Record<string, unknown> {
    let ctor: new () => Record<string, unknown> = AVLayerCtor as unknown as new () => Record<
      string,
      unknown
    >;
    if (kind === "shape") ctor = ShapeLayerCtor as unknown as new () => Record<string, unknown>;
    else if (kind === "text") ctor = TextLayerCtor as unknown as new () => Record<string, unknown>;
    else if (kind === "camera")
      ctor = CameraLayerCtor as unknown as new () => Record<string, unknown>;
    else if (kind === "light")
      ctor = LightLayerCtor as unknown as new () => Record<string, unknown>;

    const layer = Object.create(ctor.prototype) as Record<string, unknown>;
    const transform = makeGroup("ADBE Transform Group", "Transform", [
      makeProp("ADBE Anchor Point", "Anchor Point", [960, 540]),
      makeProp("ADBE Position", "Position", [960, 540]),
      makeProp("ADBE Scale", "Scale", [100, 100]),
      makeProp("ADBE Rotate Z", "Rotation", 0),
      makeProp("ADBE Opacity", "Opacity", 100),
    ]);
    const effects = makeGroup("ADBE Effect Parade", "Effects");
    const layerStyles = makeGroup("ADBE Layer Styles", "Layer Styles", [
      makeGroup("dropShadow/enabled", "Drop Shadow", [
        makeProp("dropShadow/opacity", "Opacity", 75),
        makeProp("dropShadow/distance", "Distance", 5),
        makeProp("dropShadow/blur", "Size", 5),
      ]),
      makeGroup("innerShadow/enabled", "Inner Shadow", [
        makeProp("innerShadow/opacity", "Opacity", 75),
      ]),
      makeGroup("outerGlow/enabled", "Outer Glow", [makeProp("outerGlow/opacity", "Opacity", 75)]),
      makeGroup("innerGlow/enabled", "Inner Glow", [makeProp("innerGlow/opacity", "Opacity", 75)]),
      makeGroup("bevelEmboss/enabled", "Bevel and Emboss", [
        makeProp("bevelEmboss/depth", "Depth", 100),
      ]),
      makeGroup("chromeFX/enabled", "Satin", [makeProp("chromeFX/opacity", "Opacity", 50)]),
      makeGroup("solidFill/enabled", "Color Overlay", [
        makeProp("solidFill/color", "Color", [1, 0, 0]),
        makeProp("solidFill/opacity", "Opacity", 100),
      ]),
      makeGroup("gradientFill/enabled", "Gradient Overlay", [
        makeProp("gradientFill/opacity", "Opacity", 100),
      ]),
      makeGroup("frameFX/enabled", "Stroke", [
        makeProp("frameFX/size", "Size", 3),
        makeProp("frameFX/color", "Color", [1, 1, 1]),
      ]),
    ]);
    const rootVectors = kind === "shape" ? makeGroup("ADBE Root Vectors Group", "Contents") : null;

    layer.index = layers.length + 1;
    layer.name = name;
    layer.enabled = true;
    layer.inPoint = 0;
    layer.outPoint = 10;
    layer.startTime = 0;
    layer.parent = null;
    layer.selected = Boolean(opts?.selected);
    layer.threeDLayer = Boolean(opts?.threeDLayer);
    layer.trackMatteType = opts?.trackMatteType ?? TrackMatteTypeConst.NO_TRACK_MATTE;
    layer.nullLayer = kind === "null";
    layer.adjustmentLayer = kind === "adjustment";
    layer.source =
      kind === "solid"
        ? { id: 100, name: "Solid", mainSource: { color: [0, 0, 0] } }
        : kind === "vector_av"
          ? { id: 101, name: "Logo.ai", mainSource: {} }
          : null;
    layer._transform = transform;
    layer._rootVectors = rootVectors;
    layer._layerStyles = layerStyles;
    layer.numProperties = 3;
    layer.property = (key: number | string) => {
      if (key === "ADBE Root Vectors Group" || key === "Contents") return rootVectors;
      if (key === "ADBE Transform Group" || key === "Transform") return transform;
      if (key === "ADBE Effect Parade") return effects;
      if (key === "ADBE Layer Styles") return layerStyles;
      return null;
    };
    return layer;
  }

  const comp = Object.create(CompItemCtor.prototype) as Record<string, unknown>;
  comp.id = 1;
  comp.name = "ShapeComp";
  comp.width = 1920;
  comp.height = 1080;
  comp.frameRate = 30;
  comp.duration = 10;
  comp.pixelAspect = 1;
  comp.time = 0;
  Object.defineProperty(comp, "numLayers", {
    get: () => layers.length,
    enumerable: true,
  });
  Object.defineProperty(comp, "selectedLayers", {
    get: () => layers.filter((l) => l.selected === true),
    enumerable: true,
  });
  comp.layer = (idx: number) => layers[idx - 1] ?? null;
  comp.openInViewer = () => {
    viewerOpenedCount += 1;
    return true;
  };
  comp.layers = {
    addShape() {
      const created = makeLayer("shape", `Shape Layer ${layers.length + 1}`);
      layers.unshift(created);
      reindexLayers();
      return created;
    },
  };

  const vmCtx = vm.createContext({
    $: { global: {} },
    app: {
      version: "25.1.0",
      project: {
        file: { name: "Demo.aep", fsName: "C:\\Demo.aep" },
        numItems: 1,
        activeItem: comp,
        item: (idx: number) => (idx === 1 ? comp : null),
        itemByID: (id: number) => (id === 1 ? comp : null),
      },
      beginUndoGroup: (name: string) => undoEvents.push(`begin:${name}`),
      endUndoGroup: () => undoEvents.push("end"),
      executeCommand: (cmdId: number) => {
        const selectedAtCall = layers.filter((l) => l.selected === true).map((l) => String(l.name));
        commandCalls.push({ cmdId, selectedAtCall });
        if (options?.onExecuteCommand) {
          options.onExecuteCommand(cmdId, { comp, layers });
          reindexLayers();
          return;
        }
        if (cmdId === 3781 || cmdId === 3973) {
          const target = layers.find((l) => l.selected === true);
          const created = makeLayer("shape", `${String(target?.name ?? "Converted")} Outlines`, {
            selected: true,
          });
          layers.forEach((l) => {
            l.selected = false;
          });
          layers.unshift(created);
          reindexLayers();
        }
      },
    },
    CompItem: CompItemCtor,
    ShapeLayer: ShapeLayerCtor,
    TextLayer: TextLayerCtor,
    AVLayer: AVLayerCtor,
    CameraLayer: CameraLayerCtor,
    LightLayer: LightLayerCtor,
    Shape: ShapeCtor,
    PropertyType: PropertyTypeConst,
    TrackMatteType: TrackMatteTypeConst,
  });
  vm.runInContext(bundle, vmCtx);

  return {
    comp,
    layers,
    makeLayer,
    addExistingLayer(
      kind: "shape" | "text" | "vector_av" | "solid" | "null" | "adjustment" | "camera" | "light",
      name: string,
      opts?: { selected?: boolean; threeDLayer?: boolean; trackMatteType?: number },
    ) {
      const l = makeLayer(kind, name, opts);
      layers.push(l);
      reindexLayers();
      return l;
    },
    undoEvents,
    commandCalls,
    getViewerOpenedCount: () => viewerOpenedCount,
    TrackMatteTypeConst,
    dispatch: (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        (vmCtx.__pulseAeDispatch as (payload: string) => string)(
          JSON.stringify({ method, params }),
        ),
      ) as { ok: boolean; data?: unknown; error?: { code: string; message: string } },
  };
}

describe("ae.shape_ops host, operators, conversion, layer styles, and batching (Task 2.2)", () => {
  it("classifies ae.shape_ops as mutate in resolveAeMethodTier and AeCepHostAdapter", async () => {
    expect(resolveAeMethodTier(AE_METHODS.SHAPE_OPS)).toBe("mutate");
    for (const action of [
      "add_group",
      "add_operator",
      "set_stroke_style",
      "create_from_text",
      "create_from_vector",
      "apply_layer_style",
      "$step0.action",
    ]) {
      expect(resolveAeMethodTier(AE_METHODS.SHAPE_OPS, { action })).toBe("mutate");
    }

    const evalScript = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          action: "add_group",
          compName: "ShapeComp",
          layer: {
            index: 1,
            name: "Vector",
            layerType: "shape",
            enabled: true,
            inPoint: 0,
            outPoint: 10,
            startTime: 0,
            parentIndex: null,
            effectMatchNames: [],
          },
          groupsAdded: ["Front"],
          operatorsAdded: [],
          appliedStyleParams: [],
          warnings: [],
        },
      }),
    );
    const adapter = new AeCepHostAdapter({ evalScript });

    await expect(
      adapter.execute(
        AE_METHODS.SHAPE_OPS,
        {
          action: "add_group",
          createLayer: true,
          groups: [{ name: "Front", shapes: [{ type: "rect", size: [100, 100] }] }],
        },
        { ...defaultCtx, tier: "read" },
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

    await expect(
      adapter.execute(
        AE_METHODS.SHAPE_OPS,
        {
          action: "add_group",
          createLayer: true,
          groups: [{ name: "Front", shapes: [{ type: "rect", size: [100, 100] }] }],
        },
        { ...defaultCtx, tier: "mutate" },
      ),
    ).resolves.toMatchObject({ action: "add_group", groupsAdded: ["Front"] });
  });

  it("Review Focus #1: refuses unscriptable ADBE Vector Grad Colors / G-Fill / G-Stroke in host BEFORE mutation or undo group", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createShapeOpsVmHarness(bundle);
    env.addExistingLayer("shape", "ExistingShape");

    const payloads: Array<Record<string, unknown>> = [
      {
        action: "add_group",
        createLayer: true,
        newLayerName: "ShouldNotExist",
        groups: [
          {
            name: "GradFillGroup",
            shapes: [{ type: "rect", size: [100, 100] }],
            fill: { fillType: "gradient" },
          },
        ],
      },
      {
        action: "add_group",
        layerIndex: 1,
        groups: [
          {
            name: "GradStrokeGroup",
            shapes: [{ type: "rect", size: [100, 100] }],
            stroke: { strokeType: "gradient", width: 4 },
          },
        ],
      },
      {
        action: "set_stroke_style",
        layerIndex: 1,
        stroke: { strokeType: "gradient", width: 3 },
      },
      {
        action: "add_operator",
        layerIndex: 1,
        rawMatchName: "ADBE Vector Grad Colors",
        operators: [{ type: "trim_paths" }],
      },
      {
        action: "add_operator",
        layerIndex: 1,
        rawMatchName: "ADBE Vector Graphic - G-Fill",
        operators: [{ type: "trim_paths" }],
      },
      {
        action: "add_operator",
        layerIndex: 1,
        rawMatchName: "ADBE Vector Graphic - G-Stroke",
        operators: [{ type: "trim_paths" }],
      },
    ];

    for (const payload of payloads) {
      const res = env.dispatch(AE_METHODS.SHAPE_OPS, payload);
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("ERR_INVALID_PARAMS");
      expect(res.error?.message).toContain("ADBE Vector Grad Colors");
      expect(res.error?.message).toContain("ADBE Ramp");
    }

    expect(env.undoEvents).toEqual([]);
    expect(env.layers).toHaveLength(1);
    const rootVectors = env.layers[0]!._rootVectors as MockShapePropNode;
    expect(rootVectors.numProperties).toBe(0);
  });

  it("supports add_group with front-to-back ordering, originCompTopLeft, all 5 primitives, fill/stroke/dashes, group operators, and group transform", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createShapeOpsVmHarness(bundle);

    const res = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_group",
      createLayer: true,
      newLayerName: "HeroIcon",
      originCompTopLeft: true,
      groups: [
        {
          name: "FrontLayer",
          shapes: [
            { type: "rect", name: "Card", size: [300, 120], position: [150, 60], roundness: 20 },
            { type: "ellipse", name: "Dot", size: [24, 24], position: [20, 20] },
            {
              type: "star",
              name: "Spark",
              points: 6,
              outerRadius: 40,
              innerRadius: 18,
              position: [80, 30],
            },
            { type: "polygon", name: "Hex", points: 6, outerRadius: 30, position: [220, 60] },
            {
              type: "path",
              name: "Arc",
              vertices: [
                [0, 0],
                [100, 0],
              ],
              inTangents: [
                [0, 0],
                [-20, 0],
              ],
              outTangents: [
                [20, 0],
                [0, 0],
              ],
              closed: false,
            },
          ],
          fill: { color: [0.1, 0.5, 1], opacity: 90 },
          stroke: {
            color: [1, 1, 1],
            width: 4,
            opacity: 80,
            lineCap: "round",
            lineJoin: "bevel",
            miterLimit: 6,
            dashes: [10, 5, 2, 5],
            dashOffset: 3,
          },
          operators: [{ type: "round_corners", name: "Soften", radius: 8 }],
          transform: {
            anchorPoint: [10, 10],
            position: [200, 300],
            scale: [120, 120],
            rotation: 15,
            opacity: 95,
            skew: 5,
            skewAxis: 45,
          },
        },
        {
          name: "BackLayer",
          shapes: [{ type: "rect", size: [400, 200] }],
          fill: { color: [0.05, 0.05, 0.08], opacity: 100 },
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(env.undoEvents).toEqual(["begin:Pulse: ae.shape_ops", "end"]);
    const parsed = AeShapeOpsResultSchema.parse(res.data);
    expect(parsed.layer.name).toBe("HeroIcon");
    expect(parsed.groupsAdded).toEqual(["FrontLayer", "BackLayer"]);
    expect(parsed.operatorsAdded).toEqual(["Soften"]);

    const layer = env.layers[0]!;
    const layerTransform = layer._transform as MockShapePropNode;
    expect(layerTransform.property?.("ADBE Anchor Point")?.value).toEqual([0, 0]);
    expect(layerTransform.property?.("ADBE Position")?.value).toEqual([0, 0]);

    const rootVectors = layer._rootVectors as MockShapePropNode;
    expect(rootVectors.numProperties).toBe(2);
    const frontGroup = rootVectors.property?.(1);
    const backGroup = rootVectors.property?.(2);
    expect(frontGroup?.name).toBe("FrontLayer");
    expect(backGroup?.name).toBe("BackLayer");

    const frontContents = frontGroup?.property?.("ADBE Vectors Group");
    // 5 primitives + 1 fill + 1 stroke + 1 operator = 8 items
    expect(frontContents?.numProperties).toBe(8);
    expect(frontContents?.property?.(1)?.property?.("ADBE Vector Rect Roundness")?.value).toBe(20);
    expect(frontContents?.property?.(3)?.property?.("ADBE Vector Star Type")?.value).toBe(1);
    expect(frontContents?.property?.(4)?.property?.("ADBE Vector Star Type")?.value).toBe(2);
    const pathVal = frontContents?.property?.(5)?.property?.("ADBE Vector Shape")?.value as {
      vertices: number[][];
      inTangents: number[][];
      outTangents: number[][];
      closed: boolean;
    };
    expect(pathVal.vertices).toEqual([
      [0, 0],
      [100, 0],
    ]);
    expect(pathVal.inTangents).toEqual([
      [0, 0],
      [-20, 0],
    ]);
    expect(pathVal.outTangents).toEqual([
      [20, 0],
      [0, 0],
    ]);
    expect(pathVal.closed).toBe(false);

    const stroke = frontContents?.property?.("ADBE Vector Graphic - Stroke");
    expect(stroke?.property?.("ADBE Vector Stroke Line Cap")?.value).toBe(2);
    expect(stroke?.property?.("ADBE Vector Stroke Line Join")?.value).toBe(3);
    expect(stroke?.property?.("ADBE Vector Stroke Miter Limit")?.value).toBe(6);
    const dashes = stroke?.property?.("ADBE Vector Stroke Dashes");
    expect(dashes?.property?.("ADBE Vector Stroke Dash 1")?.value).toBe(10);
    expect(dashes?.property?.("ADBE Vector Stroke Gap 1")?.value).toBe(5);
    expect(dashes?.property?.("ADBE Vector Stroke Dash 2")?.value).toBe(2);
    expect(dashes?.property?.("ADBE Vector Stroke Gap 2")?.value).toBe(5);
    expect(dashes?.property?.("ADBE Vector Stroke Offset")?.value).toBe(3);

    const grpTf = frontGroup?.property?.("ADBE Vector Transform Group");
    expect(grpTf?.property?.("ADBE Vector Anchor")?.value).toEqual([10, 10]);
    expect(grpTf?.property?.("ADBE Vector Position")?.value).toEqual([200, 300]);
    expect(grpTf?.property?.("ADBE Vector Scale")?.value).toEqual([120, 120]);
    expect(grpTf?.property?.("ADBE Vector Rotation")?.value).toBe(15);
    expect(grpTf?.property?.("ADBE Vector Group Opacity")?.value).toBe(95);
    expect(grpTf?.property?.("ADBE Vector Skew")?.value).toBe(5);
    expect(grpTf?.property?.("ADBE Vector Skew Axis")?.value).toBe(45);
  });

  it("supports all 10 vector shape operators with exact AE matchNames and properties (group-targeted and root-targeted)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createShapeOpsVmHarness(bundle);
    const shapeLayer = env.addExistingLayer("shape", "AllOps");

    // Add a group first
    const grpRes = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_group",
      layerIndex: 1,
      groups: [{ name: "TargetGroup", shapes: [{ type: "rect", size: [100, 100] }] }],
    });
    expect(grpRes.ok).toBe(true);

    const opsRes = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_operator",
      layerIndex: 1,
      groupName: "TargetGroup",
      operators: [
        { type: "trim_paths", start: 10, end: 80, offset: 45, trimMultipleShapes: "individually" },
        {
          type: "repeater",
          copies: 6,
          offset: 1,
          composite: "above",
          startOpacity: 100,
          endOpacity: 10,
          transform: { anchorPoint: [5, 5], position: [50, 0], scale: [90, 90], rotation: 30 },
        },
        { type: "round_corners", radius: 12 },
        { type: "merge_paths", mergeMode: "exclude_intersections" },
        {
          type: "offset_paths",
          amount: 8,
          lineJoin: "round",
          miterLimit: 5,
          copies: 3,
          copyOffset: 2,
        },
        {
          type: "wiggle_paths",
          size: 14,
          detail: 6,
          points: "smooth",
          wigglesPerSecond: 3,
          correlation: 60,
          temporalPhase: 20,
          spatialPhase: 40,
          randomSeed: 7,
        },
        {
          type: "wiggle_transform",
          wigglesPerSecond: 4,
          correlation: 75,
          temporalPhase: 10,
          spatialPhase: 15,
          randomSeed: 9,
          transform: { anchorPoint: [2, 2], position: [12, 8], scale: [110, 95], rotation: 18 },
        },
        { type: "pucker_bloat", amount: -25 },
        { type: "twist", angle: 90, center: [10, -10] },
        { type: "zig_zag", size: 6, ridgesPerSegment: 9, points: "smooth" },
      ],
    });
    expect(opsRes.ok).toBe(true);
    const parsedOps = AeShapeOpsResultSchema.parse(opsRes.data);
    expect(parsedOps.operatorsAdded).toHaveLength(10);

    const rootVectors = shapeLayer._rootVectors as MockShapePropNode;
    const contents = rootVectors.property?.("TargetGroup")?.property?.("ADBE Vectors Group");
    expect(
      contents?.property?.("ADBE Vector Filter - Trim")?.property?.("ADBE Vector Trim Type")?.value,
    ).toBe(2);
    expect(
      contents?.property?.("ADBE Vector Filter - Trim")?.property?.("ADBE Vector Trim Start")
        ?.value,
    ).toBe(10);
    expect(
      contents?.property?.("ADBE Vector Filter - Trim")?.property?.("ADBE Vector Trim End")?.value,
    ).toBe(80);
    expect(
      contents?.property?.("ADBE Vector Filter - Trim")?.property?.("ADBE Vector Trim Offset")
        ?.value,
    ).toBe(45);

    const rep = contents?.property?.("ADBE Vector Filter - Repeater");
    expect(rep?.property?.("ADBE Vector Repeater Copies")?.value).toBe(6);
    expect(rep?.property?.("ADBE Vector Repeater Order")?.value).toBe(2);
    const repTf = rep?.property?.("ADBE Vector Repeater Transform");
    expect(repTf?.property?.("ADBE Vector Repeater Position")?.value).toEqual([50, 0]);
    expect(repTf?.property?.("ADBE Vector Repeater Opacity 1")?.value).toBe(100);
    expect(repTf?.property?.("ADBE Vector Repeater Opacity 2")?.value).toBe(10);

    expect(
      contents?.property?.("ADBE Vector Filter - RC")?.property?.("ADBE Vector RoundCorner Radius")
        ?.value,
    ).toBe(12);
    expect(
      contents?.property?.("ADBE Vector Filter - Merge")?.property?.("ADBE Vector Merge Type")
        ?.value,
    ).toBe(5);
    const off = contents?.property?.("ADBE Vector Filter - Offset");
    expect(off?.property?.("ADBE Vector Offset Amount")?.value).toBe(8);
    expect(off?.property?.("ADBE Vector Offset Line Join")?.value).toBe(2);
    expect(off?.property?.("ADBE Vector Offset Copies")?.value).toBe(3);
    expect(off?.property?.("ADBE Vector Offset Copy Offset")?.value).toBe(2);

    const rough = contents?.property?.("ADBE Vector Filter - Roughen");
    expect(rough?.property?.("ADBE Vector Roughen Size")?.value).toBe(14);
    expect(rough?.property?.("ADBE Vector Roughen Detail")?.value).toBe(6);
    expect(rough?.property?.("ADBE Vector Roughen Points")?.value).toBe(2);
    expect(rough?.property?.("ADBE Vector Temporal Freq")?.value).toBe(3);
    expect(rough?.property?.("ADBE Vector Random Seed")?.value).toBe(7);

    const wig = contents?.property?.("ADBE Vector Filter - Wiggler");
    expect(wig?.property?.("ADBE Vector Wiggler Freq")?.value).toBe(4);
    expect(
      wig?.property?.("ADBE Vector Wiggler Transform")?.property?.("ADBE Vector Wiggler Rotation")
        ?.value,
    ).toBe(18);

    expect(
      contents?.property?.("ADBE Vector Filter - PB")?.property?.("ADBE Vector PuckerBloat Amount")
        ?.value,
    ).toBe(-25);
    const twist = contents?.property?.("ADBE Vector Filter - Twist");
    expect(twist?.property?.("ADBE Vector Twist Angle")?.value).toBe(90);
    expect(twist?.property?.("ADBE Vector Twist Center")?.value).toEqual([10, -10]);
    const zig = contents?.property?.("ADBE Vector Filter - Zigzag");
    expect(zig?.property?.("ADBE Vector Zigzag Size")?.value).toBe(6);
    expect(zig?.property?.("ADBE Vector Zigzag Detail")?.value).toBe(9);
    expect(zig?.property?.("ADBE Vector Zigzag Points")?.value).toBe(2);

    // Root-targeted operator when neither groupName nor groupIndex is provided
    const rootOpRes = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_operator",
      layerIndex: 1,
      operators: [{ type: "trim_paths", start: 0, end: 50 }],
    });
    expect(rootOpRes.ok).toBe(true);
    expect(rootVectors.property?.("ADBE Vector Filter - Trim")).not.toBeNull();
  });

  it("updates stroke style and replaces dashes cleanly in set_stroke_style, failing cleanly when no stroke exists", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createShapeOpsVmHarness(bundle);
    const shapeLayer = env.addExistingLayer("shape", "Stroked");

    // Group without stroke -> set_stroke_style must fail with ERR_HOST_EXECUTION
    env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_group",
      layerIndex: 1,
      groups: [{ name: "NoStroke", shapes: [{ type: "rect", size: [100, 100] }] }],
    });
    const noStrokeErr = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "set_stroke_style",
      layerIndex: 1,
      groupName: "NoStroke",
      stroke: { width: 5 },
    });
    expect(noStrokeErr.ok).toBe(false);
    expect(noStrokeErr.error?.code).toBe("ERR_HOST_EXECUTION");

    // Group with initial stroke & dashes -> update style and replace dashes
    env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_group",
      layerIndex: 1,
      groups: [
        {
          name: "WithStroke",
          shapes: [{ type: "rect", size: [100, 100] }],
          stroke: { color: [0, 0, 0], width: 2, dashes: [20, 10, 5, 10] },
        },
      ],
    });
    const updateRes = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "set_stroke_style",
      layerIndex: 1,
      groupName: "WithStroke",
      stroke: {
        color: [0.2, 0.8, 1],
        width: 8,
        opacity: 65,
        lineCap: "projecting",
        lineJoin: "miter",
        miterLimit: 10,
        dashes: [15, 5],
        dashOffset: 4,
      },
    });
    expect(updateRes.ok).toBe(true);
    const rootVectors = shapeLayer._rootVectors as MockShapePropNode;
    const stroke = rootVectors
      .property?.("WithStroke")
      ?.property?.("ADBE Vectors Group")
      ?.property?.("ADBE Vector Graphic - Stroke");
    expect(stroke?.property?.("ADBE Vector Stroke Width")?.value).toBe(8);
    expect(stroke?.property?.("ADBE Vector Stroke Line Cap")?.value).toBe(3);
    expect(stroke?.property?.("ADBE Vector Stroke Line Join")?.value).toBe(1);
    const dashes = stroke?.property?.("ADBE Vector Stroke Dashes");
    expect(dashes?.numProperties).toBe(3);
    expect(dashes?.property?.("ADBE Vector Stroke Dash 1")?.value).toBe(15);
    expect(dashes?.property?.("ADBE Vector Stroke Gap 1")?.value).toBe(5);
    expect(dashes?.property?.("ADBE Vector Stroke Offset")?.value).toBe(4);
    expect(dashes?.property?.("ADBE Vector Stroke Dash 2")).toBeNull();
  });

  it("uses setValueAtTime(comp.time, ...) in set_stroke_style when a stroke property is keyframed (numKeys > 0)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createShapeOpsVmHarness(bundle);
    const shapeLayer = env.addExistingLayer("shape", "AnimatedStroke");
    env.comp.time = 1.75;

    env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "add_group",
      layerIndex: 1,
      groups: [
        {
          name: "KeyedGroup",
          shapes: [{ type: "rect", size: [200, 120] }],
          stroke: { color: [1, 1, 1], width: 3 },
        },
      ],
    });

    const rootVectors = shapeLayer._rootVectors as MockShapePropNode;
    const stroke = rootVectors
      .property?.("KeyedGroup")
      ?.property?.("ADBE Vectors Group")
      ?.property?.("ADBE Vector Graphic - Stroke");
    const widthProp = stroke?.property?.("ADBE Vector Stroke Width");
    expect(widthProp).toBeTruthy();

    const setAtTimeCalls: Array<{ time: number; value: unknown }> = [];
    widthProp!.numKeys = 2;
    widthProp!.setValue = () => {
      throw new Error("AE Error: Cannot call setValue() on a property with keyframes");
    };
    widthProp!.setValueAtTime = (t: number, v: unknown) => {
      setAtTimeCalls.push({ time: t, value: v });
      widthProp!.value = v;
    };

    const res = env.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "set_stroke_style",
      layerIndex: 1,
      groupName: "KeyedGroup",
      stroke: { width: 12 },
    });

    expect(res.ok).toBe(true);
    expect(setAtTimeCalls).toEqual([{ time: 1.75, value: 12 }]);
    expect(widthProp!.value).toBe(12);
  });

  it("Review Focus #2: isolates & restores selection on create_from_text (3781), create_from_vector (3973), and apply_layer_style (9000-9008), rejects wrong layer types, checks numLayers, and emits 3D/track-matte warnings", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Incompatible layer type rejected BEFORE touching selection or calling executeCommand
    const typeEnv = createShapeOpsVmHarness(bundle);
    const textLayer = typeEnv.addExistingLayer("text", "Title", { selected: true });
    const shapeLayer = typeEnv.addExistingLayer("shape", "Box", { selected: false });
    const solidLayer = typeEnv.addExistingLayer("solid", "BG", { selected: true });
    const camLayer = typeEnv.addExistingLayer("camera", "Cam", { selected: false });
    const nullLayer = typeEnv.addExistingLayer("null", "Ctrl", { selected: false });
    const vectorLayer = typeEnv.addExistingLayer("vector_av", "Logo.ai", { selected: false });

    const badText = typeEnv.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "create_from_text",
      layerName: "Box",
    });
    expect(badText.ok).toBe(false);
    expect(badText.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(typeEnv.commandCalls).toEqual([]);
    expect(textLayer.selected).toBe(true);
    expect(solidLayer.selected).toBe(true);
    expect(camLayer.selected).toBe(false);
    expect(nullLayer.selected).toBe(false);
    expect(shapeLayer.selected).toBe(false);

    for (const wrongName of ["Title", "Box", "BG", "Cam", "Ctrl"]) {
      const badVec = typeEnv.dispatch(AE_METHODS.SHAPE_OPS, {
        action: "create_from_vector",
        layerName: wrongName,
      });
      expect(badVec.ok).toBe(false);
      expect(badVec.error?.code).toBe("ERR_INVALID_PARAMS");
    }
    expect(typeEnv.commandCalls).toEqual([]);
    expect(textLayer.selected).toBe(true);
    expect(solidLayer.selected).toBe(true);
    expect(camLayer.selected).toBe(false);
    expect(nullLayer.selected).toBe(false);

    // 2. Valid create_from_text (3781) isolates selection, opens viewer, verifies numLayers increased, restores selection
    const textConv = typeEnv.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "create_from_text",
      layerName: "Title",
    });
    expect(textConv.ok).toBe(true);
    expect(typeEnv.getViewerOpenedCount()).toBe(1);
    expect(typeEnv.commandCalls[0]).toEqual({ cmdId: 3781, selectedAtCall: ["Title"] });
    const parsedTextConv = AeShapeOpsResultSchema.parse(textConv.data);
    expect(parsedTextConv.layer.layerType).toBe("shape");
    expect(parsedTextConv.layer.name).toBe("Title Outlines");
    // Original layers' selection restored!
    expect(textLayer.selected).toBe(true);
    expect(solidLayer.selected).toBe(true);
    expect(vectorLayer.selected).toBe(false);

    // 3. Valid create_from_vector (3973)
    const vecConv = typeEnv.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "create_from_vector",
      layerName: "Logo.ai",
    });
    expect(vecConv.ok).toBe(true);
    expect(typeEnv.commandCalls[1]).toEqual({ cmdId: 3973, selectedAtCall: ["Logo.ai"] });
    expect(textLayer.selected).toBe(true);
    expect(solidLayer.selected).toBe(true);
    expect(vectorLayer.selected).toBe(false);

    // 4. executeCommand fails to add a layer -> throws ERR_HOST_EXECUTION AND still restores selection
    const noOpEnv = createShapeOpsVmHarness(bundle, {
      onExecuteCommand: () => {
        // Does nothing — numLayers does not increase!
      },
    });
    const t1 = noOpEnv.addExistingLayer("text", "Title", { selected: false });
    const s1 = noOpEnv.addExistingLayer("solid", "BG", { selected: true });
    const failedConv = noOpEnv.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "create_from_text",
      layerName: "Title",
    });
    expect(failedConv.ok).toBe(false);
    expect(failedConv.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(t1.selected).toBe(false);
    expect(s1.selected).toBe(true);

    // 5. apply_layer_style (9000..9008): sets styleParams, emits 3D + Track Matte warnings, restores selection, rejects unknown styleParam
    const styleEnv = createShapeOpsVmHarness(bundle);
    const hero = styleEnv.addExistingLayer("shape", "Hero3DMatte", {
      selected: false,
      threeDLayer: true,
      trackMatteType: styleEnv.TrackMatteTypeConst.ALPHA,
    });
    const other = styleEnv.addExistingLayer("solid", "Other", { selected: true });

    const styleRes = styleEnv.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "apply_layer_style",
      layerName: "Hero3DMatte",
      layerStyle: "drop_shadow",
      styleParams: {
        "dropShadow/opacity": 55,
        distance: 14,
      },
    });
    expect(styleRes.ok).toBe(true);
    expect(styleEnv.commandCalls[0]).toEqual({ cmdId: 9000, selectedAtCall: ["Hero3DMatte"] });
    const parsedStyle = AeShapeOpsResultSchema.parse(styleRes.data);
    expect(parsedStyle.appliedLayerStyle).toBe("drop_shadow");
    expect(parsedStyle.appliedStyleParams).toEqual(["dropShadow/opacity", "distance"]);
    expect(parsedStyle.warnings.some((w) => w.includes("3D"))).toBe(true);
    expect(parsedStyle.warnings.some((w) => w.includes("Track Matte"))).toBe(true);
    expect(hero.selected).toBe(false);
    expect(other.selected).toBe(true);

    const dropShadowGrp = (hero._layerStyles as MockShapePropNode).property?.("dropShadow/enabled");
    expect(dropShadowGrp?.property?.("dropShadow/opacity")?.value).toBe(55);
    expect(dropShadowGrp?.property?.("dropShadow/distance")?.value).toBe(14);

    // Unknown styleParam throws ERR_INVALID_PARAMS and restores selection
    const badParamRes = styleEnv.dispatch(AE_METHODS.SHAPE_OPS, {
      action: "apply_layer_style",
      layerName: "Hero3DMatte",
      layerStyle: "stroke",
      styleParams: { nonexistentParam: 99 },
    });
    expect(badParamRes.ok).toBe(false);
    expect(badParamRes.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(styleEnv.commandCalls[1]).toEqual({ cmdId: 9008, selectedAtCall: ["Hero3DMatte"] });
    expect(hero.selected).toBe(false);
    expect(other.selected).toBe(true);
  });

  it("supports ae.shape_ops inside ae.batch_execute without opening nested undo groups", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createShapeOpsVmHarness(bundle);

    const batchRes = env.dispatch(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: shape batch",
      steps: [
        {
          id: "badge",
          method: AE_METHODS.SHAPE_OPS,
          params: {
            action: "add_group",
            createLayer: true,
            newLayerName: "Badge",
            groups: [
              {
                name: "Ring",
                shapes: [{ type: "ellipse", size: [120, 120] }],
                stroke: { color: [1, 1, 1], width: 4 },
              },
            ],
          },
        },
        {
          id: "trim",
          method: AE_METHODS.SHAPE_OPS,
          params: {
            action: "add_operator",
            layerIndex: "$badge.layer.index",
            groupName: "Ring",
            operators: [{ type: "trim_paths", start: 0, end: 75 }],
          },
        },
      ],
    });

    expect(batchRes.ok).toBe(true);
    expect(env.undoEvents).toEqual(["begin:Pulse: shape batch", "end"]);
    const rootVectors = env.layers[0]!._rootVectors as MockShapePropNode;
    const trim = rootVectors
      .property?.("Ring")
      ?.property?.("ADBE Vectors Group")
      ?.property?.("ADBE Vector Filter - Trim");
    expect(trim?.property?.("ADBE Vector Trim End")?.value).toBe(75);
  });
});

interface MockScene3dProp {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  propertyValueType: number;
  value: unknown;
  numKeys: number;
  expressionEnabled: boolean;
  expression: string;
  keys: Array<{
    time: number;
    value: unknown;
    inInterp?: number;
    outInterp?: number;
    inEase?: Array<{ speed: number; influence: number }>;
    outEase?: Array<{ speed: number; influence: number }>;
    spatialAutoBezier?: boolean;
    spatialContinuous?: boolean;
    inSpatialTangent?: number[];
    outSpatialTangent?: number[];
  }>;
  setValue(v: unknown): void;
  setValueAtTime(t: number, v: unknown): void;
  valueAtTime(t: number, preExpr: boolean): unknown;
  nearestKeyIndex(t: number): number;
  setInterpolationTypeAtKey(k: number, inType: number, outType?: number): void;
  setTemporalEaseAtKey(
    k: number,
    inEase: Array<{ speed: number; influence: number }>,
    outEase: Array<{ speed: number; influence: number }>,
  ): void;
  setSpatialAutoBezierAtKey(k: number, flag: boolean): void;
  setSpatialContinuousAtKey(k: number, flag: boolean): void;
  setSpatialTangentsAtKey(k: number, inTan: number[], outTan: number[]): void;
  property(key: string | number): MockScene3dProp | null;
}

interface MockScene3dGroup {
  name: string;
  matchName: string;
  propertyIndex: number;
  propertyType: number;
  numProperties: number;
  children: Record<string, MockScene3dProp>;
  property(key: string | number): MockScene3dProp | null;
}

interface MockScene3dLayer {
  index: number;
  name: string;
  enabled: boolean;
  inPoint: number;
  outPoint: number;
  startTime: number;
  parent: MockScene3dLayer | null;
  nullLayer?: boolean;
  threeDLayer?: boolean;
  autoOrient?: number;
  lightType?: number;
  selected?: boolean;
  numProperties: number;
  property(key: string | number): MockScene3dGroup | MockScene3dProp | null;
  _transform: MockScene3dGroup;
  _cameraOpts?: MockScene3dGroup;
  _lightOpts?: MockScene3dGroup;
  _parentAtLastPosSet?: MockScene3dLayer | null;
}

function createScene3dVmHarness(
  bundle: string,
  options?: { renderer?: string; renderers?: string[] },
) {
  const PropertyTypeConst = { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 };
  const PropertyValueTypeConst = {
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
  const KeyframeInterpolationTypeConst = { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 };
  const AutoOrientTypeConst = {
    NO_AUTO_ORIENT: 4212,
    ALONG_PATH: 4213,
    CAMERA_OR_POINT_OF_INTEREST: 4214,
  };
  const LightTypeConst = { PARALLEL: 4412, SPOT: 4413, POINT: 4414, AMBIENT: 4415 };

  function CompItemCtor() {}
  function CameraLayerCtor() {}
  function LightLayerCtor() {}
  function AVLayerCtor() {}
  function TextLayerCtor() {}
  function ShapeLayerCtor() {}

  const makeProp = (
    name: string,
    matchName: string,
    valueType: number,
    initialValue: unknown,
  ): MockScene3dProp => {
    const prop: MockScene3dProp = {
      name,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyTypeConst.PROPERTY,
      propertyValueType: valueType,
      value: initialValue,
      numKeys: 0,
      expressionEnabled: false,
      expression: "",
      keys: [],
      setValue(v: unknown) {
        this.value = v;
      },
      setValueAtTime(t: number, v: unknown) {
        const isSpatial =
          valueType === PropertyValueTypeConst.ThreeD_SPATIAL ||
          valueType === PropertyValueTypeConst.TwoD_SPATIAL;
        const autoTan = valueType === PropertyValueTypeConst.TwoD_SPATIAL ? [12, -8] : [12, -8, 4];
        const existing = this.keys.find((k) => Math.abs(k.time - t) < 1e-6);
        if (existing) {
          existing.value = v;
        } else {
          this.keys.push({
            time: t,
            value: v,
            ...(isSpatial
              ? {
                  spatialAutoBezier: true,
                  spatialContinuous: true,
                  inSpatialTangent: [...autoTan],
                  outSpatialTangent: [...autoTan],
                }
              : {}),
          });
          this.keys.sort((a, b) => a.time - b.time);
        }
        this.numKeys = this.keys.length;
        this.value = v;
      },
      valueAtTime(t: number) {
        if (this.keys.length === 0) {
          return this.value;
        }
        let best = this.keys[0]!;
        let bestDist = Math.abs(best.time - t);
        for (const k of this.keys) {
          const d = Math.abs(k.time - t);
          if (d < bestDist) {
            best = k;
            bestDist = d;
          }
        }
        return best.value;
      },
      nearestKeyIndex(t: number) {
        if (this.keys.length === 0) {
          return 0;
        }
        let bestIdx = 1;
        let bestDist = Math.abs(this.keys[0]!.time - t);
        for (let i = 0; i < this.keys.length; i += 1) {
          const d = Math.abs(this.keys[i]!.time - t);
          if (d < bestDist) {
            bestIdx = i + 1;
            bestDist = d;
          }
        }
        return bestIdx;
      },
      setInterpolationTypeAtKey(k: number, inType: number, outType?: number) {
        const entry = this.keys[k - 1];
        if (entry) {
          entry.inInterp = inType;
          entry.outInterp = outType ?? inType;
        }
      },
      setTemporalEaseAtKey(
        k: number,
        inEase: Array<{ speed: number; influence: number }>,
        outEase: Array<{ speed: number; influence: number }>,
      ) {
        const entry = this.keys[k - 1];
        if (entry) {
          entry.inEase = inEase;
          entry.outEase = outEase;
        }
      },
      setSpatialAutoBezierAtKey(k: number, flag: boolean) {
        const entry = this.keys[k - 1];
        if (entry) {
          entry.spatialAutoBezier = flag;
        }
      },
      setSpatialContinuousAtKey(k: number, flag: boolean) {
        const entry = this.keys[k - 1];
        if (entry) {
          entry.spatialContinuous = flag;
        }
      },
      setSpatialTangentsAtKey(k: number, inTan: number[], outTan: number[]) {
        const entry = this.keys[k - 1];
        if (entry) {
          entry.inSpatialTangent = [...inTan];
          entry.outSpatialTangent = [...outTan];
        }
      },
      property() {
        return null;
      },
    };
    return prop;
  };

  const makeGroup = (
    name: string,
    matchName: string,
    props: MockScene3dProp[],
  ): MockScene3dGroup => {
    const children: Record<string, MockScene3dProp> = {};
    props.forEach((p, idx) => {
      p.propertyIndex = idx + 1;
      children[p.matchName] = p;
      children[p.name] = p;
    });
    return {
      name,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyTypeConst.NAMED_GROUP,
      numProperties: props.length,
      children,
      property(key: string | number) {
        if (typeof key === "number") {
          return props[key - 1] ?? null;
        }
        return children[key] ?? null;
      },
    };
  };

  const layers: MockScene3dLayer[] = [];
  const undoEvents: string[] = [];

  const reindex = () => {
    layers.forEach((l, i) => {
      l.index = i + 1;
    });
    comp.numLayers = layers.length;
  };

  const makeLayer = (
    kind: "camera" | "light" | "null" | "solid" | "text",
    name: string,
    opts?: { position?: number[]; threeDLayer?: boolean; lightType?: number; autoOrient?: number },
  ): MockScene3dLayer => {
    const defaultPos =
      opts?.position ??
      (kind === "camera" ? [960, 540, -1500] : kind === "light" ? [960, 540, -800] : [960, 540, 0]);
    const transform = makeGroup("Transform", "ADBE Transform Group", [
      makeProp(
        kind === "camera" || kind === "light" ? "Point of Interest" : "Anchor Point",
        "ADBE Anchor Point",
        PropertyValueTypeConst.ThreeD_SPATIAL,
        [960, 540, 0],
      ),
      makeProp("Position", "ADBE Position", PropertyValueTypeConst.ThreeD_SPATIAL, defaultPos),
      makeProp("Orientation", "ADBE Orientation", PropertyValueTypeConst.ThreeD, [0, 0, 0]),
      makeProp("X Rotation", "ADBE Rotate X", PropertyValueTypeConst.OneD, 0),
      makeProp("Y Rotation", "ADBE Rotate Y", PropertyValueTypeConst.OneD, 0),
      makeProp("Z Rotation", "ADBE Rotate Z", PropertyValueTypeConst.OneD, 0),
      makeProp("Opacity", "ADBE Opacity", PropertyValueTypeConst.OneD, 100),
    ]);

    const cameraOpts =
      kind === "camera"
        ? makeGroup("Camera Options", "ADBE Camera Options Group", [
            makeProp("Zoom", "ADBE Camera Zoom", PropertyValueTypeConst.OneD, 2666.67),
            makeProp(
              "Depth of Field",
              "ADBE Camera Depth of Field",
              PropertyValueTypeConst.OneD,
              0,
            ),
            makeProp(
              "Focus Distance",
              "ADBE Camera Focus Distance",
              PropertyValueTypeConst.OneD,
              1500,
            ),
            makeProp("Aperture", "ADBE Camera Aperture", PropertyValueTypeConst.OneD, 50),
            makeProp("Blur Level", "ADBE Camera Blur Level", PropertyValueTypeConst.OneD, 100),
          ])
        : undefined;

    const lightOpts =
      kind === "light"
        ? makeGroup("Light Options", "ADBE Light Options Group", [
            makeProp("Intensity", "ADBE Light Intensity", PropertyValueTypeConst.OneD, 100),
            makeProp("Color", "ADBE Light Color", PropertyValueTypeConst.COLOR, [1, 1, 1]),
            makeProp("Cone Angle", "ADBE Light Cone Angle", PropertyValueTypeConst.OneD, 90),
            makeProp("Cone Feather", "ADBE Light Cone Feather", PropertyValueTypeConst.OneD, 50),
            makeProp("Falloff", "ADBE Light falloffType", PropertyValueTypeConst.OneD, 1),
            makeProp("Radius", "ADBE Light falloffStart", PropertyValueTypeConst.OneD, 500),
            makeProp(
              "Falloff Distance",
              "ADBE Light falloffDistance",
              PropertyValueTypeConst.OneD,
              500,
            ),
            makeProp("Casts Shadows", "ADBE Casts Shadows", PropertyValueTypeConst.OneD, 0),
            makeProp(
              "Shadow Darkness",
              "ADBE Light Shadow Darkness",
              PropertyValueTypeConst.OneD,
              100,
            ),
            makeProp(
              "Shadow Diffusion",
              "ADBE Light Shadow Diffusion",
              PropertyValueTypeConst.OneD,
              0,
            ),
          ])
        : undefined;

    let currentParent: MockScene3dLayer | null = null;
    const getWorldPos = (l: MockScene3dLayer): [number, number, number] => {
      const local = (l._transform.property("ADBE Position")?.value as number[] | undefined) ?? [
        0, 0, 0,
      ];
      const base: [number, number, number] = [local[0] ?? 0, local[1] ?? 0, local[2] ?? 0];
      if (!l.parent) {
        return base;
      }
      const pWorld = getWorldPos(l.parent);
      return [base[0] + pWorld[0], base[1] + pWorld[1], base[2] + pWorld[2]];
    };

    const layer: MockScene3dLayer = {
      index: 1,
      name,
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      startTime: 0,
      get parent(): MockScene3dLayer | null {
        return currentParent;
      },
      set parent(nextParent: MockScene3dLayer | null) {
        // Mirror After Effects parent coordinate-space conversion (preserve world position)
        const worldBefore = getWorldPos(layer);
        currentParent = nextParent;
        const posP = transform.property("ADBE Position");
        if (posP) {
          if (nextParent) {
            const pWorld = getWorldPos(nextParent);
            posP.value = [
              worldBefore[0] - pWorld[0],
              worldBefore[1] - pWorld[1],
              worldBefore[2] - pWorld[2],
            ];
          } else {
            posP.value = [worldBefore[0], worldBefore[1], worldBefore[2]];
          }
        }
      },
      nullLayer: kind === "null",
      threeDLayer: opts?.threeDLayer ?? (kind === "camera" || kind === "light" ? false : false),
      autoOrient:
        opts?.autoOrient ??
        (kind === "camera" ? AutoOrientTypeConst.CAMERA_OR_POINT_OF_INTEREST : undefined),
      lightType: opts?.lightType ?? (kind === "light" ? LightTypeConst.SPOT : undefined),
      selected: false,
      numProperties: 3,
      _transform: transform,
      _cameraOpts: cameraOpts,
      _lightOpts: lightOpts,
      _parentAtLastPosSet: null,
      property(key: string | number) {
        if (key === "ADBE Transform Group" || key === "Transform") return transform;
        if (cameraOpts && (key === "ADBE Camera Options Group" || key === "Camera Options")) {
          return cameraOpts;
        }
        if (lightOpts && (key === "ADBE Light Options Group" || key === "Light Options")) {
          return lightOpts;
        }
        return null;
      },
    };

    const posPropRef = transform.property("ADBE Position");
    if (posPropRef) {
      const origSetValue = posPropRef.setValue.bind(posPropRef);
      posPropRef.setValue = (v: unknown) => {
        layer._parentAtLastPosSet = layer.parent;
        origSetValue(v);
      };
    }

    if (kind === "camera") Object.setPrototypeOf(layer, CameraLayerCtor.prototype);
    else if (kind === "light") Object.setPrototypeOf(layer, LightLayerCtor.prototype);
    else if (kind === "text") Object.setPrototypeOf(layer, TextLayerCtor.prototype);
    else Object.setPrototypeOf(layer, AVLayerCtor.prototype);
    return layer;
  };

  const comp: Record<string, unknown> = {
    id: 1,
    name: "Scene3DComp",
    width: 1920,
    height: 1080,
    frameRate: 30,
    duration: 10,
    pixelAspect: 1,
    time: 0,
    numLayers: 0,
    renderer: options?.renderer ?? "ADBE Advanced 3d",
    renderers: options?.renderers ?? ["ADBE Advanced 3d", "ADBE Ernst", "ADBE Picasso"],
    resolutionFactor: [1, 1],
    get selectedLayers() {
      return layers.filter((l) => l.selected === true);
    },
    layer: (idx: number) => layers[idx - 1] ?? null,
    layers: {
      addCamera(name: string, center: number[]) {
        const cam = makeLayer("camera", name, { position: [center[0]!, center[1]!, -1500] });
        layers.unshift(cam);
        reindex();
        return cam;
      },
      addLight(name: string, center: number[]) {
        const light = makeLayer("light", name, { position: [center[0]!, center[1]!, -800] });
        layers.unshift(light);
        reindex();
        return light;
      },
      addNull(duration: number) {
        const n = makeLayer("null", `Null ${layers.length + 1}`);
        n.outPoint = duration;
        layers.unshift(n);
        reindex();
        return n;
      },
    },
  };
  Object.setPrototypeOf(comp, CompItemCtor.prototype);

  const vmCtx = vm.createContext({
    $: { global: {} },
    app: {
      version: "25.1.0",
      project: {
        file: { name: "Scene3D.aep", fsName: "C:\\Scene3D.aep" },
        numItems: 1,
        activeItem: comp,
        item: (idx: number) => (idx === 1 ? comp : null),
        itemByID: (id: number) => (id === 1 ? comp : null),
      },
      beginUndoGroup: (name: string) => undoEvents.push(`begin:${name}`),
      endUndoGroup: () => undoEvents.push("end"),
    },
    CompItem: CompItemCtor,
    CameraLayer: CameraLayerCtor,
    LightLayer: LightLayerCtor,
    AVLayer: AVLayerCtor,
    TextLayer: TextLayerCtor,
    ShapeLayer: ShapeLayerCtor,
    PropertyType: PropertyTypeConst,
    PropertyValueType: PropertyValueTypeConst,
    KeyframeInterpolationType: KeyframeInterpolationTypeConst,
    AutoOrientType: AutoOrientTypeConst,
    LightType: LightTypeConst,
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

  return {
    comp,
    layers,
    undoEvents,
    AutoOrientTypeConst,
    LightTypeConst,
    KeyframeInterpolationTypeConst,
    addExistingLayer(
      kind: "camera" | "light" | "null" | "solid" | "text",
      name: string,
      opts?: {
        position?: number[];
        threeDLayer?: boolean;
        lightType?: number;
        autoOrient?: number;
      },
    ) {
      const l = makeLayer(kind, name, opts);
      layers.push(l);
      reindex();
      return l;
    },
    dispatch: (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        (vmCtx.__pulseAeDispatch as (payload: string) => string)(
          JSON.stringify({ method, params }),
        ),
      ) as { ok: boolean; data?: unknown; error?: { code: string; message: string } },
  };
}

describe("ae.scene_3d host, camera rigs, lights, and comp 3D renderer (Task 2.3)", () => {
  it("Review Focus #5: classifies ae.scene_3d dynamically (inspect_scene -> read, everything else -> mutate) in resolveAeMethodTier and AeCepHostAdapter", async () => {
    expect(resolveAeMethodTier(AE_METHODS.SCENE_3D, { action: "inspect_scene" })).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.SCENE_3D)).toBe("mutate");
    expect(resolveAeMethodTier(AE_METHODS.SCENE_3D, {})).toBe("mutate");
    for (const action of [
      "set_comp_renderer",
      "setup_camera",
      "camera_move",
      "setup_light",
      "$s1.action",
    ]) {
      expect(resolveAeMethodTier(AE_METHODS.SCENE_3D, { action })).toBe("mutate");
    }

    const evalScript = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          action: "inspect_scene",
          compName: "Scene3DComp",
          renderer: "ADBE Advanced 3d",
          availableRenderers: ["ADBE Advanced 3d", "ADBE Ernst", "ADBE Picasso"],
          cameras: [],
          lights: [],
          threeDLayers: [],
          rigLayers: [],
          appliedFields: [],
          warnings: [],
        },
      }),
    );
    const adapter = new AeCepHostAdapter({ evalScript });

    await expect(
      adapter.execute(
        AE_METHODS.SCENE_3D,
        { action: "inspect_scene" },
        { ...defaultCtx, tier: "read" },
      ),
    ).resolves.toMatchObject({ action: "inspect_scene", renderer: "ADBE Advanced 3d" });

    await expect(
      adapter.execute(
        AE_METHODS.SCENE_3D,
        { action: "set_comp_renderer", renderer: "cinema_4d" },
        { ...defaultCtx, tier: "read" },
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
  });

  it("supports inspect_scene without opening an undo group and lists cameras, lights, and 3D layers", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);
    env.addExistingLayer("camera", "Main Cam");
    env.addExistingLayer("light", "Key Light");
    env.addExistingLayer("text", "3D Title", { threeDLayer: true });
    env.addExistingLayer("solid", "2D BG", { threeDLayer: false });

    const res = env.dispatch(AE_METHODS.SCENE_3D, { action: "inspect_scene" });
    expect(res.ok).toBe(true);
    expect(env.undoEvents).toEqual([]);
    const parsed = AeScene3dResultSchema.parse(res.data);
    expect(parsed.renderer).toBe("ADBE Advanced 3d");
    expect(parsed.availableRenderers).toEqual(["ADBE Advanced 3d", "ADBE Ernst", "ADBE Picasso"]);
    expect(parsed.cameras?.map((c) => c.name)).toEqual(["Main Cam"]);
    expect(parsed.lights?.map((l) => l.name)).toEqual(["Key Light"]);
    expect(parsed.threeDLayers?.map((t) => t.name)).toEqual(["3D Title"]);
  });

  it("Review Focus #4: set_comp_renderer maps renderers accurately and throws ERR_HOST_EXECUTION listing supported renderers without mutating comp.renderer", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle, {
      renderer: "ADBE Advanced 3d",
      renderers: ["ADBE Advanced 3d", "ADBE Ernst"],
    });

    const okRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "set_comp_renderer",
      renderer: "cinema_4d",
    });
    expect(okRes.ok).toBe(true);
    expect(env.comp.renderer).toBe("ADBE Ernst");
    expect(env.undoEvents).toEqual(["begin:Pulse: ae.scene_3d", "end"]);
    const parsedOk = AeScene3dResultSchema.parse(okRes.data);
    expect(parsedOk.renderer).toBe("ADBE Ernst");

    // Unsupported advanced_3d not in comp.renderers
    const errRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "set_comp_renderer",
      renderer: "advanced_3d",
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(errRes.error?.message).toContain("ADBE Advanced 3d");
    expect(errRes.error?.message).toContain("ADBE Ernst");
    // Must not mutate comp.renderer or open another undo group
    expect(env.comp.renderer).toBe("ADBE Ernst");
    expect(env.undoEvents).toEqual(["begin:Pulse: ae.scene_3d", "end"]);
  });

  it("Task 3.0: set_comp_renderer('advanced_3d') picks ADBE Calder in AE 25.6+, falls back to ADBE Picasso when only Picasso is present, and defaults to ADBE Calder when comp.renderers is empty/missing", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // Case A: AE 25.6 live renderers list (ADBE Calder present)
    const calderEnv = createScene3dVmHarness(bundle, {
      renderer: "ADBE Advanced 3d",
      renderers: ["ADBE Advanced 3d", "ADBE Calder", "ADBE Ernst"],
    });
    const calderRes = calderEnv.dispatch(AE_METHODS.SCENE_3D, {
      action: "set_comp_renderer",
      renderer: "advanced_3d",
    });
    expect(calderRes.ok).toBe(true);
    expect(calderEnv.comp.renderer).toBe("ADBE Calder");
    expect(AeScene3dResultSchema.parse(calderRes.data).renderer).toBe("ADBE Calder");

    // Case B: Legacy AE beta renderers list (only ADBE Picasso present)
    const picassoEnv = createScene3dVmHarness(bundle, {
      renderer: "ADBE Advanced 3d",
      renderers: ["ADBE Advanced 3d", "ADBE Ernst", "ADBE Picasso"],
    });
    const picassoRes = picassoEnv.dispatch(AE_METHODS.SCENE_3D, {
      action: "set_comp_renderer",
      renderer: "advanced_3d",
    });
    expect(picassoRes.ok).toBe(true);
    expect(picassoEnv.comp.renderer).toBe("ADBE Picasso");
    expect(AeScene3dResultSchema.parse(picassoRes.data).renderer).toBe("ADBE Picasso");

    // Case C: comp.renderers unavailable / empty -> defaults to ADBE Calder
    const emptyEnv = createScene3dVmHarness(bundle, {
      renderer: "ADBE Advanced 3d",
      renderers: [],
    });
    const emptyRes = emptyEnv.dispatch(AE_METHODS.SCENE_3D, {
      action: "set_comp_renderer",
      renderer: "advanced_3d",
    });
    expect(emptyRes.ok).toBe(true);
    expect(emptyEnv.comp.renderer).toBe("ADBE Calder");

    const missingEnv = createScene3dVmHarness(bundle, {
      renderer: "ADBE Advanced 3d",
      renderers: [],
    });
    delete missingEnv.comp.renderers;
    const missingRes = missingEnv.dispatch(AE_METHODS.SCENE_3D, {
      action: "set_comp_renderer",
      renderer: "advanced_3d",
    });
    expect(missingRes.ok).toBe(true);
    expect(missingEnv.comp.renderer).toBe("ADBE Calder");
  });

  it("Review Focus #5: setup_camera configures optics, DOF, one-node/two-node autoOrient, and safely quotes layer names containing quotes & backslashes in toWorld/lookAt expressions", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);
    const trickyName = 'Hero "Title" \\ 1';
    env.addExistingLayer("text", trickyName, { threeDLayer: true, position: [960, 540, 200] });

    // Two-node camera with focalLength, DOF, focusOnLayerName, and lookAtLayerName
    const twoNodeRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_camera",
      createLayer: true,
      newLayerName: "Hero Cam",
      cameraType: "two_node",
      focalLength: 50,
      filmSizeMm: 36,
      aperture: 40,
      blurLevel: 120,
      focusOnLayerName: trickyName,
      lookAtLayerName: trickyName,
      position: [960, 540, -1400],
    });
    expect(twoNodeRes.ok).toBe(true);
    expect(env.undoEvents).toEqual(["begin:Pulse: ae.scene_3d", "end"]);
    const parsedTwoNode = AeScene3dResultSchema.parse(twoNodeRes.data);
    expect(parsedTwoNode.layer?.name).toBe("Hero Cam");

    const cam = env.layers.find((l) => l.name === "Hero Cam")!;
    expect(cam.autoOrient).toBe(env.AutoOrientTypeConst.CAMERA_OR_POINT_OF_INTEREST);
    expect(cam._cameraOpts?.property("ADBE Camera Zoom")?.value).toBeCloseTo((50 / 36) * 1920, 4);
    expect(cam._cameraOpts?.property("ADBE Camera Depth of Field")?.value).toBe(1);
    expect(cam._cameraOpts?.property("ADBE Camera Aperture")?.value).toBe(40);
    expect(cam._cameraOpts?.property("ADBE Camera Blur Level")?.value).toBe(120);

    const expectedQuoted = JSON.stringify(trickyName);
    const focusExpr = cam._cameraOpts?.property("ADBE Camera Focus Distance")?.expression ?? "";
    expect(focusExpr).toContain(`thisComp.layer(${expectedQuoted})`);
    expect(focusExpr).toContain("length(toWorld([0, 0, 0]), _t.toWorld(_t.anchorPoint));");

    const poiExpr = cam._transform.property("ADBE Anchor Point")?.expression ?? "";
    expect(poiExpr).toContain(`thisComp.layer(${expectedQuoted})`);
    expect(poiExpr).toContain("_t.toWorld(_t.anchorPoint);");

    // One-node camera with fovDegrees, lookAtLayerName -> Orientation lookAt(), and pointOfInterest -> warning
    const oneNodeRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_camera",
      createLayer: true,
      newLayerName: "OneNode Cam",
      cameraType: "one_node",
      fovDegrees: 60,
      lookAtLayerName: trickyName,
      pointOfInterest: [960, 540, 0],
    });
    expect(oneNodeRes.ok).toBe(true);
    const parsedOneNode = AeScene3dResultSchema.parse(oneNodeRes.data);
    expect(parsedOneNode.warnings.some((w) => w.toLowerCase().includes("pointofinterest"))).toBe(
      true,
    );

    const oneNodeCam = env.layers.find((l) => l.name === "OneNode Cam")!;
    expect(oneNodeCam.autoOrient).toBe(env.AutoOrientTypeConst.NO_AUTO_ORIENT);
    expect(oneNodeCam._cameraOpts?.property("ADBE Camera Zoom")?.value).toBeCloseTo(
      960 / Math.tan((60 * Math.PI) / 360),
      4,
    );
    const orientExpr = oneNodeCam._transform.property("ADBE Orientation")?.expression ?? "";
    expect(orientExpr).toContain(`thisComp.layer(${expectedQuoted})`);
    expect(orientExpr).toContain("lookAt(toWorld([0, 0, 0]), _t.toWorld(_t.anchorPoint));");
  });

  it("Review Focus #3: camera_move (dolly, truck, pedestal, waypoints) disables spatial auto-bezier & continuity on EVERY spatial keyframe and respects lockPointOfInterest", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);
    const cam = env.addExistingLayer("camera", "Move Cam", { position: [960, 540, -1500] });

    // Dolly +300 with lockPointOfInterest: false shifts both Position and POI
    const dollyRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "camera_move",
      layerName: "Move Cam",
      moveType: "dolly",
      startTime: 1,
      duration: 2,
      distance: 300,
      ease: "ease_in_out",
      lockPointOfInterest: false,
    });
    expect(dollyRes.ok).toBe(true);
    const parsedDolly = AeScene3dResultSchema.parse(dollyRes.data);
    expect(parsedDolly.keyframesSet).toBe(4);

    const posProp = cam._transform.property("ADBE Position")!;
    const poiProp = cam._transform.property("ADBE Anchor Point")!;
    expect(posProp.keys).toHaveLength(2);
    expect(posProp.keys[0]?.value).toEqual([960, 540, -1500]);
    expect(posProp.keys[1]?.value).toEqual([960, 540, -1200]);
    expect(poiProp.keys).toHaveLength(2);
    expect(poiProp.keys[0]?.value).toEqual([960, 540, 0]);
    expect(poiProp.keys[1]?.value).toEqual([960, 540, 300]);

    for (const k of [...posProp.keys, ...poiProp.keys]) {
      expect(k.spatialAutoBezier).toBe(false);
      expect(k.spatialContinuous).toBe(false);
      expect(k.inSpatialTangent).toEqual([0, 0, 0]);
      expect(k.outSpatialTangent).toEqual([0, 0, 0]);
      expect(k.inInterp).toBe(env.KeyframeInterpolationTypeConst.BEZIER);
      expect(k.inEase?.[0]?.influence).toBeCloseTo(66.67, 2);
    }

    // Truck with lockPointOfInterest: true leaves POI untouched
    const cam2 = env.addExistingLayer("camera", "Locked Cam", { position: [960, 540, -1500] });
    const truckRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "camera_move",
      layerName: "Locked Cam",
      moveType: "truck",
      startTime: 0,
      duration: 1.5,
      distance: 200,
      ease: "linear",
      lockPointOfInterest: true,
    });
    expect(truckRes.ok).toBe(true);
    const pos2 = cam2._transform.property("ADBE Position")!;
    const poi2 = cam2._transform.property("ADBE Anchor Point")!;
    expect(pos2.keys[1]?.value).toEqual([1160, 540, -1500]);
    expect(pos2.keys[0]?.spatialAutoBezier).toBe(false);
    expect(pos2.keys[1]?.spatialAutoBezier).toBe(false);
    expect(pos2.keys[0]?.spatialContinuous).toBe(false);
    expect(pos2.keys[1]?.spatialContinuous).toBe(false);
    expect(pos2.keys[0]?.inSpatialTangent).toEqual([0, 0, 0]);
    expect(pos2.keys[0]?.outSpatialTangent).toEqual([0, 0, 0]);
    expect(pos2.keys[1]?.inSpatialTangent).toEqual([0, 0, 0]);
    expect(pos2.keys[1]?.outSpatialTangent).toEqual([0, 0, 0]);
    expect(pos2.keys[0]?.inInterp).toBe(env.KeyframeInterpolationTypeConst.LINEAR);
    expect(poi2.keys).toHaveLength(0);

    // Waypoints with 3 spatial stops + optional zoom & focusDistance
    const cam3 = env.addExistingLayer("camera", "Waypoints Cam");
    const wpRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "camera_move",
      layerName: "Waypoints Cam",
      moveType: "waypoints",
      ease: "ease_out",
      waypoints: [
        { time: 0, position: [960, 540, -1800], pointOfInterest: [960, 540, 0], zoom: 1800 },
        {
          time: 1.5,
          position: [1200, 500, -1200],
          pointOfInterest: [1000, 520, 0],
          focusDistance: 1250,
        },
        { time: 3, position: [960, 540, -900], pointOfInterest: [960, 540, 0], zoom: 2400 },
      ],
    });
    expect(wpRes.ok).toBe(true);
    const wpPos = cam3._transform.property("ADBE Position")!;
    const wpPoi = cam3._transform.property("ADBE Anchor Point")!;
    expect(wpPos.keys).toHaveLength(3);
    expect(wpPoi.keys).toHaveLength(3);
    for (const k of [...wpPos.keys, ...wpPoi.keys]) {
      expect(k.spatialAutoBezier).toBe(false);
      expect(k.spatialContinuous).toBe(false);
      expect(k.inSpatialTangent).toEqual([0, 0, 0]);
      expect(k.outSpatialTangent).toEqual([0, 0, 0]);
    }
    expect(cam3._cameraOpts?.property("ADBE Camera Zoom")?.keys).toHaveLength(2);
    expect(cam3._cameraOpts?.property("ADBE Camera Focus Distance")?.keys).toHaveLength(1);
  });

  it("supports camera_move orbit 2-Null rig + handheld rig and rack_focus between layers", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);
    const cam = env.addExistingLayer("camera", "Orbit Cam", { position: [960, 540, -1500] });

    const orbitRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "camera_move",
      layerName: "Orbit Cam",
      moveType: "orbit",
      startTime: 0,
      duration: 3,
      orbitCenter: [960, 540, 100],
      yawDegrees: 60,
      pitchDegrees: -15,
      ease: "ease_in_out",
      handheld: { frequency: 1.5, amplitude: 10, rotationAmplitude: 0.5 },
    });
    expect(orbitRes.ok).toBe(true);
    const parsedOrbit = AeScene3dResultSchema.parse(orbitRes.data);
    expect(parsedOrbit.rigLayers.map((r) => r.name)).toEqual([
      "Orbit Cam_Orbit_Yaw",
      "Orbit Cam_Orbit_Pitch",
      "Orbit Cam_Handheld_Rig",
    ]);

    const yawNull = env.layers.find((l) => l.name === "Orbit Cam_Orbit_Yaw")!;
    const pitchNull = env.layers.find((l) => l.name === "Orbit Cam_Orbit_Pitch")!;
    const shakeNull = env.layers.find((l) => l.name === "Orbit Cam_Handheld_Rig")!;

    expect(yawNull.threeDLayer).toBe(true);
    expect(pitchNull.threeDLayer).toBe(true);
    expect(shakeNull.threeDLayer).toBe(true);
    expect(pitchNull.parent).toBe(yawNull);
    expect(shakeNull.parent).toBe(pitchNull);
    expect(cam.parent).toBe(shakeNull);

    // Verify shakeNull was parented to pitchNull BEFORE its local Position was written
    // (preserving world pivot at cam [960, 540, -1500] relative to orbitCenter [960, 540, 100])
    expect(shakeNull._parentAtLastPosSet).toBe(pitchNull);
    expect(shakeNull._transform.property("ADBE Position")?.value).toEqual([0, 0, -1600]);
    expect(cam._transform.property("ADBE Position")?.value).toEqual([0, 0, 0]);

    expect(yawNull._transform.property("ADBE Position")?.value).toEqual([960, 540, 100]);
    expect(yawNull._transform.property("ADBE Rotate Y")?.keys.map((k) => k.value)).toEqual([0, 60]);
    expect(pitchNull._transform.property("ADBE Rotate X")?.keys.map((k) => k.value)).toEqual([
      0, -15,
    ]);
    expect(shakeNull._transform.property("ADBE Position")?.expression).toBe("wiggle(1.5, 10);");
    expect(shakeNull._transform.property("ADBE Rotate Z")?.expression).toBe("wiggle(1.5, 0.5);");

    // Rack focus between two 3D layers
    env.addExistingLayer("text", "Near Layer", { threeDLayer: true, position: [960, 540, -500] });
    env.addExistingLayer("text", "Far Layer", { threeDLayer: true, position: [960, 540, 500] });
    const rackCam = env.addExistingLayer("camera", "Rack Cam", { position: [960, 540, -1500] });
    const rackRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "camera_move",
      layerName: "Rack Cam",
      moveType: "rack_focus",
      startTime: 0.5,
      duration: 1.5,
      fromLayerName: "Near Layer",
      toLayerName: "Far Layer",
      aperture: 60,
    });
    expect(rackRes.ok).toBe(true);
    expect(rackCam._cameraOpts?.property("ADBE Camera Depth of Field")?.value).toBe(1);
    expect(rackCam._cameraOpts?.property("ADBE Camera Aperture")?.value).toBe(60);
    const focusKeys = rackCam._cameraOpts?.property("ADBE Camera Focus Distance")?.keys ?? [];
    expect(focusKeys).toHaveLength(2);
    expect(focusKeys[0]?.value).toBeCloseTo(1000, 4);
    expect(focusKeys[1]?.value).toBeCloseTo(2000, 4);
  });

  it("Review Focus #4: setup_light configures spot lights fully and gracefully skips unsupported properties with warnings on ambient and point lights", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);

    // Full spot light
    const spotRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_light",
      createLayer: true,
      newLayerName: "Key Spot",
      lightType: "spot",
      position: [600, 300, -900],
      pointOfInterest: [960, 540, 0],
      color: [1, 0.9, 0.8],
      intensity: 135,
      castsShadows: true,
      shadowDarkness: 80,
      shadowDiffusion: 20,
      coneAngle: 55,
      coneFeather: 35,
      falloff: "inverse_square_clamped",
      radius: 400,
      falloffDistance: 1200,
    });
    expect(spotRes.ok).toBe(true);
    const parsedSpot = AeScene3dResultSchema.parse(spotRes.data);
    expect(parsedSpot.warnings).toEqual([]);
    const spot = env.layers.find((l) => l.name === "Key Spot")!;
    expect(spot.lightType).toBe(env.LightTypeConst.SPOT);
    expect(spot._lightOpts?.property("ADBE Light Intensity")?.value).toBe(135);
    expect(spot._lightOpts?.property("ADBE Casts Shadows")?.value).toBe(1);
    expect(spot._lightOpts?.property("ADBE Light Shadow Darkness")?.value).toBe(80);
    expect(spot._lightOpts?.property("ADBE Light Shadow Diffusion")?.value).toBe(20);
    expect(spot._lightOpts?.property("ADBE Light Cone Angle")?.value).toBe(55);
    expect(spot._lightOpts?.property("ADBE Light Cone Feather")?.value).toBe(35);
    expect(spot._lightOpts?.property("ADBE Light falloffType")?.value).toBe(3);
    expect(spot._lightOpts?.property("ADBE Light falloffStart")?.value).toBe(400);
    expect(spot._lightOpts?.property("ADBE Light falloffDistance")?.value).toBe(1200);

    // Ambient light: skips shadows, cone, falloff, radius, falloffDistance, pointOfInterest with warnings
    const ambRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_light",
      createLayer: true,
      newLayerName: "Ambient Fill",
      lightType: "ambient",
      intensity: 35,
      pointOfInterest: [960, 540, 0],
      castsShadows: true,
      shadowDarkness: 90,
      shadowDiffusion: 10,
      coneAngle: 45,
      coneFeather: 25,
      falloff: "smooth",
      radius: 300,
      falloffDistance: 800,
    });
    expect(ambRes.ok).toBe(true);
    const parsedAmb = AeScene3dResultSchema.parse(ambRes.data);
    expect(parsedAmb.warnings.length).toBeGreaterThanOrEqual(2);
    expect(parsedAmb.warnings.some((w) => w.toLowerCase().includes("ambient"))).toBe(true);
    const amb = env.layers.find((l) => l.name === "Ambient Fill")!;
    expect(amb.lightType).toBe(env.LightTypeConst.AMBIENT);
    expect(amb._lightOpts?.property("ADBE Light Intensity")?.value).toBe(35);
    // Must not have mutated shadow/cone/falloff on ambient light
    expect(amb._lightOpts?.property("ADBE Casts Shadows")?.value).toBe(0);
    expect(amb._lightOpts?.property("ADBE Light Cone Angle")?.value).toBe(90);
    expect(amb._lightOpts?.property("ADBE Light falloffType")?.value).toBe(1);

    // Point light: supports shadows & falloff, skips coneAngle/coneFeather/pointOfInterest with warnings
    const ptRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_light",
      createLayer: true,
      newLayerName: "Rim Point",
      lightType: "point",
      castsShadows: true,
      falloff: "smooth",
      coneAngle: 60,
      coneFeather: 30,
      pointOfInterest: [960, 540, 0],
    });
    expect(ptRes.ok).toBe(true);
    const parsedPt = AeScene3dResultSchema.parse(ptRes.data);
    expect(parsedPt.warnings.some((w) => w.toLowerCase().includes("cone"))).toBe(true);
    expect(parsedPt.warnings.some((w) => w.toLowerCase().includes("pointofinterest"))).toBe(true);
    const pt = env.layers.find((l) => l.name === "Rim Point")!;
    expect(pt._lightOpts?.property("ADBE Casts Shadows")?.value).toBe(1);
    expect(pt._lightOpts?.property("ADBE Light falloffType")?.value).toBe(2);
    expect(pt._lightOpts?.property("ADBE Light Cone Angle")?.value).toBe(90);
  });

  it("skips hidden falloff properties on parallel lights and emits a clear warning", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);

    // 1. Creating a parallel light with falloff, radius, and falloffDistance
    const createRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_light",
      createLayer: true,
      newLayerName: "Sun Parallel",
      lightType: "parallel",
      castsShadows: true,
      falloff: "smooth",
      radius: 200,
      falloffDistance: 500,
    });
    expect(createRes.ok).toBe(true);
    const parsedCreate = AeScene3dResultSchema.parse(createRes.data);
    expect(parsedCreate.appliedFields).toContain("castsShadows");
    expect(parsedCreate.appliedFields).not.toContain("falloff");
    expect(parsedCreate.appliedFields).not.toContain("radius");
    expect(parsedCreate.appliedFields).not.toContain("falloffDistance");
    expect(
      parsedCreate.warnings.some(
        (w) =>
          w.toLowerCase().includes("parallel") &&
          w.includes("falloff") &&
          w.includes("radius") &&
          w.includes("falloffDistance"),
      ),
    ).toBe(true);

    const parallel = env.layers.find((l) => l.name === "Sun Parallel")!;
    expect(parallel.lightType).toBe(env.LightTypeConst.PARALLEL);
    expect(parallel._lightOpts?.property("ADBE Casts Shadows")?.value).toBe(1);
    expect(parallel._lightOpts?.property("ADBE Light falloffType")?.value).toBe(1);
    expect(parallel._lightOpts?.property("ADBE Light falloffStart")?.value).toBe(500);
    expect(parallel._lightOpts?.property("ADBE Light falloffDistance")?.value).toBe(500);

    // 2. Existing parallel light where writing hidden falloff properties throws -> must never call setValue
    for (const matchName of [
      "ADBE Light falloffType",
      "ADBE Light falloffStart",
      "ADBE Light falloffDistance",
    ]) {
      const hiddenProp = parallel._lightOpts?.property(matchName);
      expect(hiddenProp).toBeTruthy();
      hiddenProp!.setValue = () => {
        throw new Error(`Hidden property ${matchName} must not be written on parallel light`);
      };
    }

    const updateRes = env.dispatch(AE_METHODS.SCENE_3D, {
      action: "setup_light",
      layerName: "Sun Parallel",
      lightType: "parallel",
      falloff: "smooth",
      radius: 200,
      falloffDistance: 500,
    });
    expect(updateRes.ok).toBe(true);
    const parsedUpdate = AeScene3dResultSchema.parse(updateRes.data);
    expect(parsedUpdate.appliedFields).toEqual(["lightType"]);
    expect(parsedUpdate.warnings.some((w) => w.toLowerCase().includes("parallel"))).toBe(true);
  });

  it("supports ae.scene_3d inside ae.batch_execute without opening nested undo groups", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createScene3dVmHarness(bundle);

    const batchRes = env.dispatch(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: 3D scene setup",
      steps: [
        {
          id: "cam",
          method: AE_METHODS.SCENE_3D,
          params: {
            action: "setup_camera",
            createLayer: true,
            newLayerName: "Batch Cam",
            focalLength: 35,
          },
        },
        {
          id: "move",
          method: AE_METHODS.SCENE_3D,
          params: {
            action: "camera_move",
            layerIndex: "$cam.layer.index",
            moveType: "dolly",
            startTime: 0,
            duration: 2,
            distance: 250,
          },
        },
      ],
    });

    expect(batchRes.ok).toBe(true);
    expect(env.undoEvents).toEqual(["begin:Pulse: 3D scene setup", "end"]);
    const cam = env.layers.find((l) => l.name === "Batch Cam")!;
    expect(cam._transform.property("ADBE Position")?.keys).toHaveLength(2);
  });
});

describe("AE rich text characterRanges, ae.list_fonts, and ae.sample_comp (Task 2.4)", () => {
  interface MockCharRange {
    startIndex: number;
    endIndex: number;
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

  function createRichTextAndSampleHarness(
    bundle: string,
    opts?: {
      supportsCharacterRange?: boolean;
      initialText?: string;
      fontsMode?: "nested2d" | "flat" | "missing";
      extraEnabledLayers?: number;
    },
  ) {
    const undoEvents: string[] = [];
    const PropertyTypeConst = { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 };
    const PropertyValueTypeConst = {
      NO_VALUE: 6412,
      ThreeD_SPATIAL: 6413,
      ThreeD: 6414,
      TwoD_SPATIAL: 6415,
      TwoD: 6416,
      OneD: 6417,
      COLOR: 6418,
      TEXT_DOCUMENT: 6424,
    };
    const FontCapsOptionConst = {
      FONT_NORMAL_CAPS: 7612,
      FONT_ALL_CAPS: 7613,
      FONT_ALL_SMALL_CAPS: 7614,
      FONT_SMALL_CAPS: 7615,
    };

    class MockCompItem {
      id = 1;
      name = "RichComp";
      width = 1920;
      height = 1080;
      frameRate = 30;
      duration = 10;
      pixelAspect = 1;
      time = 0;
      selectedLayers: MockLayer[] = [];
      resolutionFactor: [number, number] = [1, 1];
      _layers: MockLayer[] = [];
      get numLayers() {
        return this._layers.length;
      }
      layer(idx: number) {
        return this._layers[idx - 1];
      }
    }

    class MockTextLayer {}
    class MockShapeLayer {}
    class MockAVLayer {}
    class MockCameraLayer {}
    class MockLightLayer {}

    const createdRanges: MockCharRange[] = [];
    let setValueCalls = 0;
    const textDoc: Record<string, unknown> = {
      text: opts?.initialText ?? "Hello Pulse Studio Pulse",
      font: "Inter-Regular",
      fontSize: 48,
      fillColor: [1, 1, 1],
      applyFill: true,
      applyStroke: false,
      tracking: 0,
      baselineShift: 0,
    };
    if (opts?.supportsCharacterRange !== false) {
      textDoc.characterRange = (startIndex: number, endIndex: number) => {
        const rangeObj: MockCharRange = { startIndex, endIndex };
        createdRanges.push(rangeObj);
        return rangeObj;
      };
    }

    const sourceTextProp = {
      name: "Source Text",
      matchName: "ADBE Text Document",
      propertyIndex: 1,
      propertyType: PropertyTypeConst.PROPERTY,
      propertyValueType: PropertyValueTypeConst.TEXT_DOCUMENT,
      value: textDoc as unknown,
      numKeys: 0,
      expressionEnabled: false,
      expression: "",
      setValue(v: unknown) {
        setValueCalls += 1;
        this.value = v;
      },
      valueAtTime() {
        return this.value;
      },
      property() {
        return null;
      },
    };

    const makeAnimProp = (
      matchName: string,
      valueType: number,
      evalFn: (t: number, preExpression: boolean) => unknown,
    ) => ({
      name: matchName,
      matchName,
      propertyIndex: 1,
      propertyType: PropertyTypeConst.PROPERTY,
      propertyValueType: valueType,
      get value() {
        return evalFn(0, false);
      },
      numKeys: 2,
      expressionEnabled: true,
      expression: "value",
      valueAtTime(t: number, preExpression: boolean) {
        return evalFn(t, preExpression);
      },
      property() {
        return null;
      },
    });

    interface MockLayer {
      index: number;
      name: string;
      enabled: boolean;
      inPoint: number;
      outPoint: number;
      startTime: number;
      parent: MockLayer | null;
      source?: { width: number; height: number } | null;
      numProperties: number;
      property(key: string | number): unknown;
      sourceRectAtTime?(
        time: number,
        extents: boolean,
      ): { left: number; top: number; width: number; height: number };
    }

    const comp = new MockCompItem();

    const makeTextLayer = (index: number, name: string, inPt: number, outPt: number): MockLayer => {
      const layer = Object.create(MockTextLayer.prototype) as MockLayer;
      layer.index = index;
      layer.name = name;
      layer.enabled = true;
      layer.inPoint = inPt;
      layer.outPoint = outPt;
      layer.startTime = 0;
      layer.parent = null;
      layer.numProperties = 2;
      layer.sourceRectAtTime = () => ({ left: 0, top: -40, width: 400, height: 60 });
      const transformProps: Record<string, unknown> = {
        "ADBE Anchor Point": makeAnimProp("ADBE Anchor Point", PropertyValueTypeConst.TwoD, () => [
          0, 0,
        ]),
        "ADBE Position": makeAnimProp(
          "ADBE Position",
          PropertyValueTypeConst.TwoD_SPATIAL,
          (t, pre) => (pre ? [100 + t * 50, 200] : [100 + t * 100, 200]),
        ),
        "ADBE Scale": makeAnimProp("ADBE Scale", PropertyValueTypeConst.TwoD, (t) => [
          100 + t * 10,
          100 + t * 10,
        ]),
        "ADBE Rotate Z": makeAnimProp("ADBE Rotate Z", PropertyValueTypeConst.OneD, () => 0),
        "ADBE Opacity": makeAnimProp("ADBE Opacity", PropertyValueTypeConst.OneD, (t) =>
          Math.min(100, t * 50),
        ),
      };
      const transformGroup = {
        name: "Transform",
        matchName: "ADBE Transform Group",
        propertyIndex: 1,
        propertyType: PropertyTypeConst.NAMED_GROUP,
        numProperties: 5,
        property(key: string | number) {
          return typeof key === "string" ? (transformProps[key] ?? null) : null;
        },
      };
      const textGroup = {
        name: "Text",
        matchName: "ADBE Text Properties",
        propertyIndex: 2,
        propertyType: PropertyTypeConst.NAMED_GROUP,
        numProperties: 1,
        property(key: string | number) {
          return key === "ADBE Text Document" ? sourceTextProp : null;
        },
      };
      layer.property = (key: string | number) => {
        if (key === "ADBE Transform Group" || key === "Transform") return transformGroup;
        if (key === "ADBE Text Properties") return textGroup;
        return null;
      };
      return layer;
    };

    const parentLayer = makeTextLayer(1, "Headline", 0, 5);
    comp._layers.push(parentLayer);

    const childLayer = Object.create(MockShapeLayer.prototype) as MockLayer;
    childLayer.index = 2;
    childLayer.name = "Accent Bar";
    childLayer.enabled = true;
    childLayer.inPoint = 1;
    childLayer.outPoint = 4;
    childLayer.startTime = 0;
    childLayer.parent = parentLayer;
    childLayer.numProperties = 1;
    childLayer.sourceRectAtTime = () => ({ left: 0, top: 0, width: 100, height: 20 });
    const childTransformProps: Record<string, unknown> = {
      "ADBE Anchor Point": makeAnimProp("ADBE Anchor Point", PropertyValueTypeConst.TwoD, () => [
        0, 0,
      ]),
      "ADBE Position": makeAnimProp("ADBE Position", PropertyValueTypeConst.TwoD_SPATIAL, () => [
        50, 80,
      ]),
      "ADBE Scale": makeAnimProp("ADBE Scale", PropertyValueTypeConst.TwoD, () => [100, 100]),
      "ADBE Rotate Z": makeAnimProp("ADBE Rotate Z", PropertyValueTypeConst.OneD, () => 0),
      "ADBE Opacity": makeAnimProp("ADBE Opacity", PropertyValueTypeConst.OneD, () => 100),
    };
    childLayer.property = (key: string | number) => {
      if (key === "ADBE Transform Group" || key === "Transform") {
        return {
          name: "Transform",
          matchName: "ADBE Transform Group",
          propertyIndex: 1,
          propertyType: PropertyTypeConst.NAMED_GROUP,
          numProperties: 5,
          property(k: string | number) {
            return typeof k === "string" ? (childTransformProps[k] ?? null) : null;
          },
        };
      }
      return null;
    };
    comp._layers.push(childLayer);

    const disabledLayer = makeTextLayer(3, "Hidden Guide", 0, 10);
    disabledLayer.enabled = false;
    comp._layers.push(disabledLayer);

    if (opts?.extraEnabledLayers && opts.extraEnabledLayers > 0) {
      for (let i = 0; i < opts.extraEnabledLayers; i += 1) {
        const idx = comp._layers.length + 1;
        comp._layers.push(makeTextLayer(idx, `Extra ${idx}`, 0, 10));
      }
    }

    const sampleFonts2D = [
      [
        {
          postScriptName: "Inter-Regular",
          familyName: "Inter",
          styleName: "Regular",
          location: "C:/Windows/Fonts/Inter-Regular.ttf",
          technology: "TRUETYPE",
          isSubstitute: false,
        },
        {
          postScriptName: "Inter-Bold",
          familyName: "Inter",
          styleName: "Bold",
          location: "C:/Windows/Fonts/Inter-Bold.ttf",
          technology: "TRUETYPE",
          isSubstitute: false,
        },
        // Duplicate postScriptName should be deduplicated
        {
          postScriptName: "Inter-Bold",
          familyName: "Inter",
          styleName: "Bold Duplicate",
          isSubstitute: false,
        },
      ],
      [
        {
          postScriptName: "Roboto-Medium",
          familyName: "Roboto",
          styleName: "Medium",
          technology: "OPENTYPE",
          isSubstitute: false,
        },
        {
          postScriptName: "MissingFont-Sub",
          familyName: "MissingFont",
          styleName: "Regular",
          isSubstitute: true,
        },
      ],
    ];

    const fontsObj =
      opts?.fontsMode === "missing"
        ? undefined
        : opts?.fontsMode === "flat"
          ? { allFonts: sampleFonts2D.flat() }
          : { allFonts: sampleFonts2D };

    const context: Record<string, unknown> = {
      $: { global: {} },
      CompItem: MockCompItem,
      TextLayer: MockTextLayer,
      ShapeLayer: MockShapeLayer,
      AVLayer: MockAVLayer,
      CameraLayer: MockCameraLayer,
      LightLayer: MockLightLayer,
      PropertyType: PropertyTypeConst,
      PropertyValueType: PropertyValueTypeConst,
      FontCapsOption: FontCapsOptionConst,
      app: {
        version: "25.1.0",
        fonts: fontsObj,
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
          itemByID: (id: number) => (id === comp.id ? comp : null),
        },
        beginUndoGroup(name: string) {
          undoEvents.push(`begin:${name}`);
        },
        endUndoGroup() {
          undoEvents.push("end");
        },
      },
    };

    vm.createContext(context);
    vm.runInContext(bundle, context);
    const dispatchFn = (context.$ as { global: { __pulseAeDispatch: (s: string) => string } })
      .global.__pulseAeDispatch;

    return {
      comp,
      textDoc,
      createdRanges,
      getSetValueCalls: () => setValueCalls,
      undoEvents,
      dispatch(method: string, params: Record<string, unknown>) {
        return JSON.parse(dispatchFn(JSON.stringify({ method, params }))) as {
          ok: boolean;
          data?: Record<string, unknown>;
          error?: { code: string; message: string };
        };
      },
    };
  }

  it("Review Focus #3: classifies ae.list_fonts and ae.sample_comp as 'read' tier in AeCepHostAdapter", async () => {
    expect(resolveAeMethodTier(AE_METHODS.LIST_FONTS)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.LIST_FONTS, {})).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.SAMPLE_COMP)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.SAMPLE_COMP, { times: [0] })).toBe("read");

    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createRichTextAndSampleHarness(bundle);
    const adapter = new AeCepHostAdapter({
      evalScript: async (script: string) => {
        const match = script.match(/^__pulseAeDispatch\((.*)\)$/s);
        const payload = JSON.parse(JSON.parse(match![1]!)) as {
          method: string;
          params: Record<string, unknown>;
        };
        return JSON.stringify(env.dispatch(payload.method, payload.params));
      },
    });

    const readCtx: ExecutionContext = { requestId: "r1", clientId: "c1", tier: "read" };
    const fonts = await adapter.execute(AE_METHODS.LIST_FONTS, {}, readCtx);
    expect(AeListFontsResultSchema.parse(fonts).available).toBe(true);

    const sampled = await adapter.execute(
      AE_METHODS.SAMPLE_COMP,
      { times: [0, 2], includeBounds: true },
      readCtx,
    );
    expect(AeSampleCompResultSchema.parse(sampled).samples).toHaveLength(2);
    expect(env.undoEvents).toEqual([]);
  });

  it("Review Focus #1: ae.style_text applies characterRanges (index & substring+occurrence) and guards AE < 24.3 & bounds before setValue", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Happy path: base styles + index range + substring occurrence 2
    const env = createRichTextAndSampleHarness(bundle);
    const res = env.dispatch(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      fontSize: 60,
      characterRanges: [
        {
          startIndex: 0,
          endIndex: 5,
          font: "Inter-Bold",
          fontSize: 72,
          fillColor: [1, 0.2, 0.1],
          strokeColor: [0, 0, 0],
          strokeWidth: 2,
          tracking: 30,
          baselineShift: -3,
          allCaps: true,
          fauxBold: true,
          fauxItalic: true,
          horizontalScale: 110,
          verticalScale: 95,
        },
        {
          substring: "Pulse",
          occurrence: 2,
          fillColor: [0.1, 0.8, 1],
          smallCaps: true,
        },
      ],
    });
    expect(res.ok).toBe(true);
    const parsed = AeStyleTextResultSchema.parse(res.data);
    expect(parsed.appliedProperties).toContain("fontSize");
    expect(parsed.appliedProperties).toContain("characterRanges");
    expect(parsed.characterRangesApplied).toBe(2);
    expect(env.getSetValueCalls()).toBe(1);
    expect(env.undoEvents).toEqual(["begin:Pulse: ae.style_text", "end"]);
    expect(env.createdRanges).toHaveLength(2);
    expect(env.createdRanges[0]).toMatchObject({
      startIndex: 0,
      endIndex: 5,
      font: "Inter-Bold",
      fontSize: 72,
      fillColor: [1, 0.2, 0.1],
      applyFill: true,
      applyStroke: true,
      strokeColor: [0, 0, 0],
      strokeWidth: 2,
      tracking: 30,
      baselineShift: -3,
      allCaps: true,
      fauxBold: true,
      fauxItalic: true,
      horizontalScale: 110,
      verticalScale: 95,
    });
    // "Hello Pulse Studio Pulse" -> 2nd "Pulse" starts at index 19, ends at 24
    expect(env.createdRanges[1]).toMatchObject({
      startIndex: 19,
      endIndex: 24,
      fillColor: [0.1, 0.8, 1],
      applyFill: true,
      smallCaps: true,
    });

    // 2. characterRanges alone (no top-level styles)
    const rangesOnlyEnv = createRichTextAndSampleHarness(bundle);
    const rangesOnlyRes = rangesOnlyEnv.dispatch(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      characterRanges: [{ substring: "Studio", fauxItalic: true }],
    });
    expect(rangesOnlyRes.ok).toBe(true);
    expect(AeStyleTextResultSchema.parse(rangesOnlyRes.data).characterRangesApplied).toBe(1);
    expect(rangesOnlyEnv.getSetValueCalls()).toBe(1);

    // 3. AE < 24.3 (missing doc.characterRange) -> ERR_HOST_EXECUTION without mutating sourceTextProp
    const legacyEnv = createRichTextAndSampleHarness(bundle, { supportsCharacterRange: false });
    const legacyRes = legacyEnv.dispatch(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      fontSize: 90,
      characterRanges: [{ startIndex: 0, endIndex: 5, fauxBold: true }],
    });
    expect(legacyRes.ok).toBe(false);
    expect(legacyRes.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(legacyEnv.getSetValueCalls()).toBe(0);
    expect(legacyEnv.undoEvents).toEqual(["begin:Pulse: ae.style_text", "end"]);

    // 4. Out-of-bounds indices -> ERR_INVALID_PARAMS BEFORE setValue
    const oobEnv = createRichTextAndSampleHarness(bundle, { initialText: "Short" });
    const oobRes = oobEnv.dispatch(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      fontSize: 80,
      characterRanges: [{ startIndex: 0, endIndex: 99, fauxBold: true }],
    });
    expect(oobRes.ok).toBe(false);
    expect(oobRes.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(oobEnv.getSetValueCalls()).toBe(0);

    // 5. Unmatched substring or occurrence out of range -> ERR_INVALID_PARAMS BEFORE setValue
    const unmatchedEnv = createRichTextAndSampleHarness(bundle, { initialText: "Hello Pulse" });
    const unmatchedRes = unmatchedEnv.dispatch(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      characterRanges: [{ substring: "Missing", fauxBold: true }],
    });
    expect(unmatchedRes.ok).toBe(false);
    expect(unmatchedRes.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(unmatchedEnv.getSetValueCalls()).toBe(0);

    const occOutRes = unmatchedEnv.dispatch(AE_METHODS.STYLE_TEXT, {
      layerIndex: 1,
      characterRanges: [{ substring: "Pulse", occurrence: 2, fauxBold: true }],
    });
    expect(occOutRes.ok).toBe(false);
    expect(occOutRes.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(unmatchedEnv.getSetValueCalls()).toBe(0);
  });

  it("Review Focus #2: ae.list_fonts flattens 2D allFonts, deduplicates by postScriptName, filters substitutes/search/family, paginates, and degrades gracefully", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 2D nested array, default exclude substitutes, deduplicate Inter-Bold
    const env2d = createRichTextAndSampleHarness(bundle, { fontsMode: "nested2d" });
    const resDefault = env2d.dispatch(AE_METHODS.LIST_FONTS, {});
    expect(resDefault.ok).toBe(true);
    const parsedDefault = AeListFontsResultSchema.parse(resDefault.data);
    expect(parsedDefault.available).toBe(true);
    expect(parsedDefault.totalCount).toBe(3);
    expect(parsedDefault.fonts.map((f) => f.postScriptName)).toEqual([
      "Inter-Regular",
      "Inter-Bold",
      "Roboto-Medium",
    ]);
    expect(parsedDefault.nextOffset).toBeNull();
    expect(env2d.undoEvents).toEqual([]);

    // includeSubstitutes: true
    const resWithSubs = env2d.dispatch(AE_METHODS.LIST_FONTS, { includeSubstitutes: true });
    expect(resWithSubs.ok).toBe(true);
    const parsedSubs = AeListFontsResultSchema.parse(resWithSubs.data);
    expect(parsedSubs.totalCount).toBe(4);
    expect(parsedSubs.fonts.some((f) => f.postScriptName === "MissingFont-Sub")).toBe(true);

    // family + search + pagination
    const resFamily = env2d.dispatch(AE_METHODS.LIST_FONTS, {
      family: "inter",
      offset: 0,
      limit: 1,
    });
    expect(resFamily.ok).toBe(true);
    const parsedFamily = AeListFontsResultSchema.parse(resFamily.data);
    expect(parsedFamily.totalCount).toBe(2);
    expect(parsedFamily.fonts).toHaveLength(1);
    expect(parsedFamily.nextOffset).toBe(1);

    const resSearch = env2d.dispatch(AE_METHODS.LIST_FONTS, { search: "medium" });
    expect(resSearch.ok).toBe(true);
    expect(
      AeListFontsResultSchema.parse(resSearch.data).fonts.map((f) => f.postScriptName),
    ).toEqual(["Roboto-Medium"]);

    // Flat array tolerance
    const envFlat = createRichTextAndSampleHarness(bundle, { fontsMode: "flat" });
    const resFlat = envFlat.dispatch(AE_METHODS.LIST_FONTS, {});
    expect(resFlat.ok).toBe(true);
    expect(AeListFontsResultSchema.parse(resFlat.data).totalCount).toBe(3);

    // Unavailable app.fonts graceful fallback
    const envMissing = createRichTextAndSampleHarness(bundle, { fontsMode: "missing" });
    const resMissing = envMissing.dispatch(AE_METHODS.LIST_FONTS, {});
    expect(resMissing.ok).toBe(true);
    const parsedMissing = AeListFontsResultSchema.parse(resMissing.data);
    expect(parsedMissing.available).toBe(false);
    expect(parsedMissing.fonts).toEqual([]);
    expect(parsedMissing.totalCount).toBe(0);
    expect(parsedMissing.nextOffset).toBeNull();
    expect(parsedMissing.warnings.length).toBeGreaterThanOrEqual(1);
    expect(envMissing.undoEvents).toEqual([]);
  });

  it("ae.sample_comp evaluates multi-time properties, active state, preExpression, missing paths, compBounds, and layer caps with zero undo groups", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createRichTextAndSampleHarness(bundle);

    const res = env.dispatch(AE_METHODS.SAMPLE_COMP, {
      times: [0, 2, 5],
      propertyPaths: [
        ["ADBE Transform Group", "ADBE Position"],
        ["ADBE Transform Group", "ADBE Opacity"],
        ["ADBE Effect Parade", "NonExistent"],
      ],
      preExpression: false,
      includeBounds: true,
    });
    expect(res.ok).toBe(true);
    const parsed = AeSampleCompResultSchema.parse(res.data);
    expect(parsed.compName).toBe("RichComp");
    expect(parsed.times).toEqual([0, 2, 5]);
    expect(parsed.samples).toHaveLength(3);
    // Default collects enabled layers only (layers 1 & 2, excluding disabled layer 3)
    expect(parsed.samples[0]!.layers.map((l) => l.layerIndex)).toEqual([1, 2]);
    // At t=0: layer 1 active (0..5), layer 2 inactive (1..4)
    expect(parsed.samples[0]!.layers[0]!.active).toBe(true);
    expect(parsed.samples[0]!.layers[1]!.active).toBe(false);
    // At t=2: both active; layer 1 Position = [300, 200], Opacity = 100
    expect(parsed.samples[1]!.layers[0]!.active).toBe(true);
    expect(parsed.samples[1]!.layers[1]!.active).toBe(true);
    expect(parsed.samples[1]!.layers[0]!.properties[0]).toEqual({
      path: ["ADBE Transform Group", "ADBE Position"],
      value: [300, 200],
    });
    expect(parsed.samples[1]!.layers[0]!.properties[2]).toEqual({
      path: ["ADBE Effect Parade", "NonExistent"],
      missing: true,
    });
    // Child layer compBounds at t=2 reflects parent transform (parent at [300,200], scale [120,120] -> child local [50,80] becomes [300+60, 200+96] = [360, 296])
    expect(parsed.samples[1]!.layers[1]!.compBounds?.left).toBeCloseTo(360, 4);
    expect(parsed.samples[1]!.layers[1]!.compBounds?.top).toBeCloseTo(296, 4);
    // At t=5: layer 1 inactive because t < outPoint is strict (5 < 5 is false)
    expect(parsed.samples[2]!.layers[0]!.active).toBe(false);
    expect(env.undoEvents).toEqual([]);

    // preExpression: true evaluates pre-expression value ([100 + 2*50, 200] = [200, 200])
    const preRes = env.dispatch(AE_METHODS.SAMPLE_COMP, {
      times: [2],
      layerIndices: [1],
      propertyPaths: [["ADBE Transform Group", "ADBE Position"]],
      preExpression: true,
    });
    expect(preRes.ok).toBe(true);
    const parsedPre = AeSampleCompResultSchema.parse(preRes.data);
    expect(parsedPre.samples[0]!.layers[0]!.properties[0]?.value).toEqual([200, 200]);

    // Out-of-range explicit layerIndex throws ERR_HOST_EXECUTION
    const badIdxRes = env.dispatch(AE_METHODS.SAMPLE_COMP, {
      times: [0],
      layerIndices: [99],
    });
    expect(badIdxRes.ok).toBe(false);
    expect(badIdxRes.error?.code).toBe("ERR_HOST_EXECUTION");

    // > 50 enabled layers truncates to 50 with a warning
    const bigEnv = createRichTextAndSampleHarness(bundle, { extraEnabledLayers: 52 });
    const bigRes = bigEnv.dispatch(AE_METHODS.SAMPLE_COMP, {
      times: [0],
      propertyPaths: [["ADBE Transform Group", "ADBE Opacity"]],
    });
    expect(bigRes.ok).toBe(true);
    const parsedBig = AeSampleCompResultSchema.parse(bigRes.data);
    expect(parsedBig.samples[0]!.layers).toHaveLength(50);
    expect(parsedBig.warnings.length).toBeGreaterThanOrEqual(1);
  });

  it("Review Focus #3: supports ae.list_fonts and ae.sample_comp inside ae.batch_execute", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createRichTextAndSampleHarness(bundle);

    const batchRes = env.dispatch(AE_METHODS.BATCH_EXECUTE, {
      undoGroupName: "Pulse: inspect fonts & sample",
      steps: [
        {
          id: "fonts",
          method: AE_METHODS.LIST_FONTS,
          params: { family: "Inter" },
        },
        {
          id: "sample",
          method: AE_METHODS.SAMPLE_COMP,
          params: { times: [0, 1], layerIndices: [1] },
        },
      ],
    });

    expect(batchRes.ok).toBe(true);
    expect(env.undoEvents).toEqual(["begin:Pulse: inspect fonts & sample", "end"]);
    const receipts = batchRes.data?.receipts as Array<{
      id?: string;
      ok: boolean;
      result?: Record<string, unknown>;
    }>;
    expect(receipts).toHaveLength(2);
    expect(receipts[0]?.ok).toBe(true);
    expect(receipts[0]?.result?.totalCount).toBe(2);
    expect(receipts[1]?.ok).toBe(true);
    expect((receipts[1]?.result?.samples as unknown[]).length).toBe(2);
  });
});

describe("AE Expanded Deterministic Motion Proofing (Task 2.5)", () => {
  interface ProofingPropSpec {
    value: unknown;
    keyframes?: Array<{
      time: number;
      value: unknown;
      inInterp?: number;
      outInterp?: number;
    }>;
    expressionEnabled?: boolean;
    expression?: string;
    expressionError?: string;
    dimensionsSeparated?: boolean;
    throwOnValue?: boolean;
  }

  interface ProofingLayerSpec {
    index: number;
    name: string;
    kind:
      "text" | "shape" | "solid" | "precomp" | "av" | "null" | "camera" | "light" | "adjustment";
    enabled?: boolean;
    hasVideo?: boolean;
    inPoint?: number;
    outPoint?: number;
    startTime?: number;
    parentIndex?: number;
    solo?: boolean;
    shy?: boolean;
    locked?: boolean;
    motionBlur?: boolean;
    collapseTransformation?: boolean;
    localRect?: { left: number; top: number; width: number; height: number };
    anchor?: ProofingPropSpec;
    position?: ProofingPropSpec;
    posX?: ProofingPropSpec;
    posY?: ProofingPropSpec;
    scale?: ProofingPropSpec;
    rotation?: ProofingPropSpec;
    opacity?: ProofingPropSpec;
    effectExpressionError?: string;
    effectKeyframes?: Array<{ time: number; value: unknown }>;
    effectExpressionEnabled?: boolean;
    textDoc?: { text: string; fontSize?: number };
  }

  function createProofingVmHarness(
    bundle: string,
    specs: ProofingLayerSpec[],
    compOpts?: {
      width?: number;
      height?: number;
      duration?: number;
      frameRate?: number;
      motionBlur?: boolean;
    },
  ) {
    const PropertyTypeConst = { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 };
    const PropertyValueTypeConst = {
      NO_VALUE: 6412,
      ThreeD_SPATIAL: 6413,
      ThreeD: 6414,
      TwoD_SPATIAL: 6415,
      TwoD: 6416,
      OneD: 6417,
      TEXT_DOCUMENT: 6424,
    };
    const KeyframeInterpolationTypeConst = { LINEAR: 6612, BEZIER: 6613, HOLD: 6614 };

    class MockCompItem {
      id = 1;
      name = "ProofComp";
      width = compOpts?.width ?? 1920;
      height = compOpts?.height ?? 1080;
      frameRate = compOpts?.frameRate ?? 30;
      duration = compOpts?.duration ?? 5;
      pixelAspect = 1;
      time = 0;
      motionBlur = compOpts?.motionBlur ?? false;
      _layers: Array<Record<string, unknown>> = [];
      selectedLayers: Array<Record<string, unknown>> = [];
      get numLayers() {
        return this._layers.length;
      }
      layer(idx: number) {
        return this._layers[idx - 1] ?? null;
      }
    }

    class MockAVLayer {}
    class MockTextLayer extends MockAVLayer {}
    class MockShapeLayer extends MockAVLayer {}
    class MockCameraLayer {}
    class MockLightLayer {}

    function evalKeyframesAtTime(
      keyframes: Array<{ time: number; value: unknown }>,
      t: number,
    ): unknown {
      if (keyframes.length === 0) return undefined;
      if (t <= keyframes[0]!.time) return keyframes[0]!.value;
      const last = keyframes[keyframes.length - 1]!;
      if (t >= last.time) return last.value;
      for (let i = 0; i < keyframes.length - 1; i += 1) {
        const a = keyframes[i]!;
        const b = keyframes[i + 1]!;
        if (t >= a.time && t <= b.time) {
          const span = b.time - a.time;
          const frac = span > 0 ? (t - a.time) / span : 0;
          if (typeof a.value === "number" && typeof b.value === "number") {
            return a.value + (b.value - a.value) * frac;
          }
          if (Array.isArray(a.value) && Array.isArray(b.value)) {
            return a.value.map((v, idx) => {
              const bv = (b.value as number[])[idx] ?? v;
              return (v as number) + (bv - (v as number)) * frac;
            });
          }
          return a.value;
        }
      }
      return last.value;
    }

    function makeMockProp(
      name: string,
      matchName: string,
      valueType: number,
      spec: ProofingPropSpec,
    ) {
      const kfs = spec.keyframes ?? [];
      const prop: Record<string, unknown> = {
        name,
        matchName,
        propertyIndex: 1,
        propertyType: PropertyTypeConst.PROPERTY,
        propertyValueType: valueType,
        numKeys: kfs.length,
        expressionEnabled: spec.expressionEnabled ?? false,
        expression: spec.expression ?? "",
        expressionError: spec.expressionError ?? "",
        dimensionsSeparated: spec.dimensionsSeparated ?? false,
        valueAtTime(t: number) {
          if (kfs.length > 0) {
            return evalKeyframesAtTime(kfs, t);
          }
          return spec.value;
        },
        keyTime(k: number) {
          return kfs[k - 1]!.time;
        },
        keyValue(k: number) {
          return kfs[k - 1]!.value;
        },
        keyInInterpolationType(k: number) {
          return kfs[k - 1]?.inInterp ?? KeyframeInterpolationTypeConst.LINEAR;
        },
        keyOutInterpolationType(k: number) {
          return kfs[k - 1]?.outInterp ?? KeyframeInterpolationTypeConst.LINEAR;
        },
      };
      if (spec.throwOnValue) {
        Object.defineProperty(prop, "value", {
          get() {
            throw new Error("Position dimensions are separated");
          },
          enumerable: true,
        });
      } else {
        prop.value = spec.value;
      }
      return prop;
    }

    const textDocReadCounts = new Map<number, number>();
    const textDocValueAtTimeCounts = new Map<number, number>();

    const comp = new MockCompItem();
    const layersByIndex = new Map<number, Record<string, unknown>>();

    for (const spec of specs) {
      const proto =
        spec.kind === "text"
          ? MockTextLayer.prototype
          : spec.kind === "shape"
            ? MockShapeLayer.prototype
            : spec.kind === "camera"
              ? MockCameraLayer.prototype
              : spec.kind === "light"
                ? MockLightLayer.prototype
                : MockAVLayer.prototype;

      const layer = Object.create(proto) as Record<string, unknown>;
      layer.index = spec.index;
      layer.name = spec.name;
      layer.enabled = spec.enabled ?? true;
      if (typeof spec.hasVideo === "boolean") {
        layer.hasVideo = spec.hasVideo;
      }
      layer.inPoint = spec.inPoint ?? 0;
      layer.outPoint = spec.outPoint ?? comp.duration;
      layer.startTime = spec.startTime ?? 0;
      layer.parent = null;
      layer.solo = spec.solo ?? false;
      layer.shy = spec.shy ?? false;
      layer.locked = spec.locked ?? false;
      layer.motionBlur = spec.motionBlur ?? false;
      layer.collapseTransformation = spec.collapseTransformation ?? spec.kind === "shape";
      layer.adjustmentLayer = spec.kind === "adjustment";
      layer.nullLayer = spec.kind === "null";

      if (spec.kind === "solid") {
        layer.source = {
          width: comp.width,
          height: comp.height,
          mainSource: { color: [0, 0, 0] },
        };
      } else if (spec.kind === "precomp") {
        const subComp = new MockCompItem();
        subComp.id = 100 + spec.index;
        subComp.name = `${spec.name}_SourceComp`;
        layer.source = subComp;
      } else {
        layer.source = null;
      }

      if (spec.localRect) {
        const lr = spec.localRect;
        layer.sourceRectAtTime = () => ({ ...lr });
      }

      const anchorProp = makeMockProp(
        "Anchor Point",
        "ADBE Anchor Point",
        PropertyValueTypeConst.TwoD,
        spec.anchor ?? { value: [0, 0] },
      );
      const posProp = makeMockProp(
        "Position",
        "ADBE Position",
        PropertyValueTypeConst.TwoD_SPATIAL,
        spec.position ?? { value: [960, 540] },
      );
      const posXProp = makeMockProp(
        "X Position",
        "ADBE Position_0",
        PropertyValueTypeConst.OneD,
        spec.posX ?? { value: 960 },
      );
      const posYProp = makeMockProp(
        "Y Position",
        "ADBE Position_1",
        PropertyValueTypeConst.OneD,
        spec.posY ?? { value: 540 },
      );
      const scaleProp = makeMockProp(
        "Scale",
        "ADBE Scale",
        PropertyValueTypeConst.TwoD,
        spec.scale ?? { value: [100, 100] },
      );
      const rotProp = makeMockProp(
        "Rotation",
        "ADBE Rotate Z",
        PropertyValueTypeConst.OneD,
        spec.rotation ?? { value: 0 },
      );
      const opacityProp = makeMockProp(
        "Opacity",
        "ADBE Opacity",
        PropertyValueTypeConst.OneD,
        spec.opacity ?? { value: 100 },
      );

      const transformOrdered = [anchorProp, posProp, scaleProp, rotProp, opacityProp];
      if (spec.position?.dimensionsSeparated) {
        transformOrdered.push(posXProp, posYProp);
      }
      const transformByName: Record<string, Record<string, unknown>> = {
        "ADBE Anchor Point": anchorProp,
        "ADBE Position": posProp,
        "ADBE Position_0": posXProp,
        "ADBE Position_1": posYProp,
        "ADBE Scale": scaleProp,
        "ADBE Rotate Z": rotProp,
        "ADBE Opacity": opacityProp,
      };
      const transformGroup = {
        name: "Transform",
        matchName: "ADBE Transform Group",
        propertyIndex: 1,
        propertyType: PropertyTypeConst.NAMED_GROUP,
        numProperties: transformOrdered.length,
        property(key: string | number) {
          if (typeof key === "number") return transformOrdered[key - 1] ?? null;
          return transformByName[key] ?? null;
        },
      };

      const effectParam = makeMockProp(
        "Blurriness",
        "ADBE Gaussian Blur 2-0001",
        PropertyValueTypeConst.OneD,
        {
          value: 10,
          expressionError: spec.effectExpressionError ?? "",
          expressionEnabled: spec.effectExpressionEnabled ?? false,
          keyframes: spec.effectKeyframes ?? [],
        },
      );
      const effectGroup = {
        name: "Gaussian Blur",
        matchName: "ADBE Gaussian Blur 2",
        propertyIndex: 1,
        propertyType: PropertyTypeConst.NAMED_GROUP,
        numProperties: 1,
        property(key: string | number) {
          return key === 1 || key === "ADBE Gaussian Blur 2-0001" ? effectParam : null;
        },
      };
      const hasEffect =
        Boolean(spec.effectExpressionError) ||
        Boolean(spec.effectExpressionEnabled) ||
        (spec.effectKeyframes !== undefined && spec.effectKeyframes.length > 0);
      const effectParade = {
        name: "Effects",
        matchName: "ADBE Effect Parade",
        propertyIndex: 2,
        propertyType: PropertyTypeConst.INDEXED_GROUP,
        numProperties: hasEffect ? 1 : 0,
        property(key: string | number) {
          if (!hasEffect) return null;
          return key === 1 || key === "ADBE Gaussian Blur 2" ? effectGroup : null;
        },
      };

      let textGroup: Record<string, unknown> | null = null;
      if (spec.kind === "text") {
        textDocReadCounts.set(spec.index, 0);
        textDocValueAtTimeCounts.set(spec.index, 0);
        const docVal = {
          text: spec.textDoc?.text ?? "Hello",
          fontSize: spec.textDoc?.fontSize ?? 48,
        };
        const sourceTextProp: Record<string, unknown> = {
          name: "Source Text",
          matchName: "ADBE Text Document",
          propertyIndex: 1,
          propertyType: PropertyTypeConst.PROPERTY,
          propertyValueType: PropertyValueTypeConst.TEXT_DOCUMENT,
          numKeys: 0,
          expressionEnabled: false,
          expression: "",
          expressionError: "",
          valueAtTime() {
            textDocValueAtTimeCounts.set(
              spec.index,
              (textDocValueAtTimeCounts.get(spec.index) ?? 0) + 1,
            );
            return docVal;
          },
        };
        Object.defineProperty(sourceTextProp, "value", {
          get() {
            textDocReadCounts.set(spec.index, (textDocReadCounts.get(spec.index) ?? 0) + 1);
            return docVal;
          },
          enumerable: true,
        });
        textGroup = {
          name: "Text",
          matchName: "ADBE Text Properties",
          propertyIndex: 3,
          propertyType: PropertyTypeConst.NAMED_GROUP,
          numProperties: 1,
          property(key: string | number) {
            return key === 1 || key === "ADBE Text Document" ? sourceTextProp : null;
          },
        };
      }

      layer.numProperties = textGroup ? 3 : 2;
      layer.property = (key: string | number) => {
        if (key === "ADBE Transform Group" || key === "Transform") return transformGroup;
        if (key === "ADBE Effect Parade") return effectParade;
        if (key === "ADBE Text Properties") return textGroup;
        return null;
      };

      comp._layers.push(layer);
      layersByIndex.set(spec.index, layer);
    }

    for (const spec of specs) {
      if (spec.parentIndex !== undefined) {
        const child = layersByIndex.get(spec.index);
        const parent = layersByIndex.get(spec.parentIndex);
        if (child && parent) {
          child.parent = parent;
        }
      }
    }

    const undoEvents: string[] = [];
    const sandbox: Record<string, unknown> = {
      CompItem: MockCompItem,
      AVLayer: MockAVLayer,
      TextLayer: MockTextLayer,
      ShapeLayer: MockShapeLayer,
      CameraLayer: MockCameraLayer,
      LightLayer: MockLightLayer,
      PropertyType: PropertyTypeConst,
      PropertyValueType: PropertyValueTypeConst,
      KeyframeInterpolationType: KeyframeInterpolationTypeConst,
      $: { global: {} as Record<string, unknown> },
      app: {
        version: "27.0.0",
        project: {
          file: { name: "Proof.aep", fsName: "D:\\Projects\\Proof.aep" },
          numItems: 1,
          activeItem: comp,
          item(i: number) {
            return i === 1 ? comp : null;
          },
          itemByID(id: number) {
            return id === 1 ? comp : null;
          },
        },
        beginUndoGroup(name: string) {
          undoEvents.push(`begin:${name}`);
        },
        endUndoGroup() {
          undoEvents.push("end");
        },
      },
    };

    const vmCtx = vm.createContext(sandbox);
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.isArray;",
        "delete Object.keys;",
        "delete String.prototype.trim;",
      ].join("\n"),
      vmCtx,
    );
    vm.runInContext(bundle, vmCtx);
    const dispatchFn = (sandbox.$ as { global: Record<string, unknown> }).global
      .__pulseAeDispatch as (payload: string) => string;

    const runReview = () => {
      const raw = dispatchFn(
        JSON.stringify({
          method: AE_METHODS.BATCH_EXECUTE,
          params: {
            reviewMotion: true,
            steps: [{ method: AE_METHODS.GET_PROJECT_STATE, params: {} }],
          },
        }),
      );
      const parsed = JSON.parse(raw) as {
        ok: boolean;
        data?: Record<string, unknown>;
        error?: { code: string; message: string };
      };
      expect(parsed.ok).toBe(true);
      return AeBatchExecuteResultSchema.parse(parsed.data);
    };

    return {
      comp,
      undoEvents,
      textDocReadCounts,
      textDocValueAtTimeCounts,
      runReview,
      KeyframeInterpolationTypeConst,
    };
  }

  it("Review Focus #4: enforces AE 27.0 TextDocument crash guard across 12 text layers (<=1 read/layer, <=10 total, 0 valueAtTime, sourceRectAtTime fallback on layers #11-#12)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const specs: ProofingLayerSpec[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const isBeyondCap = i > 10;
      specs.push({
        index: i,
        name: `Text_${i}`,
        kind: "text",
        inPoint: 0,
        outPoint: 10,
        position: {
          value: [100 + ((i - 1) % 4) * 450, 150 + Math.floor((i - 1) / 4) * 300],
          keyframes: [
            {
              time: 0,
              value: [100 + ((i - 1) % 4) * 450, 150 + Math.floor((i - 1) / 4) * 300],
              inInterp: 6613,
              outInterp: 6613,
            },
            {
              time: 5,
              value: [120 + ((i - 1) % 4) * 450, 150 + Math.floor((i - 1) / 4) * 300],
              inInterp: 6613,
              outInterp: 6613,
            },
            {
              time: 10,
              value: [100 + ((i - 1) % 4) * 450, 150 + Math.floor((i - 1) / 4) * 300],
              inInterp: 6613,
              outInterp: 6613,
            },
          ],
        },
        localRect: {
          left: 0,
          top: 0,
          width: 200,
          // Layers #11 and #12 have small visual height (< 23.76px) to verify sourceRectAtTime fallback!
          height: isBeyondCap ? 16 : 60,
        },
        textDoc: {
          text:
            i === 2 ? "This sentence has way too many characters for a tiny visible window!" : "Hi",
          // Layer #1 has small fontSize (< 23.76px) caught via single-shot doc read
          fontSize: i === 1 ? 18 : 48,
        },
      });
    }

    const env = createProofingVmHarness(bundle, specs, {
      width: 1920,
      height: 1080,
      duration: 10,
    });
    const batchResult = env.runReview();

    let totalReads = 0;
    let totalValueAtTimeCalls = 0;
    for (let i = 1; i <= 12; i += 1) {
      const reads = env.textDocReadCounts.get(i) ?? 0;
      const vat = env.textDocValueAtTimeCounts.get(i) ?? 0;
      expect(reads).toBeLessThanOrEqual(1);
      expect(vat).toBe(0);
      totalReads += reads;
      totalValueAtTimeCalls += vat;
    }

    expect(totalReads).toBeLessThanOrEqual(10);
    expect(totalReads).toBe(10);
    expect(env.textDocReadCounts.get(11)).toBe(0);
    expect(env.textDocReadCounts.get(12)).toBe(0);
    expect(totalValueAtTimeCalls).toBe(0);

    // Layers #1, #11, and #12 all emit small_text (#1 via fontSize, #11 & #12 via sourceRectAtTime!)
    const smallTextLayers = batchResult.reviewFindings
      .filter((f) => f.code === "small_text")
      .map((f) => f.layerIndex);
    expect(smallTextLayers).toContain(1);
    expect(smallTextLayers).toContain(11);
    expect(smallTextLayers).toContain(12);
    expect(smallTextLayers).not.toContain(3);
  });

  it("Review Focus #5: preserves all 5 legacy reviewMotion checks and uses shared 2D affine computeLayerCompBounds for rotated/scaled/parented bbox_clipping and bbox_overlap", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Legacy 5 checks parity
    const legacyEnv = createProofingVmHarness(
      bundle,
      [
        {
          index: 1,
          name: "ZeroDur",
          kind: "solid",
          inPoint: 2,
          outPoint: 2,
          position: { value: [960, 540] },
        },
        {
          index: 2,
          name: "Offscreen",
          kind: "solid",
          inPoint: 0,
          outPoint: 5,
          position: { value: [-300, 540] },
        },
        {
          index: 3,
          name: "LinearMoved",
          kind: "solid",
          inPoint: 0,
          outPoint: 5,
          position: { value: [960, 540] },
          opacity: {
            value: 100,
            keyframes: [
              { time: 0, value: 0, inInterp: 6612, outInterp: 6612 },
              { time: 1, value: 100, inInterp: 6612, outInterp: 6612 },
            ],
          },
          effectExpressionError: "ReferenceError: badVar is not defined",
        },
        {
          index: 4,
          name: "UnisonThird",
          kind: "solid",
          inPoint: 0,
          outPoint: 5,
          position: { value: [960, 540] },
        },
      ],
      { width: 1920, height: 1080, duration: 5 },
    );

    const legacyResult = legacyEnv.runReview();
    const legacyCodes = legacyResult.reviewFindings.map((f) => f.code);
    expect(legacyCodes).toContain("zero_duration_layer");
    expect(legacyCodes).toContain("off_screen_bounds");
    expect(legacyCodes).toContain("linear_only_keyframes");
    expect(legacyCodes).toContain("expression_error");
    expect(legacyCodes).toContain("unison_start_times");
    // Unparented off-screen solid should NOT double-emit bbox_clipping
    expect(
      legacyResult.reviewFindings.filter(
        (f) => f.code === "bbox_clipping" && f.layerName === "Offscreen",
      ),
    ).toHaveLength(0);

    // 2. Rotated/scaled/parented bbox_clipping + bbox_overlap via shared computeLayerCompBounds
    const affineEnv = createProofingVmHarness(
      bundle,
      [
        // Layer 1: Rotated 45° + scaled 200% shape near right edge (position inside comp [1800, 540], bounds extend > 1920!)
        {
          index: 1,
          name: "RotatedEdgeShape",
          kind: "shape",
          inPoint: 0,
          outPoint: 5,
          position: { value: [1800, 540] },
          anchor: { value: [0, 0] },
          scale: { value: [200, 200] },
          rotation: { value: 45 },
          collapseTransformation: true,
          localRect: { left: 0, top: 0, width: 120, height: 80 },
        },
        // Layer 2: Parent null at [500, 400] rotated 90° and scaled 200%
        {
          index: 2,
          name: "RigNull",
          kind: "null",
          inPoint: 0,
          outPoint: 5,
          position: { value: [500, 400] },
          scale: { value: [200, 200] },
          rotation: { value: 90 },
        },
        // Layer 3: Parented text (local pos [50, 0] -> rotated 90° & scaled 2x around [500,400] => comp [500, 500], rect extends to y=500..700, x=380..500)
        {
          index: 3,
          name: "ParentedTextA",
          kind: "text",
          parentIndex: 2,
          inPoint: 0,
          outPoint: 5,
          position: { value: [50, 0] },
          anchor: { value: [0, 0] },
          localRect: { left: 0, top: 0, width: 100, height: 60 },
          textDoc: { text: "Title A", fontSize: 48 },
        },
        // Layer 4: Static text sitting directly over ParentedTextA's transformed comp bounds ([380..500, 500..700])
        {
          index: 4,
          name: "StaticTextB",
          kind: "text",
          inPoint: 0,
          outPoint: 5,
          position: { value: [390, 520] },
          anchor: { value: [0, 0] },
          localRect: { left: 0, top: 0, width: 100, height: 120 },
          textDoc: { text: "Title B", fontSize: 48 },
        },
        // Layer 5: Non-overlapping time text at exact same position as StaticTextB (must NOT trigger bbox_overlap)
        {
          index: 5,
          name: "LaterTextC",
          kind: "text",
          inPoint: 5.5,
          outPoint: 9.5,
          position: { value: [390, 520] },
          anchor: { value: [0, 0] },
          localRect: { left: 0, top: 0, width: 100, height: 120 },
          textDoc: { text: "Title C", fontSize: 48 },
        },
        // Layer 6: Zero-opacity text over StaticTextB (must NOT trigger bbox_overlap)
        {
          index: 6,
          name: "HiddenOpacityTextD",
          kind: "text",
          inPoint: 0,
          outPoint: 5,
          position: { value: [390, 520] },
          anchor: { value: [0, 0] },
          opacity: { value: 0 },
          localRect: { left: 0, top: 0, width: 100, height: 120 },
          textDoc: { text: "Title D", fontSize: 48 },
        },
        // Layer 7: Parent null near left edge pushing parented child past left=-1
        {
          index: 7,
          name: "LeftEdgeParent",
          kind: "null",
          inPoint: 0,
          outPoint: 5,
          position: { value: [20, 300] },
        },
        // Layer 8: Parented text whose local pos [10, 0] is positive, rotated 180° so rect extends to x = -70 (< -1)
        {
          index: 8,
          name: "ParentedClippedText",
          kind: "text",
          parentIndex: 7,
          inPoint: 0,
          outPoint: 5,
          position: { value: [10, 0] },
          rotation: { value: 180 },
          anchor: { value: [0, 0] },
          localRect: { left: 0, top: 0, width: 100, height: 60 },
          textDoc: { text: "Clip", fontSize: 48 },
        },
      ],
      { width: 1920, height: 1080, duration: 10 },
    );

    const affineResult = affineEnv.runReview();
    const clippingFindings = affineResult.reviewFindings.filter((f) => f.code === "bbox_clipping");
    expect(clippingFindings.some((f) => f.layerName === "RotatedEdgeShape")).toBe(true);
    expect(clippingFindings.some((f) => f.layerName === "ParentedClippedText")).toBe(true);
    expect(affineResult.reviewFindings.filter((f) => f.code === "off_screen_bounds")).toHaveLength(
      0,
    );

    const overlapFindings = affineResult.reviewFindings.filter((f) => f.code === "bbox_overlap");
    expect(overlapFindings).toHaveLength(1);
    expect(overlapFindings[0]!.message).toContain("ParentedTextA");
    expect(overlapFindings[0]!.message).toContain("StaticTextB");
  });

  it("detects all remaining expanded proofing checks: layer_flag_left_on, motion_blur_mismatch, upscaled_vector_no_collapse, insufficient_read_time, empty_boundary_frame, and dead_air_hold", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // A. Flags (including disabled shy/locked), motionBlur mismatch (compBlur=false), upscaled vector no collapse,
    // insufficient_read_time, empty_boundary_frame (both first and last frame), dead_air_hold
    const envA = createProofingVmHarness(
      bundle,
      [
        {
          index: 1,
          name: "DisabledFlagged",
          kind: "solid",
          enabled: false,
          shy: true,
          locked: true,
          inPoint: 0,
          outPoint: 6,
        },
        {
          index: 2,
          name: "SoloBlurVector",
          kind: "precomp",
          enabled: true,
          solo: true,
          motionBlur: true,
          collapseTransformation: false,
          inPoint: 0.5,
          outPoint: 5.5,
          position: { value: [960, 540] },
          scale: {
            value: [100, 100],
            keyframes: [
              { time: 0.5, value: [100, 100], inInterp: 6613, outInterp: 6613 },
              { time: 1.5, value: [140, 140], inInterp: 6613, outInterp: 6613 },
              { time: 4.5, value: [140, 140], inInterp: 6613, outInterp: 6613 },
              { time: 5.5, value: [100, 100], inInterp: 6613, outInterp: 6613 },
            ],
          },
        },
        {
          index: 3,
          name: "FastSubtitle",
          kind: "text",
          enabled: true,
          inPoint: 1,
          outPoint: 2,
          position: { value: [400, 500] },
          localRect: { left: 0, top: 0, width: 600, height: 60 },
          textDoc: {
            text: "This caption is definitely way too long to be read inside one single second!",
            fontSize: 48,
          },
        },
      ],
      { width: 1920, height: 1080, duration: 6, frameRate: 30, motionBlur: false },
    );

    const resA = envA.runReview();
    const flags = resA.reviewFindings.filter((f) => f.code === "layer_flag_left_on");
    expect(flags.some((f) => f.layerName === "SoloBlurVector" && f.severity === "warning")).toBe(
      true,
    );
    expect(
      flags.filter((f) => f.layerName === "DisabledFlagged" && f.severity === "info"),
    ).toHaveLength(2);

    expect(
      resA.reviewFindings.some(
        (f) => f.code === "motion_blur_mismatch" && f.layerName === "SoloBlurVector",
      ),
    ).toBe(true);

    expect(
      resA.reviewFindings.some(
        (f) => f.code === "upscaled_vector_no_collapse" && f.layerName === "SoloBlurVector",
      ),
    ).toBe(true);

    expect(
      resA.reviewFindings.some(
        (f) => f.code === "insufficient_read_time" && f.layerName === "FastSubtitle",
      ),
    ).toBe(true);

    const emptyBoundaries = resA.reviewFindings.filter((f) => f.code === "empty_boundary_frame");
    expect(emptyBoundaries).toHaveLength(2);

    const deadAir = resA.reviewFindings.filter((f) => f.code === "dead_air_hold");
    expect(deadAir.length).toBeGreaterThanOrEqual(1);
    expect(deadAir[0]!.severity).toBe("info");

    // B. comp.motionBlur = true + animated layer with motionBlur = false -> motion_blur_mismatch;
    // expressionEnabled across full comp -> NO dead_air_hold; full coverage -> NO empty_boundary_frame
    const envB = createProofingVmHarness(
      bundle,
      [
        {
          index: 1,
          name: "AnimatedNoBlur",
          kind: "shape",
          enabled: true,
          motionBlur: false,
          collapseTransformation: true,
          inPoint: 0,
          outPoint: 5,
          position: {
            value: [960, 540],
            expressionEnabled: true,
            expression: "wiggle(2, 20)",
          },
          localRect: { left: 0, top: 0, width: 100, height: 100 },
        },
        {
          index: 2,
          name: "UpscaledSolidIgnored",
          kind: "solid",
          enabled: true,
          motionBlur: true,
          collapseTransformation: false,
          inPoint: 0,
          outPoint: 5,
          scale: { value: [200, 200] },
        },
      ],
      { width: 1920, height: 1080, duration: 5, frameRate: 30, motionBlur: true },
    );

    const resB = envB.runReview();
    expect(
      resB.reviewFindings.some(
        (f) => f.code === "motion_blur_mismatch" && f.layerName === "AnimatedNoBlur",
      ),
    ).toBe(true);
    expect(resB.reviewFindings.some((f) => f.code === "upscaled_vector_no_collapse")).toBe(false);
    expect(resB.reviewFindings.some((f) => f.code === "empty_boundary_frame")).toBe(false);
    expect(resB.reviewFindings.some((f) => f.code === "dead_air_hold")).toBe(false);
  });

  it("excludes audio-only AV layers (hasVideo: false) from visual checks so empty_boundary_frame still triggers", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createProofingVmHarness(
      bundle,
      [
        {
          index: 1,
          name: "Voiceover.wav",
          kind: "av",
          enabled: true,
          hasVideo: false,
          motionBlur: true,
          inPoint: 0,
          outPoint: 5,
        },
      ],
      { width: 1920, height: 1080, duration: 5, frameRate: 30, motionBlur: false },
    );

    const res = env.runReview();
    const emptyBoundaries = res.reviewFindings.filter((f) => f.code === "empty_boundary_frame");
    expect(emptyBoundaries).toHaveLength(2);
    expect(res.reviewFindings.some((f) => f.code === "motion_blur_mismatch")).toBe(false);
  });
});

describe("Task 3.0 AE 25.6 live-verified reliability host fixes", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("ae_modify_layer guards collapseTransformation using canSetCollapseTransformation (safe no-op when equal, ERR_HOST_EXECUTION when different)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}
    function ShapeLayer() {}
    function AVLayer() {}
    function TextLayer() {}
    function CameraLayer() {}
    function LightLayer() {}

    const shapeCollapseWrites: boolean[] = [];
    const shapeLayer = Object.assign(Object.create(ShapeLayer.prototype), {
      index: 1,
      name: "Badge Shape",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      canSetCollapseTransformation: false,
      numProperties: 0,
      property: () => null,
    });
    Object.defineProperty(shapeLayer, "collapseTransformation", {
      enumerable: true,
      configurable: true,
      get() {
        return true;
      },
      set(val: boolean) {
        shapeCollapseWrites.push(val);
        throw new Error(
          'After Effects error: Can not set collapseTransformation on Layer "Badge Shape". Check layer.canSetCollapseTransformation before setting.',
        );
      },
    });

    const precompCollapseWrites: boolean[] = [];
    let precompCollapse = false;
    const precompLayer = Object.assign(Object.create(AVLayer.prototype), {
      index: 2,
      name: "Precomp Layer",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      canSetCollapseTransformation: true,
      numProperties: 0,
      property: () => null,
    });
    Object.defineProperty(precompLayer, "collapseTransformation", {
      enumerable: true,
      configurable: true,
      get() {
        return precompCollapse;
      },
      set(val: boolean) {
        precompCollapseWrites.push(val);
        precompCollapse = val;
      },
    });

    const layers = [shapeLayer, precompLayer];
    const undoEvents: string[] = [];
    const comp = Object.assign(Object.create(CompItem.prototype), {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: layers.length,
      selectedLayers: [],
      layer: (idx: number) => layers[idx - 1] ?? null,
    });

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.6x101",
        beginUndoGroup: (label: string) => undoEvents.push("begin:" + label),
        endUndoGroup: () => undoEvents.push("end"),
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      CompItem,
      TextLayer,
      ShapeLayer,
      AVLayer,
      CameraLayer,
      LightLayer,
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: { NO_VALUE: 6412 },
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    // 1. Safe no-op when canSetCollapseTransformation === false and requested value matches current (true === true)
    const noopRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 1, collapseTransformation: true },
        }),
      ),
    ) as {
      ok: boolean;
      data?: { updatedFields: string[]; warnings?: string[] };
    };
    expect(noopRes.ok).toBe(true);
    expect(shapeCollapseWrites).toEqual([]);
    expect(noopRes.data?.updatedFields).toEqual([]);
    expect(noopRes.data?.warnings?.length).toBeGreaterThan(0);
    expect(undoEvents).toEqual(["begin:Pulse: ae.modify_layer", "end"]);

    // 2. Throws clear ERR_HOST_EXECUTION when canSetCollapseTransformation === false and requested value differs (false !== true)
    const mismatchRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 1, collapseTransformation: false },
        }),
      ),
    ) as {
      ok: boolean;
      error?: { code: string; message: string };
    };
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(mismatchRes.error?.message).toContain("canSetCollapseTransformation");
    expect(shapeCollapseWrites).toEqual([]);
    expect(undoEvents).toEqual([
      "begin:Pulse: ae.modify_layer",
      "end",
      "begin:Pulse: ae.modify_layer",
      "end",
    ]);

    // 3. Normal toggle succeeds when canSetCollapseTransformation === true
    const okRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.MODIFY_LAYER,
          params: { layerIndex: 2, collapseTransformation: true },
        }),
      ),
    ) as {
      ok: boolean;
      data?: { updatedFields: string[]; warnings?: string[] };
    };
    expect(okRes.ok).toBe(true);
    expect(precompCollapseWrites).toEqual([true]);
    expect(okRes.data?.updatedFields).toContain("collapseTransformation");
    expect(okRes.data?.warnings).toBeUndefined();
  });

  it("ae_set_property with replaceKeyframes: true removes pre-existing keys highest-index-first before writing new keyframes, while default false preserves existing keys", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}
    function AVLayer() {}
    function TextLayer() {}
    function ShapeLayer() {}
    function CameraLayer() {}
    function LightLayer() {}

    const removedOrder: number[] = [];
    const keyframes: Array<{ time: number; value: unknown }> = [
      { time: 0.0, value: 0 },
      { time: 0.5, value: 50 },
      { time: 1.0, value: 100 },
    ];
    let staticValue: unknown = 100;

    const opacityProp = {
      name: "Opacity",
      matchName: "ADBE Opacity",
      propertyIndex: 1,
      propertyType: 6212,
      propertyValueType: 6417,
      get numKeys() {
        return keyframes.length;
      },
      get value() {
        return staticValue;
      },
      expressionEnabled: false,
      expression: "",
      expressionError: "",
      setValue(v: unknown) {
        staticValue = v;
      },
      setValueAtTime(t: number, v: unknown) {
        const existing = keyframes.find((k) => Math.abs(k.time - t) < 1e-6);
        if (existing) {
          existing.value = v;
        } else {
          keyframes.push({ time: t, value: v });
          keyframes.sort((a, b) => a.time - b.time);
        }
        staticValue = v;
      },
      removeKey(keyIndex: number) {
        if (keyIndex < 1 || keyIndex > keyframes.length) {
          throw new Error("Key index out of range: " + String(keyIndex));
        }
        removedOrder.push(keyIndex);
        keyframes.splice(keyIndex - 1, 1);
      },
      nearestKeyIndex(t: number) {
        let best = 1;
        let bestDist = Infinity;
        for (let i = 0; i < keyframes.length; i += 1) {
          const d = Math.abs(keyframes[i]!.time - t);
          if (d < bestDist) {
            bestDist = d;
            best = i + 1;
          }
        }
        return best;
      },
      setTemporalEaseAtKey: () => undefined,
    };

    const transformGroup = {
      name: "Transform",
      matchName: "ADBE Transform Group",
      propertyIndex: 1,
      propertyType: 6214,
      property: (key: string) => (key === "ADBE Opacity" ? opacityProp : null),
    };

    const layer = Object.assign(Object.create(AVLayer.prototype), {
      index: 1,
      name: "Hero",
      enabled: true,
      inPoint: 0,
      outPoint: 5,
      startTime: 0,
      parent: null,
      property: (key: string) => (key === "ADBE Transform Group" ? transformGroup : null),
    });

    const comp = Object.assign(Object.create(CompItem.prototype), {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
      layer: () => layer,
    });

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.6x101",
        beginUndoGroup: () => undefined,
        endUndoGroup: () => undefined,
        project: {
          file: null,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      CompItem,
      TextLayer,
      ShapeLayer,
      AVLayer,
      CameraLayer,
      LightLayer,
      PropertyType: { PROPERTY: 6212, INDEXED_GROUP: 6213, NAMED_GROUP: 6214 },
      PropertyValueType: {
        NO_VALUE: 6412,
        OneD: 6417,
        TwoD: 6416,
        ThreeD: 6414,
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

    // 1. Default replaceKeyframes: false preserves existing keyframes (appends 2.0s)
    const preserveRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: 1,
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            keyframes: [{ time: 2.0, value: 25 }],
          },
        }),
      ),
    ) as { ok: boolean; data?: { applied: { keyframesSet: number; keyframesRemoved?: number } } };
    expect(preserveRes.ok).toBe(true);
    expect(removedOrder).toEqual([]);
    expect(keyframes).toHaveLength(4);
    expect(preserveRes.data?.applied.keyframesRemoved).toBeUndefined();

    // 2. replaceKeyframes: true removes all 4 existing keys highest-index-first (4, 3, 2, 1) before writing 2 new keys
    const replaceRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: 1,
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            replaceKeyframes: true,
            keyframes: [
              { time: 0.2, value: 10 },
              { time: 0.8, value: 90 },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data?: { applied: { keyframesSet: number; keyframesRemoved?: number } } };
    expect(replaceRes.ok).toBe(true);
    expect(removedOrder).toEqual([4, 3, 2, 1]);
    expect(keyframes).toEqual([
      { time: 0.2, value: 10 },
      { time: 0.8, value: 90 },
    ]);
    expect(replaceRes.data?.applied.keyframesSet).toBe(2);
    expect(replaceRes.data?.applied.keyframesRemoved).toBe(4);

    // 3. replaceKeyframes: true with static value clears remaining 2 keys and writes static value
    removedOrder.length = 0;
    const clearToStaticRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.SET_PROPERTY,
          params: {
            layerIndex: 1,
            propertyPath: ["ADBE Transform Group", "ADBE Opacity"],
            replaceKeyframes: true,
            value: 75,
          },
        }),
      ),
    ) as { ok: boolean; data?: { applied: { valueSet: boolean; keyframesRemoved?: number } } };
    expect(clearToStaticRes.ok).toBe(true);
    expect(removedOrder).toEqual([2, 1]);
    expect(keyframes).toEqual([]);
    expect(staticValue).toBe(75);
    expect(clearToStaticRes.data?.applied.valueSet).toBe(true);
    expect(clearToStaticRes.data?.applied.keyframesRemoved).toBe(2);
  });
});
