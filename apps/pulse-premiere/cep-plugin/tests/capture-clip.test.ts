import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import {
  PREMIERE_METHODS,
  PremiereCaptureClipResultSchema,
  PremiereCheckpointSequenceResultSchema,
  PulseError,
  type CaptureClipQaSummary,
  type ExecutionContext,
} from "@pulse/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { stitchPngFilmstrip } from "../src/png-filmstrip.js";
import {
  PremiereCepHostAdapter,
  discoverDefaultH264PresetPath,
  resolvePremiereMethodTier,
} from "../src/premiere-host-adapter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const buildHostScript = path.join(pluginRoot, "host", "build-host.mjs");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-premiere-host.jsx");

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TICKS_PER_SECOND = 254016000000;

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

function createSolidRgbaPng(
  width: number,
  height: number,
  rgba: [number, number, number, number],
  filterMode: 0 | 1 | 2 | 3 | 4 = 0,
): Buffer {
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = rgba[0];
    pixels[i + 1] = rgba[1];
    pixels[i + 2] = rgba[2];
    pixels[i + 3] = rgba[3];
  }

  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + stride);
    raw[rowOff] = filterMode;
    for (let x = 0; x < stride; x += 1) {
      const cur = pixels[y * stride + x]!;
      const a = x >= 4 ? pixels[y * stride + x - 4]! : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const c = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4]! : 0;
      let encoded = cur;
      if (filterMode === 1) {
        encoded = (cur - a) & 0xff;
      } else if (filterMode === 2) {
        encoded = (cur - b) & 0xff;
      } else if (filterMode === 3) {
        encoded = (cur - ((a + b) >>> 1)) & 0xff;
      } else if (filterMode === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        encoded = (cur - pr) & 0xff;
      }
      raw[rowOff + 1 + x] = encoded;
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

function decodePngStrict(buf: Buffer): { width: number; height: number; pixels: Buffer } {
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

function makeTime(seconds: number) {
  let _ticks = String(Math.round(seconds * TICKS_PER_SECOND));
  return {
    get seconds(): number {
      return Number(_ticks) / TICKS_PER_SECOND;
    },
    set seconds(val: number) {
      _ticks = String(Math.round(val * TICKS_PER_SECOND));
    },
    get ticks(): string {
      return _ticks;
    },
    set ticks(val: string) {
      _ticks = String(val);
    },
  };
}

interface MockProjectItem {
  nodeId: string;
  name: string;
  type: number;
  parent?: MockProjectItem | null;
  childrenArr: MockProjectItem[];
  children: unknown;
  createBin: (name: string) => MockProjectItem;
  moveBin: (dest: MockProjectItem) => boolean;
  deleteBin: () => boolean;
}

function wrapCollection<T>(arr: T[]) {
  return new Proxy(arr, {
    get(target, prop) {
      if (prop === "numItems") return target.length;
      if (prop === "numTracks") return target.length;
      if (prop === "numSequences") return target.length;
      return Reflect.get(target, prop);
    },
  });
}

function createMockHostVm(
  bundle: string,
  opts?: {
    durationSec?: number;
    playheadSec?: number;
    initialInSec?: number | string;
    initialOutSec?: number | string;
    existingFiles?: string[];
    onExportAsMediaDirect?: (
      outputPath: string,
      presetPath: string,
      workAreaType: number,
    ) => boolean | number | string;
    onExportFramePng?: (timecode: string, outputStem: string) => void;
    preExistingBackupItems?: Array<{ name: string }>;
  },
) {
  let nodeSeq = 100;
  const moveBinCalls: Array<{ itemName: string; destBinName: string }> = [];
  const deletedItemNames: string[] = [];
  const openSequenceCalls: string[] = [];
  const exportCalls: Array<{ outputPath: string; presetPath: string; workAreaType: number }> = [];
  const inOutHistory: Array<{ op: "setIn" | "setOut"; value: number | string }> = [];

  let currentIn: number | string = opts?.initialInSec ?? 1.25;
  let currentOut: number | string = opts?.initialOutSec ?? 8.75;
  const durationSec = opts?.durationSec ?? 20;
  const playheadSec = opts?.playheadSec ?? 3.0;
  const existingFiles = new Set(opts?.existingFiles ?? []);

  function makeProjectItem(
    name: string,
    type: number,
    parent: MockProjectItem | null,
  ): MockProjectItem {
    const childrenArr: MockProjectItem[] = [];
    const item: MockProjectItem = {
      nodeId: `node-${++nodeSeq}`,
      name,
      type,
      parent,
      childrenArr,
      children: wrapCollection(childrenArr),
      createBin: (binName: string) => {
        const bin = makeProjectItem(binName, 2, item);
        childrenArr.push(bin);
        return bin;
      },
      moveBin: (dest: MockProjectItem) => {
        moveBinCalls.push({ itemName: item.name, destBinName: dest.name });
        if (item.parent) {
          const idx = item.parent.childrenArr.indexOf(item);
          if (idx >= 0) {
            item.parent.childrenArr.splice(idx, 1);
          }
        }
        item.parent = dest;
        dest.childrenArr.push(item);
        return true;
      },
      deleteBin: () => {
        deletedItemNames.push(item.name);
        if (item.parent) {
          const idx = item.parent.childrenArr.indexOf(item);
          if (idx >= 0) {
            item.parent.childrenArr.splice(idx, 1);
          }
        }
        return true;
      },
    };
    return item;
  }

  const rootItem = makeProjectItem("Root", 3, null);

  if (opts?.preExistingBackupItems && opts.preExistingBackupItems.length > 0) {
    const preBin = rootItem.createBin("_Pulse_Backups");
    for (const pre of opts.preExistingBackupItems) {
      const preItem = makeProjectItem(pre.name, 1, preBin);
      preBin.childrenArr.push(preItem);
    }
  }

  const sequencesArr: Array<Record<string, unknown>> = [];
  let seqCounter = 1;

  function makeSequence(id: string, name: string, projItem: MockProjectItem) {
    const vTracks = [
      {
        name: "V1",
        clips: wrapCollection([{ name: "MainClip.mp4" }]),
        isMuted: () => false,
        isLocked: () => false,
      },
    ];
    const aTracks = [
      {
        name: "A1",
        clips: wrapCollection([]),
        isMuted: () => false,
        isLocked: () => false,
      },
    ];

    const seq: Record<string, unknown> = {
      sequenceID: id,
      get name() {
        return projItem.name;
      },
      set name(next: string) {
        projItem.name = next;
      },
      projectItem: projItem,
      timebase: "8467200000",
      frameSizeHorizontal: 1920,
      frameSizeVertical: 1080,
      end: String(Math.round(durationSec * TICKS_PER_SECOND)),
      videoTracks: wrapCollection(vTracks),
      audioTracks: wrapCollection(aTracks),
      getPlayerPosition: () => makeTime(playheadSec),
      getInPoint: () => currentIn,
      getOutPoint: () => currentOut,
      setInPoint: (val: number | string) => {
        inOutHistory.push({ op: "setIn", value: val });
        currentIn = val;
        return true;
      },
      setOutPoint: (val: number | string) => {
        inOutHistory.push({ op: "setOut", value: val });
        currentOut = val;
        return true;
      },
      exportAsMediaDirect: (outputPath: string, presetPath: string, workAreaType: number) => {
        exportCalls.push({ outputPath, presetPath, workAreaType });
        if (opts?.onExportAsMediaDirect) {
          return opts.onExportAsMediaDirect(outputPath, presetPath, workAreaType);
        }
        return true;
      },
      clone: () => {
        seqCounter += 1;
        const clonedProjItem = makeProjectItem(`${projItem.name} Copy`, 1, rootItem);
        rootItem.childrenArr.push(clonedProjItem);
        const cloned = makeSequence(`seq-${seqCounter}`, clonedProjItem.name, clonedProjItem);
        sequencesArr.push(cloned);
        // Simulate Premiere switching activeSequence to the clone so we verify openSequence(origId) restores focus!
        project.activeSequence = cloned;
        return true;
      },
    };
    return seq;
  }

  const mainSeqItem = makeProjectItem("Main Edit", 1, rootItem);
  rootItem.childrenArr.push(mainSeqItem);
  const mainSeq = makeSequence("seq-1", "Main Edit", mainSeqItem);
  sequencesArr.push(mainSeq);

  const project: Record<string, unknown> = {
    name: "TestProject.prproj",
    path: "C:\\Projects\\TestProject.prproj",
    rootItem,
    sequences: wrapCollection(sequencesArr),
    activeSequence: mainSeq,
    openSequence: (seqId: string) => {
      openSequenceCalls.push(seqId);
      const found = sequencesArr.find((s) => s.sequenceID === seqId);
      if (found) {
        project.activeSequence = found;
        return true;
      }
      return false;
    },
    deleteItem: (item: MockProjectItem) => item.deleteBin(),
  };

  const qeSeq = {
    guid: "seq-1",
    name: "Main Edit",
    numVideoTracks: 1,
    numAudioTracks: 1,
    exportFramePNG: (timecode: string, outputStem: string) => {
      opts?.onExportFramePng?.(timecode, outputStem);
      return true;
    },
  };

  const vmCtx = vm.createContext({
    $: { global: {} },
    app: {
      version: "25.1.0",
      project,
      encoder: {
        ENCODE_ENTIRE: 0,
        ENCODE_IN_TO_OUT: 1,
        ENCODE_WORKAREA: 2,
      },
      enableQE: () => true,
    },
    qe: {
      project: {
        undoStackIndex: () => 4,
        numSequences: () => 1,
        getSequenceAt: () => qeSeq,
        getActiveSequence: () => qeSeq,
      },
    },
    File: function MockFile(this: { fsName: string; exists: boolean }, filePath: string) {
      this.fsName = filePath;
      this.exists = existingFiles.has(filePath);
    },
  });

  vm.runInContext(bundle, vmCtx);
  const dispatch = vm.runInContext("__pulsePremiereDispatch", vmCtx) as (payload: string) => string;

  return {
    dispatch,
    rootItem,
    project,
    moveBinCalls,
    deletedItemNames,
    openSequenceCalls,
    exportCalls,
    inOutHistory,
    getInPoint: () => currentIn,
    getOutPoint: () => currentOut,
  };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("stitchPngFilmstrip (pure Node zlib)", () => {
  it("decodes filtered PNGs, downsamples, tiles into a dark-bordered opaque PNG grid", () => {
    const frames = [
      { png: createSolidRgbaPng(16, 8, [255, 0, 0, 255], 0), timeSec: 0 },
      { png: createSolidRgbaPng(16, 8, [0, 255, 0, 128], 1), timeSec: 1 },
      { png: createSolidRgbaPng(16, 8, [0, 0, 255, 255], 2), timeSec: 2 },
      { png: createSolidRgbaPng(16, 8, [255, 255, 0, 255], 4), timeSec: 3 },
    ];

    const stitched = stitchPngFilmstrip(frames, { columns: 2, maxTileWidth: 8 });
    expect(stitched.width).toBeGreaterThan(16);
    expect(stitched.height).toBeGreaterThan(8);

    const decoded = decodePngStrict(stitched.png);
    expect(decoded.width).toBe(stitched.width);
    expect(decoded.height).toBe(stitched.height);

    // Every output pixel must be fully opaque (alpha = 255)
    for (let i = 3; i < decoded.pixels.length; i += 4) {
      expect(decoded.pixels[i]).toBe(255);
    }

    // Top-left border pixel (0, 0) should be dark separator
    expect(decoded.pixels[0]).toBeLessThan(40);
    expect(decoded.pixels[1]).toBeLessThan(40);
    expect(decoded.pixels[2]).toBeLessThan(40);

    // Center of first tile should be red
    const firstTileX = 4 + 4;
    const firstTileY = 4 + 2;
    const redOff = (firstTileY * decoded.width + firstTileX) * 4;
    expect(decoded.pixels[redOff]).toBe(255);
    expect(decoded.pixels[redOff + 1]).toBe(0);
    expect(decoded.pixels[redOff + 2]).toBe(0);

    // Center of second tile (green at 128/255 over black) should be ~128 green
    const secondTileX = 4 + 8 + 4 + 4;
    const greenOff = (firstTileY * decoded.width + secondTileX) * 4;
    expect(decoded.pixels[greenOff]).toBe(0);
    expect(decoded.pixels[greenOff + 1]).toBeGreaterThanOrEqual(126);
    expect(decoded.pixels[greenOff + 1]).toBeLessThanOrEqual(130);
    expect(decoded.pixels[greenOff + 2]).toBe(0);
  });

  it("rejects empty frame arrays and corrupt PNG inputs", () => {
    expect(() => stitchPngFilmstrip([])).toThrow(PulseError);
    expect(() => stitchPngFilmstrip([{ png: Buffer.from("not-a-png"), timeSec: 0 }])).toThrow(
      PulseError,
    );
  });
});

describe("Premiere silent _Pulse_Backups checkpointing & capture_clip ES3 host", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [buildHostScript], {
      cwd: pluginRoot,
      stdio: "pipe",
    });
  });

  it("files checkpoints into _Pulse_Backups, prunes oldest beyond maxBackups, and keeps focus on active sequence", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockHostVm(bundle, {
      preExistingBackupItems: [
        { name: "[checkpoint] Main Edit - oldest - 2026-01-01T00-00-01Z" },
        { name: "User Manual Note" },
        { name: "[checkpoint] Main Edit - second - 2026-01-01T00-00-02Z" },
      ],
    });

    const rawRes = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          params: {
            action: "create",
            label: "before-grade",
            maxBackups: 2,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(rawRes.ok).toBe(true);
    const parsed = PremiereCheckpointSequenceResultSchema.parse(rawRes.data);
    expect(parsed.action).toBe("create");
    if (parsed.action === "create") {
      expect(parsed.sourceSequenceId).toBe("seq-1");
      expect(parsed.backupBinPath).toBe("/_Pulse_Backups");
      expect(parsed.prunedCount).toBe(1);
    }

    // Active sequence focus MUST remain on seq-1
    expect(env.openSequenceCalls).toContain("seq-1");
    expect((env.project.activeSequence as { sequenceID: string }).sequenceID).toBe("seq-1");

    // Cloned item moved into _Pulse_Backups and oldest checkpoint pruned (non-checkpoint untouched)
    expect(env.moveBinCalls).toHaveLength(1);
    expect(env.moveBinCalls[0]?.destBinName).toBe("_Pulse_Backups");
    expect(env.deletedItemNames).toEqual([
      "[checkpoint] Main Edit - oldest - 2026-01-01T00-00-01Z",
    ]);

    const backupBin = env.rootItem.childrenArr.find((c) => c.name === "_Pulse_Backups");
    expect(backupBin).toBeDefined();
    const remainingNames = backupBin!.childrenArr.map((c) => c.name);
    expect(remainingNames).toContain("User Manual Note");
    expect(remainingNames).toContain("[checkpoint] Main Edit - second - 2026-01-01T00-00-02Z");
    expect(remainingNames.filter((n) => n.startsWith("[checkpoint]"))).toHaveLength(2);
  });

  it("creates backupBinName automatically when absent", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockHostVm(bundle);

    const rawRes = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          params: {
            action: "create",
            label: "custom-bin",
            backupBinName: "_My_Safety_Bin",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(rawRes.ok).toBe(true);
    const parsed = PremiereCheckpointSequenceResultSchema.parse(rawRes.data);
    if (parsed.action === "create") {
      expect(parsed.backupBinPath).toBe("/_My_Safety_Bin");
      expect(parsed.prunedCount).toBe(0);
    }
    expect(env.rootItem.childrenArr.some((c) => c.name === "_My_Safety_Bin")).toBe(true);
    expect((env.project.activeSequence as { sequenceID: string }).sequenceID).toBe("seq-1");
  });

  it("Review Focus #1: handleCaptureClip restores In/Out points on BOTH success AND thrown exportAsMediaDirect error", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const presetPath = "C:\\presets\\preview.epr";
    const outputPath = "C:\\temp\\preview.mp4";

    // 1. Success path
    const okEnv = createMockHostVm(bundle, {
      durationSec: 20,
      playheadSec: 4,
      initialInSec: 1.5,
      initialOutSec: 12.25,
      existingFiles: [presetPath],
      onExportAsMediaDirect: () => true,
    });

    const okRaw = JSON.parse(
      okEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CAPTURE_CLIP,
          params: {
            startSec: 2,
            endSec: 7,
            outputPath,
            presetPath,
          },
        }),
      ),
    ) as { ok: boolean; data: Record<string, unknown> };

    expect(okRaw.ok).toBe(true);
    expect(okRaw.data).toMatchObject({
      exported: true,
      outputPath,
      startSec: 2,
      endSec: 7,
      durationSec: 5,
      width: 1920,
      height: 1080,
      sequenceName: "Main Edit",
    });
    expect(okEnv.exportCalls).toEqual([{ outputPath, presetPath, workAreaType: 1 }]);
    expect(okEnv.getInPoint()).toBe(1.5);
    expect(okEnv.getOutPoint()).toBe(12.25);

    // 2. Thrown error path — original In/Out points MUST STILL be restored in finally!
    const errEnv = createMockHostVm(bundle, {
      durationSec: 20,
      playheadSec: 4,
      initialInSec: 3.0,
      initialOutSec: 15.0,
      existingFiles: [presetPath],
      onExportAsMediaDirect: () => {
        throw new Error("Simulated encoder crash");
      },
    });

    const errRaw = JSON.parse(
      errEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CAPTURE_CLIP,
          params: {
            startSec: 5,
            endSec: 10,
            outputPath,
            presetPath,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };

    expect(errRaw.ok).toBe(false);
    expect(errRaw.error?.message).toContain("Simulated encoder crash");
    expect(errEnv.getInPoint()).toBe(3.0);
    expect(errEnv.getOutPoint()).toBe(15.0);
  });
});

describe("PremiereCepHostAdapter premiere_capture_clip", () => {
  const readCtx: ExecutionContext = {
    requestId: "req-clip-1",
    clientId: "test-agent",
    tier: "read",
  };

  function makeAdapterWithHostResponses(
    handler: (method: string, params: Record<string, unknown>) => Promise<unknown>,
    opts?: {
      tempDir: string;
      previewDir: string;
      defaultPreviewPresetPath?: string | null;
      qaAnalyzer?: (filePath: string) => Promise<CaptureClipQaSummary | undefined>;
    },
  ) {
    const evalScript = vi.fn(async (script: string) => {
      const marker = "__pulsePremiereDispatch(";
      const idx = script.lastIndexOf(marker);
      const literal = script.slice(idx + marker.length, script.lastIndexOf(");})()"));
      const payloadStr = JSON.parse(literal) as string;
      const parsed = JSON.parse(payloadStr) as {
        method: string;
        params: Record<string, unknown>;
      };
      try {
        const data = await handler(parsed.method, parsed.params);
        return JSON.stringify({ ok: true, data });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ ok: false, error: { code: "ERR_HOST_EXECUTION", message } });
      }
    });

    const adapter = new PremiereCepHostAdapter({
      evalScript,
      hostJsxPath: hostBundlePath,
      hostHash: "a".repeat(64),
      tempDir: opts?.tempDir,
      previewDir: opts?.previewDir,
      defaultPreviewPresetPath: opts?.defaultPreviewPresetPath,
      qaAnalyzer: opts?.qaAnalyzer,
      captureClipTimeoutMs: 5_000,
      captureTimeoutMs: 5_000,
    });

    return { adapter, evalScript };
  }

  it("classifies premiere.capture_clip as read tier", () => {
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.CAPTURE_CLIP)).toBe("read");
  });

  it("happy-path mode='mp4' returns clipPath, byteLength, stitched filmstrip PNG, and optional QA summary", async () => {
    const tempDir = await makeTempDir("pulse-clip-tmp-");
    const previewDir = await makeTempDir("pulse-clip-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    const fakeMp4 = Buffer.from("00000018ftypmp42-valid-preview-bytes");
    const qaResult: CaptureClipQaSummary = {
      hasBlackFrames: false,
      blackFrameCount: 0,
      isClipping: false,
      integratedLufs: -15.2,
      truePeakDbtp: -1.8,
    };

    const { adapter } = makeAdapterWithHostResponses(
      async (method, params) => {
        if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
          const outPath = String(params.outputPath);
          await fs.writeFile(outPath, fakeMp4);
          return {
            exported: true,
            outputPath: outPath,
            startSec: 2,
            endSec: 6,
            durationSec: 4,
            width: 1920,
            height: 1080,
            sequenceName: "Main Edit",
            warnings: [],
          };
        }
        if (method === PREMIERE_METHODS.CAPTURE_FRAME) {
          const stem = String(params.outputStem);
          const t = Number(params.timeSec ?? 0);
          await fs.writeFile(`${stem}.png`, createSolidRgbaPng(16, 9, [200, 100, 50, 255]));
          return {
            outputPath: `${stem}.png`,
            width: 1920,
            height: 1080,
            timeSec: t,
            timecode: "00:00:02:00",
            sequenceName: "Main Edit",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      {
        tempDir,
        previewDir,
        defaultPreviewPresetPath: presetPath,
        qaAnalyzer: async () => qaResult,
      },
    );

    const result = PremiereCaptureClipResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 2, endSec: 6, includeFilmstrip: true, filmstripCount: 4 },
        readCtx,
      ),
    );

    expect(result.mode).toBe("mp4");
    expect(result.mimeType).toBe("video/mp4");
    expect(result.clipPath).toBeTruthy();
    expect(result.byteLength).toBe(fakeMp4.byteLength);
    expect(result.qa).toEqual(qaResult);
    expect(result.filmstrip).toBeDefined();
    expect(result.filmstrip?.times).toHaveLength(4);
    expect(result.filmstrip?.mimeType).toBe("image/png");

    // Verify stitched filmstrip is a valid PNG
    const decodedFilmstrip = decodePngStrict(Buffer.from(result.filmstrip!.base64, "base64"));
    expect(decodedFilmstrip.width).toBe(result.filmstrip!.width);
    expect(decodedFilmstrip.height).toBe(result.filmstrip!.height);

    // Zero stray frame PNGs left in tempDir
    const remainingTmp = (await fs.readdir(tempDir)).filter((f) => f.endsWith(".png"));
    expect(remainingTmp).toEqual([]);
  });

  it("Task 3.1: propagates extended visual QA fields and deduplicated qaWarnings into warnings[]", async () => {
    const tempDir = await makeTempDir("pulse-clip-qa-tmp-");
    const previewDir = await makeTempDir("pulse-clip-qa-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    const fakeMp4 = Buffer.from("00000018ftypmp42-frozen-preview-bytes");
    const duplicateWarning =
      "Clip appears frozen or slideshow-like (95% of frame diffs < 0.35, mean diff 0.04)";
    const qaResult: CaptureClipQaSummary = {
      hasBlackFrames: false,
      blackFrameCount: 0,
      isClipping: false,
      integratedLufs: -16.0,
      truePeakDbtp: -1.5,
      isFrozen: true,
      frozenFrameRatio: 0.95,
      meanFrameDiff: 0.04,
      meanLuma: 35.0,
      maxSaturation: 72,
      isDarkCompWithChroma: true,
      hasColorCast: false,
      qaWarnings: [
        duplicateWarning,
        "Detected severe color cast in rendered clip (mean luma 140.0/255)",
      ],
    };

    const { adapter } = makeAdapterWithHostResponses(
      async (method, params) => {
        if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
          const outPath = String(params.outputPath);
          await fs.writeFile(outPath, fakeMp4);
          return {
            exported: true,
            outputPath: outPath,
            startSec: 0,
            endSec: 3,
            durationSec: 3,
            width: 1920,
            height: 1080,
            sequenceName: "Main Edit",
            warnings: [duplicateWarning],
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      {
        tempDir,
        previewDir,
        defaultPreviewPresetPath: presetPath,
        qaAnalyzer: async () => qaResult,
      },
    );

    const result = PremiereCaptureClipResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 3, includeFilmstrip: false },
        readCtx,
      ),
    );

    expect(result.mode).toBe("mp4");
    expect(result.qa).toEqual(qaResult);
    expect(result.warnings.filter((w) => w === duplicateWarning)).toHaveLength(1);
    expect(result.warnings).toContain(
      "Detected severe color cast in rendered clip (mean luma 140.0/255)",
    );
  });

  it("Review Focus #1: deletes partial temp .mp4 on export failure and falls back to opaque filmstrip_fallback", async () => {
    const tempDir = await makeTempDir("pulse-clip-fail-tmp-");
    const previewDir = await makeTempDir("pulse-clip-fail-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    let capturedTargetPath = "";

    const { adapter } = makeAdapterWithHostResponses(
      async (method, params) => {
        if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
          capturedTargetPath = String(params.outputPath);
          // Write a corrupt partial MP4 before failing
          await fs.writeFile(capturedTargetPath, Buffer.from("partial-corrupt"));
          throw new Error("exportAsMediaDirect failed mid-write");
        }
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          return {
            sequence: {
              sequenceId: "seq-1",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 15,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec: 2,
            playheadTicks: "508032000000",
            videoTracks: [],
            audioTracks: [],
            markers: [],
          };
        }
        if (method === PREMIERE_METHODS.CAPTURE_FRAME) {
          const stem = String(params.outputStem);
          const t = Number(params.timeSec ?? 0);
          await fs.writeFile(`${stem}.png`, createSolidRgbaPng(16, 9, [40, 180, 220, 128]));
          return {
            outputPath: `${stem}.png`,
            width: 1920,
            height: 1080,
            timeSec: t,
            timecode: "00:00:02:00",
            sequenceName: "Main Edit",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      {
        tempDir,
        previewDir,
        defaultPreviewPresetPath: presetPath,
      },
    );

    const result = PremiereCaptureClipResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 2, endSec: 6, filmstripCount: 3, allowFilmstripFallback: true },
        readCtx,
      ),
    );

    expect(result.mode).toBe("filmstrip_fallback");
    expect(result.mimeType).toBe("image/png");
    expect(result.clipPath).toBeNull();
    expect(result.filmstrip).toBeDefined();
    expect(result.filmstrip?.times).toEqual([2, 4, 6]);
    expect(result.warnings.some((w) => w.includes("exportAsMediaDirect failed mid-write"))).toBe(
      true,
    );

    // Partial .mp4 MUST be deleted!
    await expect(fs.access(capturedTargetPath)).rejects.toThrow();

    // Filmstrip PNG must be valid & opaque
    const decoded = decodePngStrict(Buffer.from(result.filmstrip!.base64, "base64"));
    for (let i = 3; i < decoded.pixels.length; i += 4) {
      expect(decoded.pixels[i]).toBe(255);
    }

    // Zero stray PNGs left in tempDir
    const remainingTmp = (await fs.readdir(tempDir)).filter((f) => f.endsWith(".png"));
    expect(remainingTmp).toEqual([]);
  });

  it("falls back cleanly to filmstrip_fallback when no preset exists, and throws ERR_HOST_EXECUTION when allowFilmstripFallback is false", async () => {
    const tempDir = await makeTempDir("pulse-clip-nopreset-tmp-");
    const previewDir = await makeTempDir("pulse-clip-nopreset-previews-");

    const { adapter, evalScript } = makeAdapterWithHostResponses(
      async (method, params) => {
        if (method === PREMIERE_METHODS.CAPTURE_FRAME) {
          const stem = String(params.outputStem);
          const t = Number(params.timeSec ?? 0);
          await fs.writeFile(`${stem}.png`, createSolidRgbaPng(16, 9, [255, 255, 255, 255]));
          return {
            outputPath: `${stem}.png`,
            width: 1920,
            height: 1080,
            timeSec: t,
            timecode: "00:00:00:00",
            sequenceName: "Main Edit",
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      {
        tempDir,
        previewDir,
        defaultPreviewPresetPath: null,
      },
    );

    // 1. allowFilmstripFallback: true -> skips CAPTURE_CLIP host call and builds filmstrip
    const fallbackRes = PremiereCaptureClipResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 1, endSec: 3, filmstripCount: 2, allowFilmstripFallback: true },
        readCtx,
      ),
    );
    expect(fallbackRes.mode).toBe("filmstrip_fallback");
    expect(fallbackRes.clipPath).toBeNull();
    expect(fallbackRes.filmstrip?.times).toEqual([1, 3]);
    expect(evalScript).toHaveBeenCalledTimes(2); // only 2 CAPTURE_FRAME calls

    // 2. allowFilmstripFallback: false -> throws ERR_HOST_EXECUTION
    await expect(
      adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 1, endSec: 3, allowFilmstripFallback: false },
        readCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
  });

  it("swallows ERR_DEPENDENCY_MISSING from QA analyzer cleanly into a warning without failing MP4 capture", async () => {
    const tempDir = await makeTempDir("pulse-clip-noffmpeg-tmp-");
    const previewDir = await makeTempDir("pulse-clip-noffmpeg-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    const { adapter } = makeAdapterWithHostResponses(
      async (method, params) => {
        if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
          const outPath = String(params.outputPath);
          await fs.writeFile(outPath, Buffer.from("00000018ftypmp42-ok"));
          return {
            exported: true,
            outputPath: outPath,
            startSec: 0,
            endSec: 4,
            durationSec: 4,
            width: 1920,
            height: 1080,
            sequenceName: "Main Edit",
            warnings: [],
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      {
        tempDir,
        previewDir,
        defaultPreviewPresetPath: presetPath,
        qaAnalyzer: async () => {
          throw new PulseError("ERR_DEPENDENCY_MISSING", "ffmpeg executable not found");
        },
      },
    );

    const result = PremiereCaptureClipResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 4, includeFilmstrip: false },
        readCtx,
      ),
    );

    expect(result.mode).toBe("mp4");
    expect(result.qa).toBeUndefined();
    expect(result.warnings.some((w) => /ffmpeg/i.test(w))).toBe(true);
  });

  it("prunes previewDir to at most 20 recent preview files and deletes partial .mp4 when export returns false with allowFilmstripFallback=false", async () => {
    const tempDir = await makeTempDir("pulse-clip-prune-tmp-");
    const previewDir = await makeTempDir("pulse-clip-prune-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    // Pre-populate 22 old preview files with staggered mtimes
    const nowSec = Date.now() / 1000;
    for (let i = 0; i < 22; i += 1) {
      const f = path.join(previewDir, `pulse_clip_old_${String(i).padStart(2, "0")}.mp4`);
      await fs.writeFile(f, Buffer.from("old-mp4"));
      const t = nowSec - (100 - i);
      await fs.utimes(f, t, t);
    }

    let shouldSucceed = true;
    let failedPath = "";

    const { adapter } = makeAdapterWithHostResponses(
      async (method, params) => {
        if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
          const outPath = String(params.outputPath);
          if (shouldSucceed) {
            await fs.writeFile(outPath, Buffer.from("00000018ftypmp42-fresh"));
          } else {
            failedPath = outPath;
            await fs.writeFile(outPath, Buffer.from("partial-empty-or-aborted"));
          }
          return {
            exported: shouldSucceed,
            outputPath: outPath,
            startSec: 0,
            endSec: 3,
            durationSec: 3,
            width: 1920,
            height: 1080,
            sequenceName: "Main Edit",
            warnings: [],
          };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      {
        tempDir,
        previewDir,
        defaultPreviewPresetPath: presetPath,
        qaAnalyzer: async () => undefined,
      },
    );

    const okRes = PremiereCaptureClipResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 3, includeFilmstrip: false },
        readCtx,
      ),
    );
    expect(okRes.mode).toBe("mp4");

    const remainingPreviews = (await fs.readdir(previewDir)).filter((f) =>
      f.startsWith("pulse_clip_"),
    );
    expect(remainingPreviews.length).toBeLessThanOrEqual(20);
    expect(remainingPreviews).toContain(path.basename(okRes.clipPath!));

    // When export returns false and allowFilmstripFallback is false -> throws ERR_HOST_EXECUTION and deletes partial file
    shouldSucceed = false;
    await expect(
      adapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 0, endSec: 3, allowFilmstripFallback: false },
        readCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
    expect(failedPath).not.toBe("");
    await expect(fs.access(failedPath)).rejects.toThrow();
  }, 15_000);

  it("preset auto-discovery ignores QuickTime/ProRes Match Source presets and selects Premiere H.264 FourCC preset (or null when absent)", async () => {
    const onlyNonH264Root = await makeTempDir("pulse-presets-non-h264-");
    await fs.mkdir(path.join(onlyNonH264Root, "QuickTime"), { recursive: true });
    await fs.mkdir(path.join(onlyNonH264Root, "ProRes"), { recursive: true });
    await fs.writeFile(
      path.join(onlyNonH264Root, "QuickTime", "Match Source - Medium.epr"),
      "<preset/>",
      "utf8",
    );
    await fs.writeFile(
      path.join(onlyNonH264Root, "ProRes", "Match Source - Low.epr"),
      "<preset/>",
      "utf8",
    );

    expect(await discoverDefaultH264PresetPath([onlyNonH264Root])).toBeNull();

    const mixedRoot = await makeTempDir("pulse-presets-mixed-");
    await fs.mkdir(path.join(mixedRoot, "QuickTime"), { recursive: true });
    await fs.mkdir(path.join(mixedRoot, "4E49434B_48323634"), { recursive: true });
    await fs.writeFile(
      path.join(mixedRoot, "QuickTime", "Match Source - Medium.epr"),
      "<preset/>",
      "utf8",
    );
    const expectedH264 = path.join(
      mixedRoot,
      "4E49434B_48323634",
      "Match Source - Medium bitrate.epr",
    );
    await fs.writeFile(expectedH264, "<preset/>", "utf8");

    expect(await discoverDefaultH264PresetPath([mixedRoot])).toBe(expectedH264);
  });

  it("handles real Premiere exportAsMediaDirect string return values ('Error: Encoder failed' vs 'No Error') end-to-end with compiled ES3 host", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const tempDir = await makeTempDir("pulse-clip-strret-tmp-");
    const previewDir = await makeTempDir("pulse-clip-strret-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    // 1. Error string return ("Error: Encoder failed") after writing partial bytes:
    //    MUST set exported=false, restore In/Out in finally, delete partial .mp4, and degrade to filmstrip_fallback
    let partialWrittenPath = "";
    const errVm = createMockHostVm(bundle, {
      durationSec: 20,
      playheadSec: 2,
      initialInSec: 1.0,
      initialOutSec: 11.5,
      existingFiles: [presetPath],
      onExportAsMediaDirect: (outputPath) => {
        partialWrittenPath = outputPath;
        fsSync.writeFileSync(outputPath, Buffer.from("partial-corrupt-mp4-bytes"));
        return "Error: Encoder failed";
      },
      onExportFramePng: (_timecode, outputStem) => {
        fsSync.writeFileSync(`${outputStem}.png`, createSolidRgbaPng(16, 9, [90, 140, 210, 255]));
      },
    });

    const errAdapter = new PremiereCepHostAdapter({
      evalScript: async (script) => {
        const marker = "__pulsePremiereDispatch(";
        const idx = script.lastIndexOf(marker);
        const literal = script.slice(idx + marker.length, script.lastIndexOf(");})()"));
        const payloadStr = JSON.parse(literal) as string;
        return errVm.dispatch(payloadStr);
      },
      hostJsxPath: hostBundlePath,
      hostHash: "a".repeat(64),
      tempDir,
      previewDir,
      defaultPreviewPresetPath: presetPath,
      captureClipTimeoutMs: 5_000,
      captureTimeoutMs: 5_000,
    });

    const fallbackRes = PremiereCaptureClipResultSchema.parse(
      await errAdapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 2, endSec: 6, filmstripCount: 3, allowFilmstripFallback: true },
        readCtx,
      ),
    );

    expect(fallbackRes.mode).toBe("filmstrip_fallback");
    expect(fallbackRes.clipPath).toBeNull();
    expect(fallbackRes.mimeType).toBe("image/png");
    expect(fallbackRes.warnings.some((w) => w.includes("Error: Encoder failed"))).toBe(true);
    expect(errVm.getInPoint()).toBe(1.0);
    expect(errVm.getOutPoint()).toBe(11.5);
    expect(partialWrittenPath).not.toBe("");
    await expect(fs.access(partialWrittenPath)).rejects.toThrow();

    // 2. Success string return ("No Error"):
    //    MUST succeed as mode="mp4" and restore In/Out points
    const okBytes = Buffer.from("00000018ftypmp42-real-premiere-no-error");
    const okVm = createMockHostVm(bundle, {
      durationSec: 20,
      playheadSec: 2,
      initialInSec: 2.5,
      initialOutSec: 14.0,
      existingFiles: [presetPath],
      onExportAsMediaDirect: (outputPath) => {
        fsSync.writeFileSync(outputPath, okBytes);
        return "No Error";
      },
    });

    const okAdapter = new PremiereCepHostAdapter({
      evalScript: async (script) => {
        const marker = "__pulsePremiereDispatch(";
        const idx = script.lastIndexOf(marker);
        const literal = script.slice(idx + marker.length, script.lastIndexOf(");})()"));
        const payloadStr = JSON.parse(literal) as string;
        return okVm.dispatch(payloadStr);
      },
      hostJsxPath: hostBundlePath,
      hostHash: "a".repeat(64),
      tempDir,
      previewDir,
      defaultPreviewPresetPath: presetPath,
      qaAnalyzer: async () => undefined,
      captureClipTimeoutMs: 5_000,
      captureTimeoutMs: 5_000,
    });

    const mp4Res = PremiereCaptureClipResultSchema.parse(
      await okAdapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        { startSec: 3, endSec: 7, includeFilmstrip: false },
        readCtx,
      ),
    );

    expect(mp4Res.mode).toBe("mp4");
    expect(mp4Res.mimeType).toBe("video/mp4");
    expect(mp4Res.clipPath).toBeTruthy();
    expect(mp4Res.byteLength).toBe(okBytes.byteLength);
    expect(okVm.getInPoint()).toBe(2.5);
    expect(okVm.getOutPoint()).toBe(14.0);
  });

  it("preserves a pre-existing file at custom outputPath when invokeHost rejects pre-invocation with ERR_INVALID_PARAMS or host-busy error", async () => {
    const tempDir = await makeTempDir("pulse-clip-preinvoke-tmp-");
    const previewDir = await makeTempDir("pulse-clip-preinvoke-previews-");
    const presetPath = path.join(tempDir, "h264-preview.epr");
    await fs.writeFile(presetPath, "<preset/>", "utf8");

    const existingCustomOutput = path.join(tempDir, "existing-user-export.mp4");
    const originalBytes = Buffer.from("existing-user-export-must-survive-byte-for-byte");
    await fs.writeFile(existingCustomOutput, originalBytes);

    // Case 1: Host rejects pre-invocation with ERR_INVALID_PARAMS (before exportAsMediaDirect runs)
    const invalidParamsAdapter = new PremiereCepHostAdapter({
      evalScript: async (script) => {
        const marker = "__pulsePremiereDispatch(";
        const idx = script.lastIndexOf(marker);
        const literal = script.slice(idx + marker.length, script.lastIndexOf(");})()"));
        const payload = JSON.parse(JSON.parse(literal) as string) as {
          method: string;
          params: Record<string, unknown>;
        };
        if (payload.method === PREMIERE_METHODS.CAPTURE_CLIP) {
          return JSON.stringify({
            ok: false,
            error: {
              code: "ERR_INVALID_PARAMS",
              message: "Invalid capture time range before exportAsMediaDirect",
            },
          });
        }
        if (payload.method === PREMIERE_METHODS.CAPTURE_FRAME) {
          const stem = String(payload.params.outputStem);
          const t = Number(payload.params.timeSec ?? 0);
          await fs.writeFile(`${stem}.png`, createSolidRgbaPng(16, 9, [70, 120, 200, 255]));
          return JSON.stringify({
            ok: true,
            data: {
              outputPath: `${stem}.png`,
              width: 1920,
              height: 1080,
              timeSec: t,
              timecode: "00:00:01:00",
              sequenceName: "Main Edit",
            },
          });
        }
        throw new Error(`Unexpected method: ${payload.method}`);
      },
      hostJsxPath: hostBundlePath,
      hostHash: "a".repeat(64),
      tempDir,
      previewDir,
      defaultPreviewPresetPath: presetPath,
      captureClipTimeoutMs: 5_000,
      captureTimeoutMs: 5_000,
    });

    const fallbackRes = PremiereCaptureClipResultSchema.parse(
      await invalidParamsAdapter.execute(
        PREMIERE_METHODS.CAPTURE_CLIP,
        {
          startSec: 1,
          endSec: 3,
          outputPath: existingCustomOutput,
          filmstripCount: 2,
          allowFilmstripFallback: true,
        },
        readCtx,
      ),
    );
    expect(fallbackRes.mode).toBe("filmstrip_fallback");
    expect(fallbackRes.clipPath).toBeNull();
    expect(await fs.readFile(existingCustomOutput)).toEqual(originalBytes);

    // Case 2: Host rejects pre-invocation because evalScriptBusy is true
    let releaseBusyCall!: (value: string) => void;
    const busyEvalScript = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseBusyCall = resolve;
        }),
    );

    const busyAdapter = new PremiereCepHostAdapter({
      evalScript: busyEvalScript,
      hostJsxPath: hostBundlePath,
      hostHash: "a".repeat(64),
      tempDir,
      previewDir,
      defaultPreviewPresetPath: presetPath,
      captureClipTimeoutMs: 5_000,
      captureTimeoutMs: 5_000,
    });

    const inFlightHealthCheck = busyAdapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx);
    await vi.waitFor(() => {
      expect(busyEvalScript).toHaveBeenCalledTimes(1);
    });

    try {
      await expect(
        busyAdapter.execute(
          PREMIERE_METHODS.CAPTURE_CLIP,
          {
            startSec: 1,
            endSec: 3,
            outputPath: existingCustomOutput,
            allowFilmstripFallback: false,
          },
          readCtx,
        ),
      ).rejects.toMatchObject({
        code: "ERR_HOST_EXECUTION",
        message: expect.stringContaining("busy"),
      });

      expect(await fs.readFile(existingCustomOutput)).toEqual(originalBytes);
    } finally {
      releaseBusyCall(
        JSON.stringify({
          ok: true,
          data: {
            ok: true,
            appVersion: "25.1.0",
            qeEnabled: true,
            hasActiveProject: true,
            activeSequenceName: "Main Edit",
            activeSequenceId: "seq-1",
          },
        }),
      );
      await inFlightHealthCheck;
    }
  });
});
