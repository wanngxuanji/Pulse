import { execFileSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { deflateRawSync, deflateSync, inflateRawSync } from "node:zlib";
import { FfmpegRunner } from "@pulse/media-engine";
import { AE_METHODS, PulseError, type ExecutionContext } from "@pulse/protocol";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AeCepHostAdapter,
  isAlphaPixelFormat,
  resolveAeMethodTier,
  runDefaultOverlayProbe,
  selectOverlayOutputModuleTemplate,
} from "../src/ae-host-adapter.js";
import { runAerenderClip } from "../src/aerender-runner.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const hostBuildScript = path.join(pluginRoot, "host", "build-host.mjs");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-ae-host.jsx");

const mutateCtx: ExecutionContext = {
  requestId: "req-overlay-1",
  clientId: "test-client",
  tier: "mutate",
};

const readCtx: ExecutionContext = {
  requestId: "req-overlay-read",
  clientId: "test-client",
  tier: "read",
};

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-ae-overlay-test-"));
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
  onSpawn?: () => Promise<void> | void;
}): ChildProcess {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: opts.pid ?? 5151,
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
      stdout.end();
      stderr.end();
      const code = opts.exitCode ?? 0;
      child.exitCode = code;
      child.emit("close", code, null);
    });
  }, opts.delayMs ?? 5);

  return child as unknown as ChildProcess;
}

const PNG_SIG_TEST = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function testCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeSolidRgbaPng(
  width: number,
  height: number,
  rgba: [number, number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 4] = rgba[0];
      raw[row + 2 + x * 4] = rgba[1];
      raw[row + 3 + x * 4] = rgba[2];
      raw[row + 4 + x * 4] = rgba[3];
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(testCrc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  return Buffer.concat([
    PNG_SIG_TEST,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeSimpleMogrtZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const cds: Buffer[] = [];
  let off = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const comp = deflateRawSync(e.data);
    const crc = testCrc32(e.data);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(e.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(off, 42);
    cds.push(cdh, nameBuf);
    off += lfh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function extractZipEntry(zip: Buffer, targetName: string): Buffer | undefined {
  const eocdOff = zip.length - 22;
  const count = zip.readUInt16LE(eocdOff + 10);
  let pos = zip.readUInt32LE(eocdOff + 16);
  for (let i = 0; i < count; i += 1) {
    const method = zip.readUInt16LE(pos + 10);
    const compSize = zip.readUInt32LE(pos + 20);
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const localOff = zip.readUInt32LE(pos + 42);
    const name = zip.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    if (name === targetName) {
      const lNameLen = zip.readUInt16LE(localOff + 26);
      const lExtraLen = zip.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const raw = zip.subarray(start, start + compSize);
      return method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return undefined;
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

describe("ae.render_overlay ES3 ExtendScript host handler", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("probe_templates returns output module templates and always removes the temporary renderQueue item (even on error)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}

    const comp = Object.assign(Object.create(CompItem.prototype), {
      id: 10,
      name: "Lower Third",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 5,
      pixelAspect: 1,
      time: 0,
      numLayers: 1,
      selectedLayers: [],
    });

    let shouldThrowOnOutputModule = false;
    let addedCount = 0;
    let removedCount = 0;

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        project: {
          file: { name: "Demo.aep", fsName: "D:\\Projects\\Demo.aep" },
          numItems: 1,
          activeItem: comp,
          item: () => comp,
          renderQueue: {
            items: {
              add: () => {
                addedCount += 1;
                return {
                  outputModule: () => {
                    if (shouldThrowOnOutputModule) {
                      throw new Error("outputModule boom");
                    }
                    return {
                      templates: [
                        "Lossless",
                        "High Quality with Alpha",
                        "Apple ProRes 4444 with Alpha",
                        "",
                      ],
                    };
                  },
                  remove: () => {
                    removedCount += 1;
                  },
                };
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
    const okRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "probe_templates" },
        }),
      ),
    ) as { ok: boolean; data: { compName: string; outputModuleTemplates: string[] } };

    expect(okRes.ok).toBe(true);
    expect(okRes.data).toEqual({
      compName: "Lower Third",
      outputModuleTemplates: [
        "Lossless",
        "High Quality with Alpha",
        "Apple ProRes 4444 with Alpha",
      ],
    });
    expect(addedCount).toBe(1);
    expect(removedCount).toBe(1);

    // Must still remove RQ item in finally when outputModule(1) throws
    shouldThrowOnOutputModule = true;
    const errRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "probe_templates" },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(errRes.ok).toBe(false);
    expect(errRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(errRes.error.message).toContain("outputModule boom");
    expect(addedCount).toBe(2);
    expect(removedCount).toBe(2);
  });

  it("export_mogrt creates parent directory, passes directory to exportAsMotionGraphicsTemplate, sets motionGraphicsTemplateName, suppresses dialogs, and fails cleanly when unsupported", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    function CompItem() {}

    let parentCreated = false;
    const exportCalls: Array<{ overwrite: boolean; fsName: string }> = [];
    const suppressEvents: string[] = [];
    let exportReturnValue = true;
    const fileState = {
      exists: true,
      length: 1024,
      modified: undefined as Date | undefined,
    };

    const comp: Record<string, unknown> = Object.assign(Object.create(CompItem.prototype), {
      id: 22,
      name: "Callout Graphic",
      width: 1920,
      height: 1080,
      frameRate: 29.97,
      duration: 6.5,
      pixelAspect: 1,
      time: 0,
      numLayers: 3,
      selectedLayers: [],
      motionGraphicsTemplateName: "",
      motionGraphicsTemplateControllerCount: 1,
      exportAsMotionGraphicsTemplate: (overwrite: boolean, fsName: string) => {
        exportCalls.push({ overwrite, fsName });
        return exportReturnValue;
      },
    });

    function MockFile(this: Record<string, unknown>, p: string) {
      this.fsName = p;
      const parts = p.split(/[\\/]/);
      this.name = parts[parts.length - 1] ?? p;
      const parentFs = p.replace(/[\\/][^\\/]+$/, "");
      this.exists = fileState.exists;
      this.length = fileState.length;
      if (fileState.modified) {
        this.modified = fileState.modified;
      }
      this.parent = {
        exists: false,
        fsName: parentFs,
        create: () => {
          parentCreated = true;
          return true;
        },
      };
    }

    const vmCtx = vm.createContext({
      $: { global: {} },
      app: {
        version: "25.1.0",
        effects: [],
        beginSuppressDialogs: () => suppressEvents.push("begin"),
        endSuppressDialogs: (alert: boolean) => suppressEvents.push(`end:${String(alert)}`),
        project: {
          file: { name: "Demo.aep", fsName: "D:\\Projects\\Demo.aep" },
          dirty: false,
          numItems: 1,
          activeItem: comp,
          item: () => comp,
        },
      },
      File: MockFile,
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
    const okRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "export_mogrt",
            outputPath: "D:\\Projects\\Pulse_Renders\\Callout.mogrt",
            overwrite: false,
          },
        }),
      ),
    ) as { ok: boolean; data: Record<string, unknown> };

    expect(okRes.ok).toBe(true);
    expect(parentCreated).toBe(true);
    expect(comp.motionGraphicsTemplateName).toBe("Callout");
    expect(suppressEvents).toEqual(["begin", "end:false"]);
    expect(exportCalls).toEqual([{ overwrite: false, fsName: "D:\\Projects\\Pulse_Renders" }]);
    expect(okRes.data).toEqual({
      compName: "Callout Graphic",
      templateName: "Callout",
      outputPath: "D:\\Projects\\Pulse_Renders/Callout.mogrt",
      width: 1920,
      height: 1080,
      fps: 29.97,
      durationSec: 6.5,
      exported: true,
      warnings: [],
    });

    // Returns ERR_HOST_EXECUTION when export returns false and file is missing/empty
    exportReturnValue = false;
    fileState.exists = false;
    fileState.length = 0;
    const failedRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "export_mogrt",
            outputPath: "D:\\Projects\\Pulse_Renders\\Callout.mogrt",
          },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(failedRes.ok).toBe(false);
    expect(failedRes.error.code).toBe("ERR_HOST_EXECUTION");

    // Tolerates false return when fresh non-empty file exists (AE 27.0 quirk)
    fileState.exists = true;
    fileState.length = 2048;
    fileState.modified = new Date();
    const falseNegRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "export_mogrt",
            outputPath: "D:\\Projects\\Pulse_Renders\\Callout.mogrt",
          },
        }),
      ),
    ) as { ok: boolean; data: { exported: boolean; warnings: string[] } };
    expect(falseNegRes.ok).toBe(true);
    expect(falseNegRes.data.exported).toBe(true);
    expect(falseNegRes.data.warnings.length).toBeGreaterThan(0);

    // Returns ERR_HOST_EXECUTION when method does not exist on comp
    delete comp.exportAsMotionGraphicsTemplate;
    const unsupportedRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: {
            mode: "export_mogrt",
            outputPath: "D:\\Projects\\Pulse_Renders\\Callout.mogrt",
          },
        }),
      ),
    ) as { ok: boolean; error: { code: string; message: string } };
    expect(unsupportedRes.ok).toBe(false);
    expect(unsupportedRes.error.code).toBe("ERR_HOST_EXECUTION");
    expect(unsupportedRes.error.message).toContain("exportAsMotionGraphicsTemplate");

    // Missing outputPath -> ERR_INVALID_PARAMS
    const missingPathRes = JSON.parse(
      dispatch(
        JSON.stringify({
          method: AE_METHODS.RENDER_OVERLAY,
          params: { mode: "export_mogrt" },
        }),
      ),
    ) as { ok: boolean; error: { code: string } };
    expect(missingPathRes.ok).toBe(false);
    expect(missingPathRes.error.code).toBe("ERR_INVALID_PARAMS");
  });
});

describe("aerender-runner -OMtemplate support", () => {
  it("passes -OMtemplate as separate argv items with shell:false and preserves it on GPU OOM 19969 -mfr OFF retry", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "overlay.mov");
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; options: SpawnOptions }> = [];

    const spawnImpl = vi.fn((cmd: string, args: readonly string[], options: SpawnOptions) => {
      spawnCalls.push({ cmd, args: [...args], options });
      if (spawnCalls.length === 1) {
        return createFakeChildProcess({
          exitCode: 1,
          stderr: "aerender ERROR (19969): GPU memory exhausted",
          onSpawn: async () => {
            await fs.writeFile(outFile, Buffer.from("partial"));
          },
        });
      }
      return createFakeChildProcess({
        exitCode: 0,
        stdout: "FINISHED",
        onSpawn: async () => {
          await fs.writeFile(outFile, Buffer.from("prores4444-alpha-mov-bytes"));
        },
      });
    });

    const result = await runAerenderClip({
      aerenderPath: "/Applications/Adobe After Effects 2025/aerender",
      projectPath: "/Projects/Title.aep",
      compName: "Lower Third",
      startFrame: 0,
      endFrame: 89,
      outputPath: outFile,
      outputModuleTemplate: "High Quality with Alpha",
      preferSoftwareFallback: true,
      spawnImpl,
    });

    expect(result.usedSoftwareFallback).toBe(true);
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]?.options.shell).toBe(false);
    expect(spawnCalls[0]?.args).toEqual([
      "-project",
      "/Projects/Title.aep",
      "-comp",
      "Lower Third",
      "-s",
      "0",
      "-e",
      "89",
      "-OMtemplate",
      "High Quality with Alpha",
      "-output",
      outFile,
    ]);
    expect(spawnCalls[1]?.options.shell).toBe(false);
    expect(spawnCalls[1]?.args).toEqual([
      "-project",
      "/Projects/Title.aep",
      "-comp",
      "Lower Third",
      "-s",
      "0",
      "-e",
      "89",
      "-OMtemplate",
      "High Quality with Alpha",
      "-output",
      outFile,
      "-mfr",
      "OFF",
    ]);
  });

  it("rejects empty or NUL-containing outputModuleTemplate with ERR_INVALID_PARAMS before spawning", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "bad.mov");
    const spawnImpl = vi.fn();

    await expect(
      runAerenderClip({
        aerenderPath: "/usr/bin/aerender",
        projectPath: "/Projects/Title.aep",
        compName: "Main",
        startFrame: 0,
        endFrame: 10,
        outputPath: outFile,
        outputModuleTemplate: "High Quality\0Evil",
        spawnImpl,
      }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    expect(spawnImpl).not.toHaveBeenCalled();
  });
});

describe("overlay probe & template selection helpers", () => {
  it("classifies alpha vs opaque pixel formats accurately", () => {
    expect(isAlphaPixelFormat("yuva444p10le")).toBe(true);
    expect(isAlphaPixelFormat("yuva444p12le")).toBe(true);
    expect(isAlphaPixelFormat("rgba")).toBe(true);
    expect(isAlphaPixelFormat("argb")).toBe(true);
    expect(isAlphaPixelFormat("bgra")).toBe(true);
    expect(isAlphaPixelFormat("gbrap12le")).toBe(true);
    expect(isAlphaPixelFormat("ya8")).toBe(true);
    expect(isAlphaPixelFormat("pal8")).toBe(true);

    expect(isAlphaPixelFormat("yuv420p")).toBe(false);
    expect(isAlphaPixelFormat("yuv422p10le")).toBe(false);
    expect(isAlphaPixelFormat("rgb24")).toBe(false);
    expect(isAlphaPixelFormat(null)).toBe(false);
    expect(isAlphaPixelFormat("")).toBe(false);
  });

  it("selects best available template by priority and honors explicitTemplate", () => {
    expect(
      selectOverlayOutputModuleTemplate(
        "prores4444_alpha",
        ["Lossless", "High Quality with Alpha", "Apple ProRes 4444 with Alpha"],
        "Custom Studio Alpha",
      ),
    ).toBe("Custom Studio Alpha");

    expect(
      selectOverlayOutputModuleTemplate("prores4444_alpha", [
        "Lossless with Alpha",
        "Apple ProRes 4444 with Alpha",
      ]),
    ).toBe("Apple ProRes 4444 with Alpha");

    expect(
      selectOverlayOutputModuleTemplate("prores4444_alpha", [
        "Lossless",
        "High Quality with Alpha",
      ]),
    ).toBe("High Quality with Alpha");

    expect(selectOverlayOutputModuleTemplate("prores4444_alpha", [])).toBe(
      "High Quality with Alpha",
    );

    expect(
      selectOverlayOutputModuleTemplate("png_alpha", [
        "High Quality with Alpha",
        "PNG Sequence with Alpha",
      ]),
    ).toBe("PNG Sequence with Alpha");

    expect(selectOverlayOutputModuleTemplate("png_alpha", [])).toBe("Lossless with Alpha");
  });

  it("runs ffprobe safely with shell:false and -protocol_whitelist file,pipe", async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
    const runner = new FfmpegRunner({
      spawnImpl: (cmd, args, opts) => {
        calls.push({ cmd, args: [...args], opts });
        return createFakeChildProcess({
          exitCode: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_name: "prores",
                pix_fmt: "yuva444p10le",
                width: 1920,
                height: 1080,
                avg_frame_rate: "30000/1001",
                r_frame_rate: "30000/1001",
              },
            ],
            format: { duration: "4.5045" },
          }),
        });
      },
    });

    const probe = await runDefaultOverlayProbe("D:\\Renders\\Title.mov", runner);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.opts.shell).toBe(false);
    expect(calls[0]?.args).toEqual([
      "-protocol_whitelist",
      "file,pipe",
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      "D:\\Renders\\Title.mov",
    ]);
    expect(probe).toEqual({
      verifiedAlpha: true,
      pixFmt: "yuva444p10le",
      codecName: "prores",
      width: 1920,
      height: 1080,
      fps: 30000 / 1001,
      durationSec: 4.5045,
    });
  });
});

describe("AeCepHostAdapter ae.render_overlay", () => {
  it("classifies ae.render_overlay as tier mutate and blocks read-tier execution", async () => {
    expect(resolveAeMethodTier(AE_METHODS.RENDER_OVERLAY)).toBe("mutate");
    const adapter = new AeCepHostAdapter({ evalScript: vi.fn() });
    await expect(adapter.execute(AE_METHODS.RENDER_OVERLAY, {}, readCtx)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
  });

  it("renders prores4444_alpha into durable <projectDir>/Pulse_Renders (not os.tmpdir), probes templates & verifies alpha", async () => {
    const dir = await makeTempDir();
    const projectDir = path.join(dir, "MyShow");
    await fs.mkdir(projectDir, { recursive: true });
    const projectFile = path.join(projectDir, "Episode01.aep");

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 5,
              name: "Title: Intro / Cut",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 4,
            },
            projectPath: projectFile,
            playheadSec: 2,
            timecode: "00:00:02:00",
            workAreaStartSec: 1,
            workAreaDurationSec: 3,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Title: Intro / Cut", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "probe_templates") {
        return JSON.stringify({
          ok: true,
          data: {
            compName: "Title: Intro / Cut",
            outputModuleTemplates: ["Lossless", "Apple ProRes 4444 with Alpha"],
          },
        });
      }
      throw new Error(`Unexpected host call: ${method}`);
    });

    const aerenderRunner = vi.fn(async (opts) => {
      await fs.writeFile(opts.outputPath, Buffer.from("prores4444-alpha-payload"));
      return {
        outputPath: opts.outputPath,
        usedSoftwareFallback: false,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        durationMs: 150,
        warnings: [],
      };
    });

    const overlayProber = vi.fn(async () => ({
      verifiedAlpha: true,
      pixFmt: "yuva444p10le",
      codecName: "prores",
      width: 1920,
      height: 1080,
      fps: 30,
      durationSec: 3,
    }));

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "C:\\Program Files\\Adobe\\AE\\aerender.exe",
      aerenderRunner,
      overlayProber,
    });

    const result = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.RENDER_OVERLAY,
      {},
      mutateCtx,
    );

    const expectedDurableDir = path.join(projectDir, "Pulse_Renders");
    expect(path.dirname(String(result.outputPath))).toBe(expectedDurableDir);
    expect(path.basename(String(result.outputPath))).toMatch(
      /^Title_Intro_Cut_\d+_[a-f0-9]{8}\.mov$/,
    );
    expect(aerenderRunner).toHaveBeenCalledWith(
      expect.objectContaining({
        outputModuleTemplate: "Apple ProRes 4444 with Alpha",
        startFrame: 30,
        endFrame: 119,
      }),
    );
    expect(result).toMatchObject({
      compName: "Title: Intro / Cut",
      format: "prores4444_alpha",
      mimeType: "video/quicktime",
      byteLength: Buffer.byteLength("prores4444-alpha-payload"),
      width: 1920,
      height: 1080,
      fps: 30,
      startSec: 1,
      endSec: 4,
      durationSec: 3,
      outputModuleTemplate: "Apple ProRes 4444 with Alpha",
      usedFallbackFormat: false,
      usedSoftwareFallback: false,
      alphaVerified: true,
      probe: {
        verifiedAlpha: true,
        pixFmt: "yuva444p10le",
        codecName: "prores",
        width: 1920,
        height: 1080,
        fps: 30,
        durationSec: 3,
      },
      warnings: [],
    });
  });

  it("warns on opaque pix_fmt (yuv420p), dimension/fps mismatch, and degrades gracefully when ffprobe is missing", async () => {
    const dir = await makeTempDir();
    const projectFile = path.join(dir, "Show.aep");
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 6,
              name: "Badge",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: projectFile,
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
          data: { compName: "Badge", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "probe_templates") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Badge", outputModuleTemplates: ["High Quality with Alpha"] },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const aerenderRunner = vi.fn(async (opts) => {
      await fs.writeFile(opts.outputPath, Buffer.from("rendered-mov"));
      return {
        outputPath: opts.outputPath,
        usedSoftwareFallback: false,
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 50,
        warnings: [],
      };
    });

    // Case 1: opaque pixel format + dimension/fps mismatch
    const opaqueAdapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner,
      overlayProber: async () => ({
        verifiedAlpha: false,
        pixFmt: "yuv420p",
        codecName: "h264",
        width: 1280,
        height: 720,
        fps: 24,
        durationSec: 5,
      }),
    });

    const opaqueRes = await opaqueAdapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.RENDER_OVERLAY,
      { format: "prores4444_alpha" },
      mutateCtx,
    );
    expect(opaqueRes.alphaVerified).toBe(false);
    const opaqueWarnings = opaqueRes.warnings as string[];
    expect(opaqueWarnings.some((w) => /yuv420p/i.test(w))).toBe(true);
    expect(opaqueWarnings.some((w) => /1280x720.*1920x1080/i.test(w))).toBe(true);
    expect(opaqueWarnings.some((w) => /frame rate/i.test(w))).toBe(true);

    // Case 2: ffprobe missing -> non-fatal alphaVerified: null + warning
    const missingFfprobeAdapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner,
      overlayProber: async () => {
        throw new PulseError("ERR_DEPENDENCY_MISSING", "ffprobe binary not found");
      },
    });

    const missingRes = await missingFfprobeAdapter.execute<
      Record<string, unknown>,
      Record<string, unknown>
    >(AE_METHODS.RENDER_OVERLAY, { format: "prores4444_alpha" }, mutateCtx);
    expect(missingRes.alphaVerified).toBeNull();
    expect(missingRes.probe).toBeUndefined();
    expect((missingRes.warnings as string[]).some((w) => /ffprobe unavailable/i.test(w))).toBe(
      true,
    );
  });

  it("automatically falls back from prores4444_alpha to png_alpha when primary template is unavailable", async () => {
    const dir = await makeTempDir();
    const projectFile = path.join(dir, "Fallback.aep");
    const triedTemplates: string[] = [];

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 7,
              name: "Ticker",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 4,
              numLayers: 2,
            },
            projectPath: projectFile,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 4,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Ticker", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "probe_templates") {
        return JSON.stringify({
          ok: true,
          data: {
            compName: "Ticker",
            outputModuleTemplates: ["Apple ProRes 4444 with Alpha", "PNG with Alpha"],
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const aerenderRunner = vi.fn(async (opts) => {
      triedTemplates.push(String(opts.outputModuleTemplate));
      if (triedTemplates.length === 1) {
        throw new PulseError(
          "ERR_HOST_EXECUTION",
          'aerender exited with code 1: No output module template named "Apple ProRes 4444 with Alpha"',
        );
      }
      await fs.writeFile(opts.outputPath, Buffer.from("png-alpha-mov-bytes"));
      return {
        outputPath: opts.outputPath,
        usedSoftwareFallback: false,
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        durationMs: 100,
        warnings: [],
      };
    });

    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner,
      overlayProber: async () => ({
        verifiedAlpha: true,
        pixFmt: "rgba",
        codecName: "png",
        width: 1920,
        height: 1080,
        fps: 30,
        durationSec: 4,
      }),
    });

    const res = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.RENDER_OVERLAY,
      { format: "prores4444_alpha" },
      mutateCtx,
    );

    expect(triedTemplates).toEqual(["Apple ProRes 4444 with Alpha", "PNG with Alpha"]);
    expect(res).toMatchObject({
      format: "png_alpha",
      outputModuleTemplate: "PNG with Alpha",
      usedFallbackFormat: true,
      alphaVerified: true,
    });
    expect((res.warnings as string[]).some((w) => /fell back to PNG alpha/i.test(w))).toBe(true);
  });

  it("exports format:'mogrt' via ES3 host, forwards templateName & essentialProperties, rejects unsaved project, captures & patches posterTimeSec before export, and checks mtime freshness", async () => {
    const dir = await makeTempDir();
    const outDir = path.join(dir, "Mogrts");
    const outPath = path.join(outDir, "LowerThird.mogrt");
    const savedProject = path.join(dir, "Show.aep");
    let projectPath: string | null = savedProject;
    let failUnsupported = false;
    let skipWriteOnOverwrite = false;
    let lastHostParams: Record<string, unknown> | null = null;
    const callOrder: string[] = [];
    const oldThumbPng = makeSolidRgbaPng(2, 2, [0, 0, 0, 255]);
    const capturedPosterPng = makeSolidRgbaPng(4, 4, [200, 40, 80, 255]);
    const unpatchedMogrtBytes = makeSimpleMogrtZip([
      { name: "definition.json", data: Buffer.from('{"ok":true}') },
      { name: "thumb.png", data: oldThumbPng },
    ]);

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        callOrder.push("get_live_context");
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 8,
              name: "Lower Third",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 2,
            },
            projectPath,
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        callOrder.push(`capture_frame:${String(params.time)}`);
        await fs.writeFile(String(params.outputPath), capturedPosterPng);
        return JSON.stringify({
          ok: true,
          data: {
            width: 4,
            height: 4,
            time: Number(params.time ?? 0),
            compName: "Lower Third",
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "export_mogrt") {
        callOrder.push("export_mogrt");
        lastHostParams = params;
        if (failUnsupported) {
          return JSON.stringify({
            ok: false,
            error: {
              code: "ERR_HOST_EXECUTION",
              message: "After Effects host does not support comp.exportAsMotionGraphicsTemplate",
            },
          });
        }
        const tplName = typeof params.templateName === "string" ? params.templateName : null;
        const actualPath = tplName
          ? path.join(path.dirname(String(params.outputPath)), `${tplName}.mogrt`)
          : String(params.outputPath);
        if (!skipWriteOnOverwrite) {
          await fs.writeFile(actualPath, unpatchedMogrtBytes);
        }
        return JSON.stringify({
          ok: true,
          data: {
            compName: "Lower Third",
            templateName: tplName ?? "LowerThird",
            outputPath: actualPath,
            width: 1920,
            height: 1080,
            fps: 30,
            durationSec: 5,
            exported: true,
            warnings: [],
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({ evalScript, tempDir: dir });

    // 1. Unsaved project fails fast before invoking export_mogrt
    projectPath = null;
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        { format: "mogrt", outputPath: outPath, outputDir: outDir },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/unsaved/i),
    });
    expect(lastHostParams).toBeNull();

    // 2. Saved project captures poster frame BEFORE export_mogrt, patches thumb.png, and returns updated byteLength
    projectPath = savedProject;
    callOrder.length = 0;
    const essentialProps = [
      { layerIndex: 1, propertyPath: ["Text", "Source Text"], controllerName: "Headline" },
    ];
    const res = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.RENDER_OVERLAY,
      {
        format: "mogrt",
        outputPath: outPath,
        outputDir: outDir,
        templateName: "BrandedLowerThird",
        essentialProperties: essentialProps,
        posterTimeSec: 1.5,
      },
      mutateCtx,
    );

    const expectedActualPath = path.join(outDir, "BrandedLowerThird.mogrt");
    const patchedStat = await fs.stat(expectedActualPath);
    expect(callOrder).toEqual(["get_live_context", "capture_frame:1.5", "export_mogrt"]);
    expect(lastHostParams).toMatchObject({
      mode: "export_mogrt",
      templateName: "BrandedLowerThird",
      essentialProperties: [
        {
          layerIndex: 1,
          propertyPath: ["Text", "Source Text"],
          controllerName: "Headline",
          mediaReplacement: false,
        },
      ],
    });
    expect(res).toMatchObject({
      compName: "Lower Third",
      format: "mogrt",
      templateName: "BrandedLowerThird",
      posterPatched: true,
      outputPath: expectedActualPath,
      mimeType: "application/octet-stream",
      byteLength: patchedStat.size,
      width: 1920,
      height: 1080,
      fps: 30,
      outputModuleTemplate: null,
      usedFallbackFormat: false,
      usedSoftwareFallback: false,
      alphaVerified: null,
    });
    expect((res.warnings as string[]).some((w) => /not yet implemented/i.test(w))).toBe(false);
    const patchedDiskZip = await fs.readFile(expectedActualPath);
    const patchedThumb = extractZipEntry(patchedDiskZip, "thumb.png");
    expect(patchedThumb).toBeDefined();
    expect(patchedThumb!.readUInt32BE(16)).toBe(2);
    expect(patchedThumb!.readUInt32BE(20)).toBe(2);
    expect(patchedThumb!.equals(oldThumbPng)).toBe(false);

    // 3. Stale mtime on pre-existing file when host doesn't rewrite is rejected
    const staleDate = new Date(Date.now() - 10_000);
    await fs.utimes(expectedActualPath, staleDate, staleDate);
    skipWriteOnOverwrite = true;
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "mogrt",
          outputPath: outPath,
          outputDir: outDir,
          templateName: "BrandedLowerThird",
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/stale|not updated/i),
    });
    skipWriteOnOverwrite = false;

    failUnsupported = true;
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        { format: "mogrt", outputPath: path.join(outDir, "Second.mogrt"), outputDir: outDir },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringContaining("exportAsMotionGraphicsTemplate"),
    });
  });

  it("keeps exported .mogrt intact with posterPatched:false and warning when thumb.png is absent", async () => {
    const dir = await makeTempDir();
    const outDir = path.join(dir, "Mogrts");
    const outPath = path.join(outDir, "NoThumb.mogrt");
    const noThumbArchive = makeSimpleMogrtZip([
      { name: "definition.json", data: Buffer.from('{"noThumb":true}') },
    ]);
    const capturedPosterPng = makeSolidRgbaPng(4, 4, [10, 200, 30, 255]);

    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 8,
              name: "No Thumb Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath: path.join(dir, "Show.aep"),
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.CAPTURE_FRAME) {
        await fs.writeFile(String(params.outputPath), capturedPosterPng);
        return JSON.stringify({
          ok: true,
          data: { width: 4, height: 4, time: Number(params.time ?? 0), compName: "No Thumb Comp" },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "export_mogrt") {
        await fs.writeFile(String(params.outputPath), noThumbArchive);
        return JSON.stringify({
          ok: true,
          data: {
            compName: "No Thumb Comp",
            templateName: "NoThumb",
            outputPath: String(params.outputPath),
            width: 1920,
            height: 1080,
            fps: 30,
            durationSec: 5,
            exported: true,
            warnings: [],
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({ evalScript, tempDir: dir });
    const res = await adapter.execute<Record<string, unknown>, Record<string, unknown>>(
      AE_METHODS.RENDER_OVERLAY,
      {
        format: "mogrt",
        outputPath: outPath,
        outputDir: outDir,
        posterTimeSec: 12, // beyond duration -> clamped with warning
      },
      mutateCtx,
    );

    expect(res.posterPatched).toBe(false);
    expect(res.byteLength).toBe(noThumbArchive.byteLength);
    expect(await fs.readFile(outPath)).toEqual(noThumbArchive);
    const warnings = res.warnings as string[];
    expect(warnings.some((w) => /clamped/i.test(w))).toBe(true);
    expect(warnings.some((w) => /No thumb\.png/i.test(w))).toBe(true);
  });

  it("reconciles Untitled.mogrt fallback against existing <comp.name>.mogrt for overwrite:false, stale mtime, and mismatched error cleanup", async () => {
    const dir = await makeTempDir();
    const outDir = path.join(dir, "Mogrts");
    await fs.mkdir(outDir, { recursive: true });
    const untitledPath = path.join(outDir, "Untitled.mogrt");
    const compFallbackPath = path.join(outDir, "Lower Third.mogrt");
    const originalFallbackBytes = Buffer.from("existing-comp-fallback-mogrt");
    await fs.writeFile(compFallbackPath, originalFallbackBytes);
    const staleDate = new Date(Date.now() - 10_000);
    await fs.utimes(compFallbackPath, staleDate, staleDate);

    let hostExportCalls = 0;
    let hostReturnedPath = compFallbackPath;
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 8,
              name: "Lower Third",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 2,
            },
            projectPath: path.join(dir, "Show.aep"),
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 5,
            selectedLayers: [],
          },
        });
      }
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "export_mogrt") {
        hostExportCalls += 1;
        // Simulate host returning without rewriting the stale file
        return JSON.stringify({
          ok: true,
          data: {
            compName: "Lower Third",
            templateName: "Lower Third",
            outputPath: hostReturnedPath,
            width: 1920,
            height: 1080,
            fps: 30,
            durationSec: 5,
            exported: true,
            warnings: [],
          },
        });
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const adapter = new AeCepHostAdapter({ evalScript, tempDir: dir });

    // 1. overwrite: false rejects pre-invocation when <comp.name>.mogrt already exists
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        { format: "mogrt", outputPath: untitledPath, outputDir: outDir, overwrite: false },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    expect(hostExportCalls).toBe(0);
    expect(await fs.readFile(compFallbackPath)).toEqual(originalFallbackBytes);

    // 2. overwrite: true catches stale mtime on <comp.name>.mogrt and preserves existing bytes
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        { format: "mogrt", outputPath: untitledPath, outputDir: outDir, overwrite: true },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/stale|not updated/i),
    });
    expect(hostExportCalls).toBe(1);
    expect(await fs.readFile(compFallbackPath)).toEqual(originalFallbackBytes);

    // 3. Mismatched actualOutputPath from host with post-export error never deletes unrelated pre-existing file
    const emptyUnexpectedPath = path.join(outDir, "EmptyUnexpected.mogrt");
    await fs.writeFile(emptyUnexpectedPath, Buffer.alloc(0));
    hostReturnedPath = emptyUnexpectedPath;
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "mogrt",
          outputPath: path.join(outDir, "FreshTarget.mogrt"),
          outputDir: outDir,
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
    expect(await fs.readFile(emptyUnexpectedPath)).toEqual(Buffer.alloc(0));
  });

  it("enforces overwrite:false preservation, path containment (ERR_PERMISSION_DENIED), extension check, and saved .aep requirement", async () => {
    const dir = await makeTempDir();
    const safeDir = path.join(dir, "allowed");
    const outsideDir = path.join(dir, "outside");
    await fs.mkdir(safeDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const existingFile = path.join(safeDir, "existing.mov");
    const originalBytes = Buffer.from("do-not-overwrite-existing-mov");
    await fs.writeFile(existingFile, originalBytes);

    let projectPath: string | null = path.join(dir, "Saved.aep");
    const evalScript = vi.fn(async (script: string) => {
      const { method, params } = parseAeDispatchScript(script);
      if (method === AE_METHODS.RENDER_OVERLAY && params.mode === "preflight_render") {
        return JSON.stringify({
          ok: true,
          data: { compName: "Guarded Comp", missingFootage: [], rqCollisions: [] },
        });
      }
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveComp: true,
            comp: {
              id: 9,
              name: "Guarded Comp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 1,
            },
            projectPath,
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

    const aerenderRunner = vi.fn();
    const adapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner,
    });

    // 1. Path traversal escape -> ERR_PERMISSION_DENIED
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputDir: safeDir,
          outputPath: path.join(safeDir, "..", "outside", "escape.mov"),
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

    // 2. Wrong extension rejected -> ERR_INVALID_PARAMS
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: path.join(safeDir, "wrong.mp4"),
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "mogrt",
          outputPath: path.join(safeDir, "wrong.mov"),
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // 3. Relative path rejected -> ERR_INVALID_PARAMS
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        { format: "prores4444_alpha", outputPath: "relative/overlay.mov" },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // 4. overwrite: false preserves existing file and never invokes aerender
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: existingFile,
          outputDir: safeDir,
          overwrite: false,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    expect(await fs.readFile(existingFile)).toEqual(originalBytes);
    expect(aerenderRunner).not.toHaveBeenCalled();

    // 5. Unsaved .aep rejected for video overlay formats without touching existing file
    projectPath = null;
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: existingFile,
          outputDir: safeDir,
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringContaining("unsaved"),
    });
    expect(await fs.readFile(existingFile)).toEqual(originalBytes);
    expect(aerenderRunner).not.toHaveBeenCalled();

    // 6. Pre-invocation ERR_DEPENDENCY_MISSING preserves pre-existing file even when overwrite:true,
    // while mid-render failure cleans up newly created partial file
    projectPath = path.join(dir, "Saved.aep");
    const preInvokeAdapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner: async () => {
        throw new PulseError("ERR_DEPENDENCY_MISSING", "spawn aerender ENOENT");
      },
    });
    await expect(
      preInvokeAdapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: existingFile,
          outputDir: safeDir,
          outputModuleTemplate: "High Quality with Alpha",
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_DEPENDENCY_MISSING" });
    expect(await fs.readFile(existingFile)).toEqual(originalBytes);

    const partialNewFile = path.join(safeDir, "partial-new.mov");
    const midRenderFailAdapter = new AeCepHostAdapter({
      evalScript,
      tempDir: dir,
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner: async (opts) => {
        await fs.writeFile(opts.outputPath, Buffer.from("partial-corrupt-mov"));
        throw new PulseError("ERR_HOST_EXECUTION", "aerender crashed mid-frame");
      },
    });
    await expect(
      midRenderFailAdapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: partialNewFile,
          outputDir: safeDir,
          outputModuleTemplate: "High Quality with Alpha",
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
    await expect(fs.access(partialNewFile)).rejects.toThrow();
  });

  it("aborts executeRenderOverlay before spawning aerender with ERR_HOST_EXECUTION on missing footage or RQ collision and preserves pre-existing outputPath", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "existing-overlay.mov");
    const originalBytes = Buffer.from("keep-me-safe");
    await fs.writeFile(outFile, originalBytes);

    let preflightData: Record<string, unknown> = {
      compName: "Overlay Guard",
      missingFootage: [
        { layerName: "Logo Footage", itemName: "logo.png", path: "D:\\assets\\logo.png" },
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
              id: 41,
              name: "Overlay Guard",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 4,
              numLayers: 1,
            },
            projectPath: path.join(dir, "Guard.aep"),
            playheadSec: 0,
            timecode: "00:00:00:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 4,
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
      findAerenderImpl: async () => "/usr/bin/aerender",
      aerenderRunner,
    });

    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: outFile,
          outputDir: dir,
          outputModuleTemplate: "High Quality with Alpha",
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/missing footage.*Logo Footage/i),
    });
    expect(aerenderRunner).not.toHaveBeenCalled();
    expect(await fs.readFile(outFile)).toEqual(originalBytes);

    preflightData = {
      compName: "Overlay Guard",
      missingFootage: [],
      rqCollisions: [{ rqIndex: 2, status: 3015, outputModuleIndex: 1, outputPath: outFile }],
    };
    await expect(
      adapter.execute(
        AE_METHODS.RENDER_OVERLAY,
        {
          format: "prores4444_alpha",
          outputPath: outFile,
          outputDir: dir,
          outputModuleTemplate: "High Quality with Alpha",
          overwrite: true,
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringMatching(/Render Queue.*non-DONE/i),
    });
    expect(aerenderRunner).not.toHaveBeenCalled();
    expect(await fs.readFile(outFile)).toEqual(originalBytes);
  });
});
