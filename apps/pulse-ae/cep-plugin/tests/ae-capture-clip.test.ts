import { execFileSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { deflateSync } from "node:zlib";
import { AE_METHODS, PulseError, type ExecutionContext } from "@pulse/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AeCepHostAdapter, detectDuplicateFrameHashes } from "../src/ae-host-adapter.js";
import {
  findAerenderBinary,
  resolveDefaultAerenderPath,
  runAerenderClip,
} from "../src/aerender-runner.js";
import { downsamplePngBuffer } from "../src/png-contact-sheet.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const hostBuildScript = path.join(pluginRoot, "host", "build-host.mjs");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-ae-host.jsx");

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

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
): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + stride)] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = y * (1 + stride) + 1 + x * 4;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      raw[p + 3] = rgba[3];
    }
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

const SAMPLE_PNG = createSolidPng(8, 6, [120, 180, 240, 255]);

const readCtx: ExecutionContext = {
  requestId: "req-clip-1",
  clientId: "test-client",
  tier: "read",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-ae-clip-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function createFakeChildProcess(opts: {
  pid?: number;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  error?: NodeJS.ErrnoException;
  delayMs?: number;
  neverClose?: boolean;
  onSpawn?: () => Promise<void> | void;
}): ChildProcess {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: opts.pid ?? 4242,
    stdout,
    stderr,
    stdin: null,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal?: NodeJS.Signals) => {
      child.killed = true;
      child.signalCode = signal ?? "SIGTERM";
      return true;
    }),
  });

  setTimeout(() => {
    void Promise.resolve(opts.onSpawn?.()).then(() => {
      if (opts.error) {
        child.emit("error", opts.error);
        return;
      }
      if (opts.stdout) {
        stdout.write(opts.stdout);
      }
      if (opts.stderr) {
        stderr.write(opts.stderr);
      }
      if (!opts.neverClose) {
        stdout.end();
        stderr.end();
        const code = opts.exitCode ?? 0;
        child.exitCode = code;
        child.emit("close", code, null);
      }
    });
  }, opts.delayMs ?? 5);

  return child as unknown as ChildProcess;
}

function parseAeDispatchScript(script: string): {
  method: string;
  params: Record<string, unknown>;
} {
  const prefix = "__pulseAeDispatch(";
  if (!script.startsWith(prefix) || !script.endsWith(")")) {
    throw new Error(`Unexpected evalScript: ${script}`);
  }
  const literal = script.slice(prefix.length, -1);
  const payload = JSON.parse(JSON.parse(literal) as string) as {
    method: string;
    params?: Record<string, unknown>;
  };
  return { method: payload.method, params: payload.params ?? {} };
}

describe("ae.get_live_context ExtendScript host handler", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("returns active comp, HH:MM:SS:FF timecode, work area, projectPath, and selectedLayers without mutating comp state", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const resolutionWrites: unknown[] = [];
    const undoEvents: string[] = [];

    function CompItem() {}
    function TextLayer() {}
    function ShapeLayer() {}
    function AVLayer() {}
    function CameraLayer() {}
    function LightLayer() {}

    const selectedText = Object.assign(Object.create(TextLayer.prototype), {
      index: 1,
      name: "Hero Title",
    });
    const selectedShape = Object.assign(Object.create(ShapeLayer.prototype), {
      index: 2,
      name: "Lower Third Bar",
    });

    const comp = Object.assign(Object.create(CompItem.prototype), {
      id: 101,
      name: "Main 1080p",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 12,
      pixelAspect: 1,
      time: 2.5,
      workAreaStart: 1.0,
      workAreaDuration: 5.5,
      numLayers: 2,
      selectedLayers: [selectedText, selectedShape],
      _res: [2, 2] as [number, number],
      get resolutionFactor(): [number, number] {
        return this._res;
      },
      set resolutionFactor(next: [number, number]) {
        resolutionWrites.push(next);
        this._res = next;
      },
    });

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        beginUndoGroup: (label: string) => undoEvents.push("begin:" + label),
        endUndoGroup: () => undoEvents.push("end"),
        project: {
          file: { name: "Launch.aep", fsName: "D:\\Projects\\Launch.aep" },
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
    const raw = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_LIVE_CONTEXT, params: {} })),
    ) as { ok: boolean; data: Record<string, unknown> };

    expect(raw.ok).toBe(true);
    expect(raw.data).toEqual({
      hasActiveComp: true,
      comp: {
        id: 101,
        name: "Main 1080p",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 12,
        numLayers: 2,
      },
      projectPath: "D:\\Projects\\Launch.aep",
      playheadSec: 2.5,
      timecode: "00:00:02:15",
      workAreaStartSec: 1.0,
      workAreaDurationSec: 5.5,
      selectedLayers: [
        { index: 1, name: "Hero Title", layerType: "text" },
        { index: 2, name: "Lower Third Bar", layerType: "shape" },
      ],
    });
    expect(resolutionWrites).toEqual([]);
    expect(undoEvents).toEqual([]);
  });

  it("returns clean hasActiveComp: false when no composition is active", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        project: {
          file: null,
          numItems: 0,
          activeItem: null,
          item: () => null,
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
    const raw = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_LIVE_CONTEXT, params: {} })),
    ) as { ok: boolean; data: Record<string, unknown> };

    expect(raw.ok).toBe(true);
    expect(raw.data).toEqual({
      hasActiveComp: false,
      comp: null,
      projectPath: null,
      playheadSec: null,
      timecode: null,
      workAreaStartSec: null,
      workAreaDurationSec: null,
      selectedLayers: [],
    });
  });

  it("reports projectDirty when project.dirty is a boolean", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}

    const comp = Object.assign(Object.create(CompItem.prototype), {
      id: 42,
      name: "Dirty Comp",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      workAreaStart: 0,
      workAreaDuration: 5,
      numLayers: 0,
      selectedLayers: [],
    });

    let dirtyFlag = true;
    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.6x101",
        effects: [],
        project: {
          file: { name: "Dirty.aep", fsName: "D:\\Projects\\Dirty.aep" },
          get dirty() {
            return dirtyFlag;
          },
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
      PropertyValueType: { NO_VALUE: 6412 },
    });
    vm.runInContext(bundle, vmCtx);
    const dispatch = vmCtx.__pulseAeDispatch as (payload: string) => string;

    const dirtyRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_LIVE_CONTEXT, params: {} })),
    ) as { ok: boolean; data: { projectDirty?: boolean } };
    expect(dirtyRes.ok).toBe(true);
    expect(dirtyRes.data.projectDirty).toBe(true);

    dirtyFlag = false;
    const cleanRes = JSON.parse(
      dispatch(JSON.stringify({ method: AE_METHODS.GET_LIVE_CONTEXT, params: {} })),
    ) as { ok: boolean; data: { projectDirty?: boolean } };
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.data.projectDirty).toBe(false);
  });
});

describe("ae.render_overlay render_preview_clip ExtendScript host handler", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  function createPreviewRenderVm(
    bundle: string,
    opts?: {
      templates?: string[];
      throwOnRender?: boolean;
      compDuration?: number;
      compFrameRate?: number;
      throwOnItemIndex?: number;
      enforceDurationBounds?: boolean;
    },
  ) {
    function CompItem() {}
    const compDuration = opts?.compDuration ?? 10;
    const compFrameRate = opts?.compFrameRate ?? 30;
    const comp = Object.assign(Object.create(CompItem.prototype), {
      id: 77,
      name: "Unsaved Preview Comp",
      width: 1920,
      height: 1080,
      frameRate: compFrameRate,
      duration: compDuration,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
    });

    const RQItemStatus = {
      QUEUED: 3015,
      UNQUEUED: 3014,
      DONE: 3019,
    };

    const existingQueuedItem = {
      status: RQItemStatus.QUEUED,
      render: true,
      remove: vi.fn(),
      outputModule: () => ({ templates: [], file: null }),
    };
    const existingDoneItem = {
      status: RQItemStatus.DONE,
      render: false,
      remove: vi.fn(),
      outputModule: () => ({ templates: [], file: null }),
    };

    const rqItems: Array<Record<string, unknown>> = [existingQueuedItem, existingDoneItem];
    const events: string[] = [];
    const saveSpy = vi.fn();
    let appliedTemplate: string | null = null;
    let appliedFile: string | null = null;
    let tempRemoved = false;
    let capturedStart: number | undefined;
    let capturedDur: number | undefined;
    let existingRenderDuringRender: boolean | undefined;

    const rq = {
      get numItems() {
        return rqItems.length;
      },
      item: (idx: number) => {
        if (opts?.throwOnItemIndex !== undefined && idx === opts.throwOnItemIndex) {
          throw new Error(`RenderQueue item(${idx}) access error`);
        }
        return rqItems[idx - 1] ?? null;
      },
      items: {
        add: (_targetComp: unknown) => {
          const tempItem: Record<string, unknown> = {
            status: RQItemStatus.QUEUED,
            render: true,
            get timeSpanStart() {
              return capturedStart;
            },
            set timeSpanStart(v: number | undefined) {
              if (
                opts?.enforceDurationBounds &&
                typeof v === "number" &&
                (v < 0 || v >= compDuration)
              ) {
                throw new Error(
                  `After Effects error: timeSpanStart (${v}) out of range for comp duration (${compDuration})`,
                );
              }
              capturedStart = v;
            },
            get timeSpanDuration() {
              return capturedDur;
            },
            set timeSpanDuration(v: number | undefined) {
              if (
                opts?.enforceDurationBounds &&
                typeof v === "number" &&
                (v <= 0 || (capturedStart ?? 0) + v > compDuration)
              ) {
                throw new Error(
                  `After Effects error: timeSpanDuration (${v}) exceeds comp.duration - timeSpanStart (${compDuration - (capturedStart ?? 0)})`,
                );
              }
              capturedDur = v;
            },
            outputModule: () => ({
              templates: opts?.templates ?? [
                "Lossless",
                "H.264",
                "H.264 - Match Render Settings - 15 Mbps",
              ],
              applyTemplate: (tpl: string) => {
                appliedTemplate = tpl;
                events.push("applyTemplate:" + tpl);
              },
              get file() {
                return appliedFile ? { fsName: appliedFile } : null;
              },
              set file(f: { fsName: string } | null) {
                appliedFile = f ? f.fsName : null;
              },
            }),
            remove: () => {
              tempRemoved = true;
              const idx = rqItems.indexOf(tempItem);
              if (idx >= 0) {
                rqItems.splice(idx, 1);
              }
              events.push("removeTempItem");
            },
          };
          rqItems.push(tempItem);
          return tempItem;
        },
      },
      render: () => {
        existingRenderDuringRender = existingQueuedItem.render;
        events.push("render");
        if (opts?.throwOnRender) {
          throw new Error("RenderQueue internal error");
        }
      },
    };

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.6x101",
        beginSuppressDialogs: () => events.push("beginSuppressDialogs"),
        endSuppressDialogs: (alert: boolean) => events.push("endSuppressDialogs:" + String(alert)),
        beginUndoGroup: (label: string) => events.push("beginUndo:" + label),
        endUndoGroup: () => events.push("endUndo"),
        project: {
          file: null,
          dirty: true,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
          renderQueue: rq,
          save: saveSpy,
        },
      },
      File: function File(
        this: { fsName: string; name: string; parent: { exists: boolean; create: () => boolean } },
        p: string,
      ) {
        this.fsName = p;
        this.name = path.basename(p);
        this.parent = { exists: true, create: () => true };
      },
      CompItem,
      RQItemStatus,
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

    return {
      dispatch,
      events,
      saveSpy,
      existingQueuedItem,
      existingDoneItem,
      rqItems,
      getState: () => ({
        appliedTemplate,
        appliedFile,
        tempRemoved,
        capturedStart,
        capturedDur,
        existingRenderDuringRender,
      }),
    };
  }

  it("renders H.264 preview clip via Render Queue without calling project.save(), preferring Match Render Settings template, suppressing dialogs, and restoring pre-existing RQ items", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createPreviewRenderVm(bundle);

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 1.5,
            durationSec: 3.0,
            outputPath: "D:\\tmp\\preview.mp4",
          },
        }),
      ),
    ) as { ok: boolean; data?: Record<string, unknown> };

    expect(raw.ok).toBe(true);
    expect(raw.data).toMatchObject({
      compName: "Unsaved Preview Comp",
      outputPath: "D:\\tmp\\preview.mp4",
      outputModuleTemplate: "H.264 - Match Render Settings - 15 Mbps",
      rendered: true,
    });
    const state = env.getState();
    expect(state.appliedTemplate).toBe("H.264 - Match Render Settings - 15 Mbps");
    expect(state.appliedFile).toBe("D:\\tmp\\preview.mp4");
    expect(state.capturedStart).toBe(1.5);
    expect(state.capturedDur).toBe(3.0);
    expect(state.existingRenderDuringRender).toBe(false);
    expect(state.tempRemoved).toBe(true);
    expect(env.existingQueuedItem.render).toBe(true);
    expect(env.existingDoneItem.render).toBe(false);
    expect(env.rqItems).toHaveLength(2);
    expect(env.saveSpy).not.toHaveBeenCalled();
    expect(env.events).toContain("beginSuppressDialogs");
    expect(env.events).toContain("endSuppressDialogs:false");
    expect(env.events.some((e) => e.startsWith("beginUndo:"))).toBe(false);
  });

  it("restores pre-existing RQ flags, removes temp rqItem, and closes suppressDialogs even when renderQueue.render() throws", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createPreviewRenderVm(bundle, { throwOnRender: true });

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 0,
            durationSec: 2,
            outputPath: "D:\\tmp\\boom.mp4",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };

    expect(raw.ok).toBe(false);
    expect(raw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(env.getState().tempRemoved).toBe(true);
    expect(env.existingQueuedItem.render).toBe(true);
    expect(env.rqItems).toHaveLength(2);
    expect(env.events).toContain("endSuppressDialogs:false");
    expect(env.saveSpy).not.toHaveBeenCalled();
  });

  it("throws ERR_HOST_EXECUTION and cleans up temp rqItem when no H.264 template exists", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createPreviewRenderVm(bundle, {
      templates: ["Lossless", "High Quality", "High Quality with Alpha"],
    });

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 0,
            durationSec: 2,
            outputPath: "D:\\tmp\\no-h264.mp4",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };

    expect(raw.ok).toBe(false);
    expect(raw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(raw.error?.message).toContain("No H.264 output module template available");
    expect(env.getState().tempRemoved).toBe(true);
    expect(env.existingQueuedItem.render).toBe(true);
    expect(env.rqItems).toHaveLength(2);
    expect(env.saveSpy).not.toHaveBeenCalled();
  });

  it("clamps timeSpanStart and timeSpanDuration to comp.duration on fractional-duration comps (e.g. .toFixed(4) upward rounding)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const fractionalDur = 20 / 30; // 0.6666666666666666 -> rounded up to 0.6667 by .toFixed(4)
    const env = createPreviewRenderVm(bundle, {
      compDuration: fractionalDur,
      compFrameRate: 30,
      enforceDurationBounds: true,
    });

    // Case 1: full-comp rounded duration 0.6667 > 20/30
    const res1 = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 0,
            durationSec: 0.6667,
            outputPath: "D:\\tmp\\fractional.mp4",
          },
        }),
      ),
    ) as { ok: boolean; data?: { startSec: number; durationSec: number } };
    expect(res1.ok).toBe(true);
    expect(env.getState().capturedStart).toBe(0);
    expect(env.getState().capturedDur).toBeLessThanOrEqual(fractionalDur);
    expect(
      (env.getState().capturedStart ?? 0) + (env.getState().capturedDur ?? 0),
    ).toBeLessThanOrEqual(fractionalDur);
    expect(res1.data?.durationSec).toBeLessThanOrEqual(fractionalDur);

    // Case 2: non-zero startSec where startSec + durationSec > comp.duration
    const res2 = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 0.5,
            durationSec: 0.5,
            outputPath: "D:\\tmp\\tail.mp4",
          },
        }),
      ),
    ) as { ok: boolean; data?: { startSec: number; durationSec: number } };
    expect(res2.ok).toBe(true);
    expect(env.getState().capturedStart).toBe(0.5);
    expect(
      (env.getState().capturedStart ?? 0) + (env.getState().capturedDur ?? 0),
    ).toBeLessThanOrEqual(fractionalDur);

    // Case 3: startSec >= comp.duration clamped safely below comp.duration
    const res3 = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 2.0,
            durationSec: 1.0,
            outputPath: "D:\\tmp\\past-end.mp4",
          },
        }),
      ),
    ) as { ok: boolean; data?: { startSec: number; durationSec: number } };
    expect(res3.ok).toBe(true);
    expect(env.getState().capturedStart).toBeLessThan(fractionalDur);
    expect(env.getState().capturedDur).toBeGreaterThan(0);
    expect(
      (env.getState().capturedStart ?? 0) + (env.getState().capturedDur ?? 0),
    ).toBeLessThanOrEqual(fractionalDur);
  });

  it("restores pre-existing RQ item 1 render flag in finally if scanning item 2 throws", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createPreviewRenderVm(bundle, {
      throwOnItemIndex: 2,
    });

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "render_preview_clip",
            compId: 77,
            startSec: 0,
            durationSec: 2,
            outputPath: "D:\\tmp\\scan-boom.mp4",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };

    expect(raw.ok).toBe(false);
    expect(raw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(raw.error?.message).toContain("item(2)");
    // Item 1 was disabled before item 2 threw; finally MUST have restored it to true
    expect(env.existingQueuedItem.render).toBe(true);
    expect(env.rqItems).toHaveLength(2);
    expect(env.saveSpy).not.toHaveBeenCalled();
  });
});

describe("aerender-runner", () => {
  it("resolves default Windows and macOS aerender paths (2026 -> 2025 -> 2024) and discovers existing binary", async () => {
    const winPaths = resolveDefaultAerenderPath("win32", {});
    expect(winPaths).toEqual([
      "C:\\Program Files\\Adobe\\Adobe After Effects 2026\\Support Files\\aerender.exe",
      "C:\\Program Files\\Adobe\\Adobe After Effects 2025\\Support Files\\aerender.exe",
      "C:\\Program Files\\Adobe\\Adobe After Effects 2024\\Support Files\\aerender.exe",
    ]);

    const envPaths = resolveDefaultAerenderPath("win32", {
      PULSE_AERENDER_PATH: "D:\\Custom\\aerender.exe",
    });
    expect(envPaths[0]).toBe("D:\\Custom\\aerender.exe");

    const macPaths = resolveDefaultAerenderPath("darwin", {});
    expect(macPaths).toEqual([
      "/Applications/Adobe After Effects 2026/aerender",
      "/Applications/Adobe After Effects 2025/aerender",
      "/Applications/Adobe After Effects 2024/aerender",
    ]);

    const found2024 = await findAerenderBinary(undefined, {
      platform: "darwin",
      env: {},
      accessImpl: async (p) => {
        if (!p.includes("2024")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      },
    });
    expect(found2024).toBe("/Applications/Adobe After Effects 2024/aerender");

    const missing = await findAerenderBinary("/custom/missing/aerender", {
      accessImpl: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(missing).toBeNull();
  });

  it("spawns aerender with shell:false and exact flags, retries once with -mfr OFF on GPU OOM code 19969", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "preview.mp4");
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; options: SpawnOptions }> = [];

    const spawnImpl = vi.fn((cmd: string, args: readonly string[], options: SpawnOptions) => {
      spawnCalls.push({ cmd, args: [...args], options });
      if (spawnCalls.length === 1) {
        return createFakeChildProcess({
          exitCode: 1,
          stderr: "aerender ERROR: GPU render failure (code: 19969) out of VRAM",
          onSpawn: async () => {
            // Simulate partial corrupt file written before GPU crash
            await fs.writeFile(outFile, Buffer.from("partial"));
          },
        });
      }
      return createFakeChildProcess({
        exitCode: 0,
        stdout: "FINISHED rendering frame 0..59",
        onSpawn: async () => {
          // Verify partial file was cleaned up before retry
          await expect(fs.access(outFile)).rejects.toThrow();
          await fs.writeFile(outFile, Buffer.from("valid-mp4-bytes"));
        },
      });
    });

    const result = await runAerenderClip({
      aerenderPath:
        "C:\\Program Files\\Adobe\\Adobe After Effects 2025\\Support Files\\aerender.exe",
      projectPath: "D:\\Projects\\Demo.aep",
      compName: "Hero Comp",
      startFrame: 0,
      endFrame: 59,
      outputPath: outFile,
      preferSoftwareFallback: true,
      timeoutMs: 10_000,
      spawnImpl,
    });

    expect(result.usedSoftwareFallback).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.outputPath).toBe(outFile);
    expect(result.warnings.length).toBeGreaterThan(0);

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]?.options.shell).toBe(false);
    expect(spawnCalls[0]?.args).toEqual([
      "-project",
      "D:\\Projects\\Demo.aep",
      "-comp",
      "Hero Comp",
      "-s",
      "0",
      "-e",
      "59",
      "-output",
      outFile,
    ]);
    expect(spawnCalls[1]?.options.shell).toBe(false);
    expect(spawnCalls[1]?.args).toEqual([
      "-project",
      "D:\\Projects\\Demo.aep",
      "-comp",
      "Hero Comp",
      "-s",
      "0",
      "-e",
      "59",
      "-output",
      outFile,
      "-mfr",
      "OFF",
    ]);
  });

  it("awaits killTreeImpl completion before rejecting on timeout and unlinks partial output", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "timeout.mp4");
    let killCompleted = false;
    const killTreeImpl = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      killCompleted = true;
    });

    const spawnImpl = vi.fn(() =>
      createFakeChildProcess({
        neverClose: true,
        pid: 9988,
        delayMs: 2,
        onSpawn: async () => {
          await fs.writeFile(outFile, Buffer.from("partial-timed-out-mp4"));
        },
      }),
    );

    await expect(
      runAerenderClip({
        aerenderPath: "/usr/bin/aerender",
        projectPath: "/tmp/demo.aep",
        compName: "Main",
        startFrame: 0,
        endFrame: 10,
        outputPath: outFile,
        timeoutMs: 30,
        spawnImpl,
        killTreeImpl,
      }),
    ).rejects.toMatchObject({ code: "ERR_TIMEOUT" });

    expect(killTreeImpl).toHaveBeenCalledTimes(1);
    expect(killCompleted).toBe(true);
    await expect(fs.access(outFile)).rejects.toThrow();
  });

  it("throws ERR_TIMEOUT without spawning software fallback retry when timeout budget is exhausted after GPU OOM", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "budget-exhausted.mp4");
    const realNow = Date.now();
    let clockMs = realNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clockMs);
    const spawnImpl = vi.fn(() =>
      createFakeChildProcess({
        exitCode: 1,
        stderr: "aerender ERROR: GPU render failure (code: 19969)",
        delayMs: 5,
        onSpawn: () => {
          // Advance wall clock past the total budget before first attempt exits
          clockMs = realNow + 5000;
        },
      }),
    );

    try {
      await expect(
        runAerenderClip({
          aerenderPath: "/usr/bin/aerender",
          projectPath: "/tmp/demo.aep",
          compName: "Main",
          startFrame: 0,
          endFrame: 10,
          outputPath: outFile,
          preferSoftwareFallback: true,
          timeoutMs: 1000,
          spawnImpl,
        }),
      ).rejects.toMatchObject({
        code: "ERR_TIMEOUT",
        message: expect.stringContaining("before software fallback retry"),
      });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  it("caps captured stdout/stderr at maxOutputBytes and skips retry when preferSoftwareFallback is false", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "bounded.mp4");

    const verboseSpawn = vi.fn(() =>
      createFakeChildProcess({
        exitCode: 0,
        stdout: "A".repeat(4096),
        stderr: "B".repeat(4096),
      }),
    );

    const bounded = await runAerenderClip({
      aerenderPath: "/usr/bin/aerender",
      projectPath: "/tmp/demo.aep",
      compName: "Main",
      startFrame: 0,
      endFrame: 5,
      outputPath: outFile,
      maxOutputBytes: 256,
      spawnImpl: verboseSpawn,
    });

    expect(Buffer.byteLength(bounded.stdout, "utf8")).toBeLessThanOrEqual(256);
    expect(Buffer.byteLength(bounded.stderr, "utf8")).toBeLessThanOrEqual(256);

    const noRetrySpawn = vi.fn(() =>
      createFakeChildProcess({
        exitCode: 1,
        stderr: "OpenCL GPU memory error",
      }),
    );

    await expect(
      runAerenderClip({
        aerenderPath: "/usr/bin/aerender",
        projectPath: "/tmp/demo.aep",
        compName: "Main",
        startFrame: 0,
        endFrame: 5,
        outputPath: outFile,
        preferSoftwareFallback: false,
        spawnImpl: noRetrySpawn,
      }),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });

    expect(noRetrySpawn).toHaveBeenCalledTimes(1);
  });

  it("copies a real .aep file to a private OS temp dir, passes the temp path to -project, and deletes it on success and failure", async () => {
    const dir = await makeTempDir();
    const realProjectPath = path.join(dir, "LiveSession.aep");
    const realProjectBytes = Buffer.from("fake-aep-project-binary-contents");
    await fs.writeFile(realProjectPath, realProjectBytes);
    const outFile = path.join(dir, "temp-copy-out.mp4");

    // Success path
    let seenTempProjectPath = "";
    let seenBytesDuringSpawn: Buffer | null = null;
    const okSpawn = vi.fn((_cmd: string, args: readonly string[]) => {
      const idx = args.indexOf("-project");
      seenTempProjectPath = idx >= 0 ? (args[idx + 1] ?? "") : "";
      return createFakeChildProcess({
        exitCode: 0,
        onSpawn: async () => {
          seenBytesDuringSpawn = await fs.readFile(seenTempProjectPath);
        },
      });
    });

    const okResult = await runAerenderClip({
      aerenderPath: "/usr/bin/aerender",
      projectPath: realProjectPath,
      compName: "Main",
      startFrame: 0,
      endFrame: 5,
      outputPath: outFile,
      spawnImpl: okSpawn,
    });
    expect(okResult.exitCode).toBe(0);
    expect(seenTempProjectPath).not.toBe(realProjectPath);
    expect(path.extname(seenTempProjectPath)).toBe(".aep");
    expect(path.resolve(seenTempProjectPath).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    expect(seenBytesDuringSpawn).toEqual(realProjectBytes);
    await expect(fs.access(seenTempProjectPath)).rejects.toThrow();
    await expect(fs.access(path.dirname(seenTempProjectPath))).rejects.toThrow();
    expect(await fs.readFile(realProjectPath)).toEqual(realProjectBytes);

    // Failure path (preserves .aepx extension and still cleans up temp dir)
    const realAepxPath = path.join(dir, "LiveSession.aepx");
    await fs.writeFile(realAepxPath, realProjectBytes);
    let failedTempProjectPath = "";
    const failSpawn = vi.fn((_cmd: string, args: readonly string[]) => {
      const idx = args.indexOf("-project");
      failedTempProjectPath = idx >= 0 ? (args[idx + 1] ?? "") : "";
      return createFakeChildProcess({
        exitCode: 2,
        stderr: "render failed",
      });
    });

    await expect(
      runAerenderClip({
        aerenderPath: "/usr/bin/aerender",
        projectPath: realAepxPath,
        compName: "Main",
        startFrame: 0,
        endFrame: 5,
        outputPath: outFile,
        spawnImpl: failSpawn,
      }),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
    expect(path.extname(failedTempProjectPath)).toBe(".aepx");
    await expect(fs.access(failedTempProjectPath)).rejects.toThrow();
    await expect(fs.access(path.dirname(failedTempProjectPath))).rejects.toThrow();
    expect(await fs.readFile(realAepxPath)).toEqual(realProjectBytes);
  });

  it("supports copyProjectImpl injection and fails cleanly when useTempProjectCopy:true targets a missing file", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "injected.mp4");
    const copyProjectImpl = vi.fn(async (_src: string, dst: string) => {
      await fs.writeFile(dst, Buffer.from("copied"));
    });
    let capturedProjectArg = "";
    const spawnImpl = vi.fn((_cmd: string, args: readonly string[]) => {
      const idx = args.indexOf("-project");
      capturedProjectArg = idx >= 0 ? (args[idx + 1] ?? "") : "";
      return createFakeChildProcess({ exitCode: 0 });
    });

    await runAerenderClip({
      aerenderPath: "/usr/bin/aerender",
      projectPath: path.join(dir, "Virtual.aep"),
      compName: "Main",
      startFrame: 0,
      endFrame: 1,
      outputPath: outFile,
      copyProjectImpl,
      spawnImpl,
    });
    expect(copyProjectImpl).toHaveBeenCalledTimes(1);
    expect(capturedProjectArg).not.toBe(path.join(dir, "Virtual.aep"));
    await expect(fs.access(path.dirname(capturedProjectArg))).rejects.toThrow();

    await expect(
      runAerenderClip({
        aerenderPath: "/usr/bin/aerender",
        projectPath: path.join(dir, "DefinitelyMissing.aep"),
        compName: "Main",
        startFrame: 0,
        endFrame: 1,
        outputPath: outFile,
        useTempProjectCopy: true,
        spawnImpl: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
  });
});

describe("AeCepHostAdapter ae.get_live_context & ae.capture_clip", () => {
  it("executes happy-path mode:'mp4' with clipPath, byteLength, usedSoftwareFallback, filmstrip, and optional qa", async () => {
    const dir = await makeTempDir();
    const previewDir = path.join(dir, "previews");

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 7,
              name: "Hero Motion",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 4,
            },
            projectPath: "D:\\Projects\\Hero.aep",
            playheadSec: 1.0,
            timecode: "00:00:01:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: [{ index: 1, name: "Title", layerType: "text" }],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Hero Motion", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        const outPath = String(params.outputPath);
        await fs.writeFile(outPath, SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "Hero Motion",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const aerenderRunner = vi.fn(async (opts) => {
      await fs.writeFile(opts.outputPath, Buffer.from("fake-mp4-video-stream-payload"));
      return {
        outputPath: opts.outputPath,
        usedSoftwareFallback: true,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        durationMs: 120,
        warnings: ["Retried with software fallback (-mfr OFF)"],
      };
    });

    const qaAnalyzer = vi.fn(async () => ({
      hasBlackFrames: false,
      blackFrameCount: 0,
      isClipping: false,
      integratedLufs: -16.2,
      truePeakDbtp: -1.5,
    }));

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      previewDir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner,
      qaAnalyzer,
    });

    const result = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 1, endSec: 3, includeFilmstrip: true, filmstripCount: 4 },
      readCtx,
    );

    expect(aerenderRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        aerenderPath: "C:\\Program Files\\Adobe\\AE\\aerender.exe",
        projectPath: "D:\\Projects\\Hero.aep",
        compName: "Hero Motion",
        startFrame: 30,
        endFrame: 89,
      }),
    );

    expect(result).toMatchObject({
      compName: "Hero Motion",
      mode: "mp4",
      startSec: 1,
      endSec: 3,
      durationSec: 2,
      width: 1920,
      height: 1080,
      mimeType: "video/mp4",
      byteLength: Buffer.byteLength("fake-mp4-video-stream-payload"),
      usedSoftwareFallback: true,
      qa: {
        hasBlackFrames: false,
        blackFrameCount: 0,
        isClipping: false,
        integratedLufs: -16.2,
        truePeakDbtp: -1.5,
      },
    });
    expect(typeof result.clipPath).toBe("string");
    expect(result.filmstrip).toBeDefined();
    const filmstrip = result.filmstrip as {
      mimeType: string;
      base64: string;
      times: number[];
      byteLength: number;
    };
    expect(filmstrip.mimeType).toBe("image/png");
    expect(filmstrip.times).toHaveLength(4);
    const pngBytes = Buffer.from(filmstrip.base64, "base64");
    expect(pngBytes.subarray(0, 8).equals(PNG_SIG)).toBe(true);
    expect(pngBytes.subarray(pngBytes.length - PNG_IEND.length).equals(PNG_IEND)).toBe(true);
  });

  it("[Review Focus #2] degrades unsaved project (projectPath:null) cleanly to filmstrip_fallback, or throws ERR_HOST_EXECUTION when allowFilmstripFallback:false", async () => {
    const dir = await makeTempDir();
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 2,
              name: "Unsaved Comp",
              width: 1280,
              height: 720,
              frameRate: 24,
              duration: 8,
              numLayers: 2,
            },
            projectPath: null,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 8,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "Unsaved Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const aerenderRunner = vi.fn();
    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner,
    });

    const fallbackResult = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, filmstripCount: 3, allowFilmstripFallback: true },
      readCtx,
    );

    expect(aerenderRunner).not.toHaveBeenCalled();
    expect(fallbackResult).toMatchObject({
      compName: "Unsaved Comp",
      mode: "filmstrip_fallback",
      clipPath: null,
      mimeType: "image/png",
      usedSoftwareFallback: false,
    });
    expect(
      (fallbackResult.warnings as string[]).some((w) => /unsaved|saved|projectPath/i.test(w)),
    ).toBe(true);
    const fsData = fallbackResult.filmstrip as { base64: string; times: number[] };
    expect(fsData.times).toHaveLength(3);
    expect(Buffer.from(fsData.base64, "base64").subarray(0, 8).equals(PNG_SIG)).toBe(true);

    await expect(
      adapter.execute(
        AE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 2, allowFilmstripFallback: false },
        readCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
  });

  it("[Review Focus #2] cleans up partial MP4 and falls back to filmstrip when aerender is missing or fails", async () => {
    const dir = await makeTempDir();
    const partialOut = path.join(dir, "partial-clip.mp4");

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 3,
              name: "Crash Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: "D:\\Projects\\Crash.aep",
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Crash Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "Crash Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    // Case A: missing aerender binary
    const missingAdapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => null,
    });
    const missingRes = await missingAdapter.execute<
      Record<string, unknown>,
      Record<string, unknown>
    >(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, filmstripCount: 2, allowFilmstripFallback: true },
      readCtx,
    );
    expect(missingRes.mode).toBe("filmstrip_fallback");
    expect(missingRes.clipPath).toBeNull();
    expect((missingRes.warnings as string[]).some((w) => /aerender/i.test(w))).toBe(true);

    // Case B: aerender writes partial output then fails
    const failingAdapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner: async (opts) => {
        await fs.writeFile(opts.outputPath, Buffer.from("partial-corrupt-mp4"));
        throw new PulseError("ERR_HOST_EXECUTION", "aerender exited with code 9");
      },
    });
    const failRes = await failingAdapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      {
        startSec: 0,
        endSec: 2,
        outputPath: partialOut,
        filmstripCount: 2,
        allowFilmstripFallback: true,
      },
      readCtx,
    );
    expect(failRes.mode).toBe("filmstrip_fallback");
    expect(failRes.clipPath).toBeNull();
    // Partial file MUST have been deleted
    await expect(fs.access(partialOut)).rejects.toThrow();

    // Case C: allowFilmstripFallback: false throws ERR_HOST_EXECUTION and deletes partial file
    await expect(
      failingAdapter.execute(
        AE_METHODS.CAPTURE_CLIP,
        {
          startSec: 0,
          endSec: 2,
          outputPath: partialOut,
          allowFilmstripFallback: false,
        },
        readCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
    await expect(fs.access(partialOut)).rejects.toThrow();
  });

  it("auto-prunes previewDir to 20 files and tolerates non-fatal ERR_DEPENDENCY_MISSING during clip QA", async () => {
    const dir = await makeTempDir();
    const previewDir = path.join(dir, "previews");
    await fs.mkdir(previewDir, { recursive: true });

    // Pre-populate 22 older preview clips so pruning keeps newest 20 (including new clip)
    const now = Date.now();
    for (let i = 0; i < 22; i += 1) {
      const f = path.join(previewDir, `pulse_ae_clip_${1000 + i}.mp4`);
      await fs.writeFile(f, Buffer.from(`old-${i}`));
      const mtime = new Date(now - (30 - i) * 1000);
      await fs.utimes(f, mtime, mtime);
    }

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Prune Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 9,
              name: "Prune Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: "D:\\Projects\\Prune.aep",
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      previewDir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner: async (opts) => {
        await fs.writeFile(opts.outputPath, Buffer.from("new-mp4-bytes"));
        return {
          outputPath: opts.outputPath,
          usedSoftwareFallback: false,
          exitCode: 0,
          stdout: "",
          stderr: "",
          durationMs: 50,
          warnings: [],
        };
      },
      qaAnalyzer: async () => {
        throw new PulseError("ERR_DEPENDENCY_MISSING", "ffmpeg not found");
      },
    });

    const res = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, includeFilmstrip: false },
      readCtx,
    );

    expect(res.mode).toBe("mp4");
    expect(res.qa).toBeUndefined();
    expect(res.filmstrip).toBeUndefined();
    expect((res.warnings as string[]).some((w) => /FFmpeg\/FFprobe unavailable/i.test(w))).toBe(
      true,
    );

    const remaining = (await fs.readdir(previewDir)).filter((n) => n.endsWith(".mp4"));
    expect(remaining).toHaveLength(20);
    expect(remaining).toContain(path.basename(String(res.clipPath)));
  }, 15_000);

  it("preserves a pre-existing file at custom outputPath when projectPath is null or aerender is missing", async () => {
    const dir = await makeTempDir();
    const existingPath = path.join(dir, "existing-user-video.mp4");
    const originalBytes = Buffer.from("important-existing-user-video-bytes");
    await fs.writeFile(existingPath, originalBytes);

    let currentProjectPath: string | null = null;
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 11,
              name: "Safe Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: currentProjectPath,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "Safe Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => null,
    });

    // Case 1: unsaved project (projectPath === null)
    const unsavedRes = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      {
        startSec: 0,
        endSec: 2,
        outputPath: existingPath,
        filmstripCount: 2,
        allowFilmstripFallback: true,
      },
      readCtx,
    );
    expect(unsavedRes.mode).toBe("filmstrip_fallback");
    expect(unsavedRes.clipPath).toBeNull();
    expect(await fs.readFile(existingPath)).toEqual(originalBytes);

    // Case 2: saved project but aerender binary missing
    currentProjectPath = "D:\\Projects\\Safe.aep";
    const missingBinRes = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      {
        startSec: 0,
        endSec: 2,
        outputPath: existingPath,
        filmstripCount: 2,
        allowFilmstripFallback: true,
      },
      readCtx,
    );
    expect(missingBinRes.mode).toBe("filmstrip_fallback");
    expect(missingBinRes.clipPath).toBeNull();
    expect(await fs.readFile(existingPath)).toEqual(originalBytes);
  });

  it("preserves a pre-existing file at custom outputPath when aerenderRunner rejects pre-invocation with ERR_DEPENDENCY_MISSING", async () => {
    const dir = await makeTempDir();
    const existingPath = path.join(dir, "existing-custom-output.mp4");
    const originalBytes = Buffer.from("do-not-delete-this-preexisting-mp4-payload");
    await fs.writeFile(existingPath, originalBytes);

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 12,
              name: "PreInvoke Guard Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: "D:\\Projects\\Guard.aep",
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "PreInvoke Guard Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "PreInvoke Guard Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner: async () => {
        throw new PulseError("ERR_DEPENDENCY_MISSING", "spawn aerender ENOENT");
      },
    });

    const fallbackRes = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      {
        startSec: 0,
        endSec: 2,
        outputPath: existingPath,
        filmstripCount: 2,
        allowFilmstripFallback: true,
      },
      readCtx,
    );

    expect(fallbackRes.mode).toBe("filmstrip_fallback");
    expect(fallbackRes.clipPath).toBeNull();
    expect((fallbackRes.warnings as string[]).some((w) => /ENOENT/i.test(w))).toBe(true);
    expect(await fs.readFile(existingPath)).toEqual(originalBytes);
  });

  it("downsamples an 8x4 PNG to 4x2 purely in Node on ae.capture_frame({ scale: 0.5 }) without mutating comp.resolutionFactor", async () => {
    const png8x4 = createSolidPng(8, 4, [20, 140, 220, 255]);
    const sameRes = downsamplePngBuffer(png8x4, 1);
    expect(sameRes.png).toBe(png8x4);
    expect(sameRes.width).toBe(8);
    expect(sameRes.height).toBe(4);
    expect(downsamplePngBuffer(png8x4, 0).png).toBe(png8x4);
    expect(downsamplePngBuffer(png8x4, Number.NaN).png).toBe(png8x4);
    const png1x1 = createSolidPng(1, 1, [20, 140, 220, 255]);
    const clamped1x1 = downsamplePngBuffer(png1x1, 0.5);
    expect(clamped1x1.png).toBe(png1x1);
    expect(clamped1x1.width).toBe(1);
    expect(clamped1x1.height).toBe(1);

    const dir = await makeTempDir();
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), png8x4);
        return JSON.stringify({
          ok: true,
          data: { width: 8, height: 4, time: 0.5, compName: "Downsample Comp" },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({ evalScript, tempDir: dir });
    const result = await adapter.execute<
      Record<string, unknown>,
      { base64: string; width: number; height: number; byteLength: number }
    >(AE_METHODS.CAPTURE_FRAME, { scale: 0.5 }, readCtx);

    const outBuf = Buffer.from(result.base64, "base64");
    expect(result.width).toBe(4);
    expect(result.height).toBe(2);
    expect(outBuf.readUInt32BE(16)).toBe(4);
    expect(outBuf.readUInt32BE(20)).toBe(2);
    expect(result.byteLength).toBe(outBuf.byteLength);
  });

  it("flags duplicate PNG hashes across distinct timestamps via detectDuplicateFrameHashes, onWarning, and filmstrip_fallback warnings", async () => {
    const pngA = createSolidPng(4, 4, [10, 20, 30, 255]);
    const pngB = createSolidPng(4, 4, [200, 100, 50, 255]);

    expect(
      detectDuplicateFrameHashes([
        { timeSec: 0, png: pngA },
        { timeSec: 1, png: pngA },
        { timeSec: 2, png: pngA },
      ]),
    ).toEqual({
      duplicateCount: 2,
      distinctTimestamps: 3,
      allIdentical: true,
    });

    expect(
      detectDuplicateFrameHashes([
        { timeSec: 0, png: pngA },
        { timeSec: 1, png: pngB },
        { timeSec: 2, png: pngA },
      ]),
    ).toEqual({
      duplicateCount: 1,
      distinctTimestamps: 3,
      allIdentical: false,
    });

    expect(
      detectDuplicateFrameHashes([
        { timeSec: 0, png: pngA },
        { timeSec: 0, png: pngA },
        { timeSec: 1, png: pngB },
      ]),
    ).toEqual({
      duplicateCount: 0,
      distinctTimestamps: 2,
      allIdentical: false,
    });

    const dir = await makeTempDir();
    const warningsSeen: string[] = [];
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 21,
              name: "Static Or Stale Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: null,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), pngA);
        return JSON.stringify({
          ok: true,
          data: {
            width: 4,
            height: 4,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "Static Or Stale Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      onWarning: (msg) => warningsSeen.push(msg),
    });

    const sheetRes = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_FRAME,
      { times: [0, 1, 2], scale: 1 },
      readCtx,
    );
    expect("warnings" in sheetRes).toBe(false);
    expect(warningsSeen.some((w) => /identical frame bytes/i.test(w))).toBe(true);

    const clipRes = await adapter.execute<Record<string, unknown>, { warnings: string[] }>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, filmstripCount: 3, allowFilmstripFallback: true },
      readCtx,
    );
    expect(
      clipRes.warnings.some((w) => /identical frame bytes across distinct timestamps/i.test(w)),
    ).toBe(true);
  });

  it("aborts executeCaptureClip before spawning aerender on preflight missing footage or RQ collision", async () => {
    const dir = await makeTempDir();
    let preflightData: Record<string, unknown> = {
      compName: "Preflight Comp",
      missingFootage: [
        { layerName: "Broken B-Roll", itemName: "missing.mov", path: "D:\\missing.mov" },
      ],
      rqCollisions: [],
    };
    const aerenderRunner = vi.fn();
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 30,
              name: "Preflight Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: "D:\\Projects\\Preflight.aep",
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({ ok: true, data: preflightData });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner,
    });

    await expect(
      adapter.execute(
        AE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 2, allowFilmstripFallback: false },
        readCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/missing footage/i),
    });
    expect(aerenderRunner).not.toHaveBeenCalled();

    preflightData = {
      compName: "Preflight Comp",
      missingFootage: [],
      rqCollisions: [{ rqIndex: 1, status: 3015, outputModuleIndex: 1, outputPath: "D:\\out.mp4" }],
    };
    await expect(
      adapter.execute(
        AE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 2, allowFilmstripFallback: false },
        readCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/Render Queue/i),
    });
    expect(aerenderRunner).not.toHaveBeenCalled();
  });

  it("preserves a pre-existing caller-supplied outputPath when temp .aep copy fails before aerender spawns", async () => {
    const dir = await makeTempDir();
    const existingOutput = path.join(dir, "keep-existing-clip.mp4");
    const originalBytes = Buffer.from("existing-user-clip-must-survive");
    await fs.writeFile(existingOutput, originalBytes);

    const missingProjectPath = path.join(dir, "MissingLiveProject.aep");
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 31,
              name: "Copy Fail Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: missingProjectPath,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Copy Fail Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const spawnImpl = vi.fn();
    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner: (opts) =>
        runAerenderClip({
          ...opts,
          useTempProjectCopy: true,
          copyProjectImpl: async () => {
            throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          },
          spawnImpl,
        }),
    });

    await expect(
      adapter.execute(
        AE_METHODS.CAPTURE_CLIP,
        {
          startSec: 0,
          endSec: 2,
          outputPath: existingOutput,
          allowFilmstripFallback: false,
        },
        readCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/copy After Effects project to private temp path/i),
    });

    expect(spawnImpl).not.toHaveBeenCalled();
    expect(await fs.readFile(existingOutput)).toEqual(originalBytes);
  });

  it("Task 3.0: uses host render_preview_clip (without aerender) when projectPath is null or projectDirty is true, runs qaAnalyzer, and preserves aerender path for clean saved projects", async () => {
    const dir = await makeTempDir();
    const previewDir = path.join(dir, "previews");

    let liveProjectPath: string | null = null;
    let liveProjectDirty: boolean | undefined = true;
    const previewRenderCalls: Array<Record<string, unknown>> = [];

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 55,
              name: "Live Dirty Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 6,
              numLayers: 3,
            },
            projectPath: liveProjectPath,
            projectDirty: liveProjectDirty,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 6,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "render_preview_clip") {
        previewRenderCalls.push(params);
        const outPath = String(params.outputPath);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, Buffer.from("in-host-h264-mp4-payload"));
        return JSON.stringify({
          ok: true,
          data: {
            compName: "Live Dirty Comp",
            outputPath: outPath,
            outputModuleTemplate: "H.264 - Match Render Settings - 15 Mbps",
            width: 1920,
            height: 1080,
            startSec: params.startSec,
            durationSec: params.durationSec,
            rendered: true,
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Live Dirty Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "Live Dirty Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const aerenderRunner = vi.fn(async (opts) => {
      await fs.writeFile(opts.outputPath, Buffer.from("aerender-clean-mp4"));
      return {
        outputPath: opts.outputPath,
        usedSoftwareFallback: false,
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 40,
        warnings: [],
      };
    });

    const qaAnalyzer = vi.fn(async () => ({
      hasBlackFrames: false,
      blackFrameCount: 0,
      isClipping: false,
      integratedLufs: -15.5,
      truePeakDbtp: -1.2,
    }));

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      previewDir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner,
      qaAnalyzer,
    });

    // Case 1: unsaved project (projectPath: null) -> uses render_preview_clip, NOT aerender
    const unsavedMp4 = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, includeFilmstrip: true, filmstripCount: 3 },
      readCtx,
    );
    expect(unsavedMp4.mode).toBe("mp4");
    expect(unsavedMp4.mimeType).toBe("video/mp4");
    expect(unsavedMp4.qa).toMatchObject({ integratedLufs: -15.5, hasBlackFrames: false });
    expect(unsavedMp4.filmstrip).toBeDefined();
    expect((unsavedMp4.warnings as string[]).some((w) => /in-host|Render Queue/i.test(w))).toBe(
      true,
    );
    expect(aerenderRunner).not.toHaveBeenCalled();
    expect(previewRenderCalls).toHaveLength(1);
    expect(qaAnalyzer).toHaveBeenCalledTimes(1);

    // Case 2: saved but dirty project (projectPath !== null, projectDirty: true) -> uses render_preview_clip, NOT aerender
    liveProjectPath = "D:\\Projects\\Dirty.aep";
    liveProjectDirty = true;
    const dirtyMp4 = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 1, endSec: 3, includeFilmstrip: false },
      readCtx,
    );
    expect(dirtyMp4.mode).toBe("mp4");
    expect(dirtyMp4.qa).toMatchObject({ integratedLufs: -15.5 });
    expect((dirtyMp4.warnings as string[]).some((w) => /dirty|unsaved/i.test(w))).toBe(true);
    expect(aerenderRunner).not.toHaveBeenCalled();
    expect(previewRenderCalls).toHaveLength(2);
    expect(qaAnalyzer).toHaveBeenCalledTimes(2);

    // Case 3: saved and clean project (projectPath !== null, projectDirty: false) -> uses aerender, NOT render_preview_clip
    liveProjectDirty = false;
    const cleanMp4 = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, includeFilmstrip: false },
      readCtx,
    );
    expect(cleanMp4.mode).toBe("mp4");
    expect(aerenderRunner).toHaveBeenCalledTimes(1);
    expect(previewRenderCalls).toHaveLength(2);
    expect(qaAnalyzer).toHaveBeenCalledTimes(3);
  });

  it("Task 3.0: degrades cleanly to filmstrip_fallback when render_preview_clip fails (e.g. missing H.264 template)", async () => {
    const dir = await makeTempDir();
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 56,
              name: "No H264 Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: null,
            projectDirty: true,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "render_preview_clip") {
        return JSON.stringify({
          ok: false,
          error: {
            code: "ERR_HOST_EXECUTION",
            message:
              "No H.264 output module template available in After Effects Render Queue for unsaved/dirty preview capture",
          },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), SAMPLE_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 8,
            height: 6,
            time: typeof params.time === "number" ? params.time : 0,
            compName: "No H264 Comp",
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({ evalScript, tempDir: dir });
    const res = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, filmstripCount: 2, allowFilmstripFallback: true },
      readCtx,
    );
    expect(res.mode).toBe("filmstrip_fallback");
    expect(res.clipPath).toBeNull();
    expect(
      (res.warnings as string[]).some((w) => /No H\.264 output module template/i.test(w)),
    ).toBe(true);
  });

  it("Task 3.1: propagates extended visual QA fields and deduplicated qaWarnings into warnings[]", async () => {
    const dir = await makeTempDir();
    const previewDir = path.join(dir, "previews");
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 58,
              name: "Frozen Warning Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 2,
            },
            projectPath: "D:\\Projects\\Clean.aep",
            projectDirty: false,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Frozen Warning Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const aerenderRunner = vi.fn(async (opts) => {
      await fs.writeFile(opts.outputPath, Buffer.from("frozen-mp4-bytes"));
      return {
        outputPath: opts.outputPath,
        usedSoftwareFallback: false,
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 25,
        warnings: [
          "Clip appears frozen or slideshow-like (100% of frame diffs < 0.35, mean diff 0.00)",
        ],
      };
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      previewDir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner,
      qaAnalyzer: async () => ({
        hasBlackFrames: false,
        blackFrameCount: 0,
        isClipping: false,
        integratedLufs: -16.0,
        truePeakDbtp: -2.0,
        isFrozen: true,
        frozenFrameRatio: 1,
        meanFrameDiff: 0,
        meanLuma: 48.5,
        maxSaturation: 65,
        isDarkCompWithChroma: true,
        hasColorCast: false,
        qaWarnings: [
          "Clip appears frozen or slideshow-like (100% of frame diffs < 0.35, mean diff 0.00)",
          "Secondary QA advisory",
        ],
      }),
    });

    const res = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.CAPTURE_CLIP,
      { startSec: 0, endSec: 2, includeFilmstrip: false },
      readCtx,
    );

    expect(res.mode).toBe("mp4");
    expect(res.qa).toMatchObject({
      isFrozen: true,
      frozenFrameRatio: 1,
      meanFrameDiff: 0,
      meanLuma: 48.5,
      maxSaturation: 65,
      isDarkCompWithChroma: true,
      hasColorCast: false,
    });
    const warnings = res.warnings as string[];
    expect(
      warnings.filter((w) => w.includes("Clip appears frozen or slideshow-like")),
    ).toHaveLength(1);
    expect(warnings).toContain("Secondary QA advisory");
  });
});
