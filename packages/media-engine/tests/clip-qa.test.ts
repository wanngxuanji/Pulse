import { EventEmitter } from "node:events";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureClipQaSummarySchema, PulseError } from "@pulse/protocol";
import {
  FfmpegRunner,
  MediaProber,
  VISUAL_QA_FILTERGRAPH,
  analyzeClipQa,
  analyzeVideoVisualQa,
  clearClipQaCache,
  parseVisualQaStderr,
  type SpawnFn,
} from "../src/index.js";

function makeFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  close: (code: number) => void;
  error: (err: NodeJS.ErrnoException) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: 6789,
    stdout,
    stderr,
    stdin: null,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => true,
  }) as unknown as ChildProcess;
  return {
    child,
    stdout,
    stderr,
    close: (code) => {
      stdout.end();
      stderr.end();
      (child as { exitCode: number | null }).exitCode = code;
      emitter.emit("close", code, null);
    },
    error: (err) => {
      emitter.emit("error", err);
    },
  };
}

interface MainFrameSpec {
  yavg: number;
  uavg: number;
  vavg: number;
  satmax: number;
}

function buildVisualQaStderr(opts: {
  mainFrames: MainFrameSpec[];
  diffYavgs: number[];
  blackEvents?: Array<{ start: number; end: number; duration: number }>;
  mainTag?: string;
  diffTag?: string;
}): string {
  const mainTag = opts.mainTag ?? "Parsed_metadata_4 @ 000001e3a2b1c040";
  const diffTag = opts.diffTag ?? "Parsed_metadata_7 @ 000001e3a2b1d800";
  const lines: string[] = [];

  for (const blk of opts.blackEvents ?? []) {
    lines.push(
      `[blackdetect @ 000001e3a2b19040] black_start:${blk.start} black_end:${blk.end} black_duration:${blk.duration}`,
    );
  }

  for (let i = 0; i < opts.mainFrames.length; i += 1) {
    const f = opts.mainFrames[i]!;
    lines.push(`[${mainTag}] frame:${i}    pts:${i * 1001}    pts_time:${(i / 30).toFixed(4)}`);
    lines.push(`[${mainTag}] lavfi.signalstats.YMIN=16`);
    lines.push(`[${mainTag}] lavfi.signalstats.YAVG=${f.yavg}`);
    lines.push(`[${mainTag}] lavfi.signalstats.UAVG=${f.uavg}`);
    lines.push(`[${mainTag}] lavfi.signalstats.VAVG=${f.vavg}`);
    lines.push(`[${mainTag}] lavfi.signalstats.SATMAX=${f.satmax}`);

    if (i > 0 && i - 1 < opts.diffYavgs.length) {
      const diffIdx = i - 1;
      lines.push(
        `[${diffTag}] frame:${diffIdx}    pts:${i * 1001}    pts_time:${(i / 30).toFixed(4)}`,
      );
      lines.push(`[${diffTag}] lavfi.signalstats.YAVG=${opts.diffYavgs[diffIdx]}`);
    }
  }

  // Emit any remaining diff frames if diffYavgs has extra entries
  for (let d = Math.max(0, opts.mainFrames.length - 1); d < opts.diffYavgs.length; d += 1) {
    lines.push(
      `[${diffTag}] frame:${d}    pts:${(d + 1) * 1001}    pts_time:${((d + 1) / 30).toFixed(4)}`,
    );
    lines.push(`[${diffTag}] lavfi.signalstats.YAVG=${opts.diffYavgs[d]}`);
  }

  return lines.join("\n");
}

function makeFfprobeOutput(opts: { hasAudio: boolean }): string {
  const streams: Array<Record<string, unknown>> = [
    {
      index: 0,
      codec_type: "video",
      codec_name: "h264",
      width: 1920,
      height: 1080,
      avg_frame_rate: "30/1",
      r_frame_rate: "30/1",
      time_base: "1/30000",
      pix_fmt: "yuv420p",
    },
  ];
  if (opts.hasAudio) {
    streams.push({
      index: 1,
      codec_type: "audio",
      codec_name: "aac",
      sample_rate: "48000",
      channels: 2,
    });
  }
  return JSON.stringify({
    streams,
    format: {
      duration: "2.000000",
      bit_rate: "5000000",
    },
  });
}

describe("parseVisualQaStderr", () => {
  it("reports healthy moving clip with zero warnings", () => {
    const stderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 118, uavg: 129, vavg: 127, satmax: 52 },
        { yavg: 122, uavg: 130, vavg: 126, satmax: 58 },
        { yavg: 125, uavg: 128, vavg: 128, satmax: 60 },
        { yavg: 120, uavg: 127, vavg: 129, satmax: 55 },
      ],
      diffYavgs: [4.2, 5.1, 3.8],
    });

    const metrics = parseVisualQaStderr(stderr);
    expect(metrics.hasBlackFrames).toBe(false);
    expect(metrics.blackFrameCount).toBe(0);
    expect(metrics.isFrozen).toBe(false);
    expect(metrics.frozenFrameRatio).toBe(0);
    expect(metrics.meanFrameDiff).toBeCloseTo((4.2 + 5.1 + 3.8) / 3, 3);
    expect(metrics.meanLuma).toBeCloseTo((118 + 122 + 125 + 120) / 4, 3);
    expect(metrics.maxSaturation).toBe(60);
    expect(metrics.isDarkCompWithChroma).toBe(false);
    expect(metrics.hasColorCast).toBe(false);
    expect(metrics.qaWarnings).toEqual([]);
  });

  it("detects frozen / slideshow clip when >= 90% of adjacent frame diffs fall below 0.35", () => {
    // 10 diff frames: 9 below 0.35 (90%) -> frozen
    const stderr = buildVisualQaStderr({
      mainFrames: Array.from({ length: 11 }, () => ({
        yavg: 128,
        uavg: 128,
        vavg: 128,
        satmax: 30,
      })),
      diffYavgs: [0.0, 0.05, 0.12, 0.0, 0.34, 0.01, 0.0, 0.2, 0.1, 4.5],
    });

    const metrics = parseVisualQaStderr(stderr);
    expect(metrics.isFrozen).toBe(true);
    expect(metrics.frozenFrameRatio).toBeCloseTo(0.9, 4);
    expect(metrics.meanFrameDiff).toBeCloseTo(0.532, 3);
    expect(metrics.qaWarnings.some((w) => /frozen|slideshow/i.test(w))).toBe(true);

    // 10 diff frames: 8 below 0.35 (80%) -> NOT frozen
    const notFrozenStderr = buildVisualQaStderr({
      mainFrames: Array.from({ length: 11 }, () => ({
        yavg: 128,
        uavg: 128,
        vavg: 128,
        satmax: 30,
      })),
      diffYavgs: [0.0, 0.05, 0.12, 0.0, 0.34, 0.01, 0.0, 0.2, 0.35, 4.5],
    });
    const notFrozen = parseVisualQaStderr(notFrozenStderr);
    expect(notFrozen.isFrozen).toBe(false);
    expect(notFrozen.frozenFrameRatio).toBeCloseTo(0.8, 4);
  });

  it("applies dark-comp chroma exception (YAVG < 90 && SATMAX >= 25) without false darkness or color-cast warnings", () => {
    const stderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 18, uavg: 145, vavg: 118, satmax: 88 },
        { yavg: 20, uavg: 148, vavg: 116, satmax: 92 },
        { yavg: 19, uavg: 144, vavg: 120, satmax: 85 },
        { yavg: 21, uavg: 146, vavg: 117, satmax: 90 },
      ],
      diffYavgs: [2.4, 3.1, 2.8],
    });

    const metrics = parseVisualQaStderr(stderr);
    expect(metrics.meanLuma).toBeCloseTo(19.5, 2);
    expect(metrics.maxSaturation).toBe(92);
    expect(metrics.isDarkCompWithChroma).toBe(true);
    expect(metrics.hasColorCast).toBe(false);
    expect(metrics.qaWarnings).toEqual([]);
  });

  it("flags genuinely dark monochrome / dead-black comp without chroma", () => {
    const stderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 12, uavg: 128, vavg: 128, satmax: 4 },
        { yavg: 13, uavg: 128, vavg: 128, satmax: 5 },
        { yavg: 12, uavg: 128, vavg: 128, satmax: 4 },
      ],
      diffYavgs: [1.5, 1.2],
      blackEvents: [{ start: 0, end: 0.5, duration: 0.5 }],
    });

    const metrics = parseVisualQaStderr(stderr);
    expect(metrics.hasBlackFrames).toBe(true);
    expect(metrics.blackFrameCount).toBe(1);
    expect(metrics.isDarkCompWithChroma).toBe(false);
    expect(metrics.qaWarnings.some((w) => /black/i.test(w))).toBe(true);
    expect(metrics.qaWarnings.some((w) => /dark|underexposed/i.test(w))).toBe(true);
  });

  it("detects severe color cast on mid/bright footage while shadow floor max(avg, 64) protects dark footage", () => {
    // Dark footage (YAVG = 10) with noticeable U shift (155) -> shadow floor keeps R/G/B >= 64 -> NO false cast
    const darkShiftedStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 10, uavg: 155, vavg: 128, satmax: 35 },
        { yavg: 10, uavg: 155, vavg: 128, satmax: 35 },
        { yavg: 10, uavg: 155, vavg: 128, satmax: 35 },
      ],
      diffYavgs: [2.0, 2.0],
    });
    const darkMetrics = parseVisualQaStderr(darkShiftedStderr);
    expect(darkMetrics.hasColorCast).toBe(false);
    expect(darkMetrics.isDarkCompWithChroma).toBe(true);
    expect(darkMetrics.qaWarnings).toEqual([]);

    // Mid/bright footage with severe green tint (YAVG = 130, UAVG = 90, VAVG = 90) -> HAS color cast
    const severeCastStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 130, uavg: 90, vavg: 90, satmax: 70 },
        { yavg: 132, uavg: 88, vavg: 92, satmax: 72 },
        { yavg: 128, uavg: 91, vavg: 89, satmax: 68 },
      ],
      diffYavgs: [3.2, 2.9],
    });
    const castMetrics = parseVisualQaStderr(severeCastStderr);
    expect(castMetrics.hasColorCast).toBe(true);
    expect(castMetrics.qaWarnings.some((w) => /color cast/i.test(w))).toBe(true);
  });

  it("handles single-frame clip (0 diff frames), 2-frame clip (1 diff frame), and empty stderr gracefully", () => {
    const singleFrame = parseVisualQaStderr(
      buildVisualQaStderr({
        mainFrames: [{ yavg: 110, uavg: 128, vavg: 128, satmax: 20 }],
        diffYavgs: [],
      }),
    );
    expect(singleFrame.meanLuma).toBe(110);
    expect(singleFrame.maxSaturation).toBe(20);
    expect(singleFrame.meanFrameDiff).toBeNull();
    expect(singleFrame.frozenFrameRatio).toBeNull();
    expect(singleFrame.isFrozen).toBe(false);

    const twoFrame = parseVisualQaStderr(
      buildVisualQaStderr({
        mainFrames: [
          { yavg: 110, uavg: 128, vavg: 128, satmax: 20 },
          { yavg: 110, uavg: 128, vavg: 128, satmax: 20 },
        ],
        diffYavgs: [0.0],
      }),
    );
    expect(twoFrame.meanFrameDiff).toBe(0);
    expect(twoFrame.frozenFrameRatio).toBeNull();
    expect(twoFrame.isFrozen).toBe(false);

    const empty = parseVisualQaStderr("");
    expect(empty).toEqual({
      hasBlackFrames: false,
      blackFrameCount: 0,
      isFrozen: false,
      frozenFrameRatio: null,
      meanFrameDiff: null,
      meanLuma: null,
      maxSaturation: null,
      isDarkCompWithChroma: false,
      hasColorCast: false,
      qaWarnings: [],
    });

    const washedOut = parseVisualQaStderr(
      buildVisualQaStderr({
        mainFrames: [
          { yavg: 248, uavg: 128, vavg: 128, satmax: 8 },
          { yavg: 249, uavg: 128, vavg: 128, satmax: 8 },
          { yavg: 247, uavg: 128, vavg: 128, satmax: 8 },
        ],
        diffYavgs: [1.2, 1.4],
      }),
    );
    expect(washedOut.meanLuma).toBeCloseTo(248, 2);
    expect(washedOut.qaWarnings.some((w) => /washed out|overexposed/i.test(w))).toBe(true);
  });
});

describe("analyzeVideoVisualQa & analyzeClipQa (single-pass + stat-keyed LRU cache)", () => {
  let tempDir: string;
  let clipPath: string;

  beforeEach(async () => {
    clearClipQaCache();
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-clip-qa-"));
    clipPath = path.join(tempDir, "preview.mp4");
    await writeFile(clipPath, Buffer.alloc(1024, 0x42));
  });

  afterEach(async () => {
    clearClipQaCache();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("runs a single FFmpeg pass for blackdetect + signalstats + tblend and caches by (path, size, mtimeMs)", async () => {
    const invocations: Array<{
      command: string;
      args: readonly string[];
      options: SpawnOptions;
    }> = [];

    const healthyStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 120, uavg: 128, vavg: 128, satmax: 45 },
        { yavg: 124, uavg: 129, vavg: 127, satmax: 48 },
        { yavg: 121, uavg: 128, vavg: 128, satmax: 44 },
      ],
      diffYavgs: [5.0, 4.5],
    });

    const spawnImpl: SpawnFn = vi.fn((command, args, options) => {
      invocations.push({ command, args, options });
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.stderr.write(healthyStderr);
        fake.close(0);
      });
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });

    // 1. First call: single FFmpeg decode pass
    const first = await analyzeVideoVisualQa(runner, clipPath);
    expect(invocations).toHaveLength(1);
    const call = invocations[0]!;
    expect(call.options.shell).toBe(false);
    expect(call.args).toContain("-protocol_whitelist");
    expect(call.args).toContain("file,pipe");
    expect(call.args).toContain("-filter_complex");
    expect(call.args).toContain(VISUAL_QA_FILTERGRAPH);
    expect(call.args).toContain("-an");
    expect(first.isFrozen).toBe(false);
    expect(first.meanLuma).toBeCloseTo((120 + 124 + 121) / 3, 2);

    // 2. Second call on unchanged file: 0 FFmpeg spawns (cache hit)
    const second = await analyzeVideoVisualQa(runner, clipPath);
    expect(invocations).toHaveLength(1);
    expect(second).toEqual(first);

    // Mutating returned warnings does not corrupt cached entry
    second.qaWarnings.push("caller-mutated");
    const third = await analyzeVideoVisualQa(runner, clipPath);
    expect(invocations).toHaveLength(1);
    expect(third.qaWarnings).toEqual([]);

    // 3. Changing file size invalidates cache -> re-runs FFmpeg
    await writeFile(clipPath, Buffer.alloc(2048, 0x55));
    await analyzeVideoVisualQa(runner, clipPath);
    expect(invocations).toHaveLength(2);

    // 4. Changing mtimeMs (with same size) invalidates cache -> re-runs FFmpeg
    const futureSec = Math.floor(Date.now() / 1000) + 120;
    await utimes(clipPath, futureSec, futureSec);
    await analyzeVideoVisualQa(runner, clipPath);
    expect(invocations).toHaveLength(3);
  });

  it("analyzeClipQa combines visual QA + audio loudness, validates schema, and caches repeated calls", async () => {
    const commands: string[] = [];
    const frozenStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 125, uavg: 128, vavg: 128, satmax: 40 },
        { yavg: 125, uavg: 128, vavg: 128, satmax: 40 },
        { yavg: 125, uavg: 128, vavg: 128, satmax: 40 },
      ],
      diffYavgs: [0.02, 0.01],
    });

    const spawnImpl: SpawnFn = vi.fn((command, args) => {
      commands.push(
        `${command}:${args.includes("-filter_complex") ? "visual" : args.includes("-af") ? "loudness" : "probe"}`,
      );
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeFfprobeOutput({ hasAudio: true }));
          fake.close(0);
          return;
        }
        if (args.includes("-filter_complex")) {
          fake.stderr.write(frozenStderr);
          fake.close(0);
          return;
        }
        if (args.includes("-af")) {
          fake.stderr.write(
            JSON.stringify({
              input_i: "-12.5",
              input_tp: "-0.3",
              input_lra: "5.4",
            }),
          );
          fake.close(0);
          return;
        }
        fake.close(1);
      });
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);

    const qa = await analyzeClipQa(runner, prober, clipPath);
    expect(() => CaptureClipQaSummarySchema.parse(qa)).not.toThrow();
    expect(commands).toEqual(["ffmpeg:visual", "ffprobe:probe", "ffmpeg:loudness"]);
    expect(qa.isFrozen).toBe(true);
    expect(qa.frozenFrameRatio).toBe(1);
    expect(qa.isClipping).toBe(true);
    expect(qa.integratedLufs).toBe(-12.5);
    expect(qa.truePeakDbtp).toBe(-0.3);
    expect(qa.qaWarnings?.some((w) => /frozen|slideshow/i.test(w))).toBe(true);
    expect(qa.qaWarnings?.some((w) => /clipping|true peak/i.test(w))).toBe(true);

    // Repeated call hits cache -> 0 additional spawns
    const qaCached = await analyzeClipQa(runner, prober, clipPath);
    expect(commands).toHaveLength(3);
    expect(qaCached).toEqual(qa);
  });

  it("keeps loudness fields null on video-only/silent previews and rethrows ERR_DEPENDENCY_MISSING", async () => {
    const healthyStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 120, uavg: 128, vavg: 128, satmax: 30 },
        { yavg: 124, uavg: 128, vavg: 128, satmax: 32 },
        { yavg: 128, uavg: 128, vavg: 128, satmax: 35 },
      ],
      diffYavgs: [4.0, 4.2],
    });

    const videoOnlySpawn: SpawnFn = vi.fn((command, args) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeFfprobeOutput({ hasAudio: false }));
          fake.close(0);
          return;
        }
        if (args.includes("-filter_complex")) {
          fake.stderr.write(healthyStderr);
          fake.close(0);
          return;
        }
        fake.close(1);
      });
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl: videoOnlySpawn });
    const prober = new MediaProber(runner);
    const qa = await analyzeClipQa(runner, prober, clipPath);
    expect(qa.isClipping).toBeNull();
    expect(qa.integratedLufs).toBeNull();
    expect(qa.truePeakDbtp).toBeNull();
    expect(qa.isFrozen).toBe(false);
    expect(qa.meanLuma).toBeCloseTo(124, 2);

    // Missing binary rethrows ERR_DEPENDENCY_MISSING cleanly
    clearClipQaCache();
    const missingBinSpawn: SpawnFn = vi.fn(() => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        const err = Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
        fake.error(err);
      });
      return fake.child;
    });
    const missingRunner = new FfmpegRunner({ spawnImpl: missingBinSpawn });
    const missingProber = new MediaProber(missingRunner);
    await expect(analyzeClipQa(missingRunner, missingProber, clipPath)).rejects.toThrow(PulseError);
    await expect(analyzeClipQa(missingRunner, missingProber, clipPath)).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
    });

    // Missing ffprobe during loudness step also rethrows ERR_DEPENDENCY_MISSING cleanly
    clearClipQaCache();
    const missingProbeSpawn: SpawnFn = vi.fn((command) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          const err = Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" });
          fake.error(err);
          return;
        }
        fake.stderr.write(healthyStderr);
        fake.close(0);
      });
      return fake.child;
    });
    const probeMissingRunner = new FfmpegRunner({ spawnImpl: missingProbeSpawn });
    const probeMissingProber = new MediaProber(probeMissingRunner);
    await expect(
      analyzeClipQa(probeMissingRunner, probeMissingProber, clipPath),
    ).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
    });

    // Empty filePath fails fast with ERR_INVALID_PARAMS
    await expect(analyzeVideoVisualQa(runner, "   ")).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
    await expect(analyzeClipQa(runner, prober, "")).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
  });

  it("evicts oldest cache entries when exceeding 64 cached files (bounded LRU)", async () => {
    let ffmpegCalls = 0;
    const healthyStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 120, uavg: 128, vavg: 128, satmax: 30 },
        { yavg: 122, uavg: 128, vavg: 128, satmax: 30 },
        { yavg: 124, uavg: 128, vavg: 128, satmax: 30 },
      ],
      diffYavgs: [2.0, 2.0],
    });
    const spawnImpl: SpawnFn = vi.fn(() => {
      ffmpegCalls += 1;
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.stderr.write(healthyStderr);
        fake.close(0);
      });
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });
    const filePaths = Array.from({ length: 65 }, (_, i) => path.join(tempDir, `clip-${i}.mp4`));
    await Promise.all(filePaths.map((p, i) => writeFile(p, Buffer.alloc(16 + i, 0x11))));
    for (const p of filePaths) {
      await analyzeVideoVisualQa(runner, p);
    }
    expect(ffmpegCalls).toBe(65);

    // Most recent file (index 64) should still be cached -> 0 spawns
    await analyzeVideoVisualQa(runner, filePaths[64]!);
    expect(ffmpegCalls).toBe(65);

    // Oldest file (index 0) was evicted -> re-spawns FFmpeg
    await analyzeVideoVisualQa(runner, filePaths[0]!);
    expect(ffmpegCalls).toBe(66);
  }, 15_000);

  it("does not poison clipQaCache on transient ERR_TIMEOUT from analyzeLoudness and retries on the next call", async () => {
    const healthyStderr = buildVisualQaStderr({
      mainFrames: [
        { yavg: 120, uavg: 128, vavg: 128, satmax: 35 },
        { yavg: 124, uavg: 128, vavg: 128, satmax: 38 },
        { yavg: 128, uavg: 128, vavg: 128, satmax: 40 },
      ],
      diffYavgs: [4.0, 4.2],
    });

    let visualCalls = 0;
    let loudnessCalls = 0;

    const spawnImpl: SpawnFn = vi.fn((command, args) => {
      const fake = makeFakeChild();
      if (command === "ffprobe") {
        queueMicrotask(() => {
          fake.stdout.write(makeFfprobeOutput({ hasAudio: true }));
          fake.close(0);
        });
        return fake.child;
      }
      if (args.includes("-filter_complex")) {
        visualCalls += 1;
        queueMicrotask(() => {
          fake.stderr.write(healthyStderr);
          fake.close(0);
        });
        return fake.child;
      }
      if (args.includes("-af")) {
        loudnessCalls += 1;
        if (loudnessCalls === 1) {
          // Hang first loudness call so defaultTimeoutMs triggers ERR_TIMEOUT
          return fake.child;
        }
        queueMicrotask(() => {
          fake.stderr.write(
            JSON.stringify({
              input_i: "-14.2",
              input_tp: "-1.5",
              input_lra: "6.0",
            }),
          );
          fake.close(0);
        });
        return fake.child;
      }
      queueMicrotask(() => fake.close(1));
      return fake.child;
    });

    const runner = new FfmpegRunner({
      spawnImpl,
      killTreeImpl: () => {},
      defaultTimeoutMs: 25,
    });
    const prober = new MediaProber(runner);

    // 1. First call: visual succeeds and caches in visualQaCache, loudness hits transient ERR_TIMEOUT
    const first = await analyzeClipQa(runner, prober, clipPath);
    expect(first.integratedLufs).toBeNull();
    expect(first.truePeakDbtp).toBeNull();
    expect(first.isClipping).toBeNull();
    expect(visualCalls).toBe(1);
    expect(loudnessCalls).toBe(1);

    // 2. Second call: clipQaCache was NOT poisoned -> retries loudness while reusing visualQaCache
    const second = await analyzeClipQa(runner, prober, clipPath);
    expect(second.integratedLufs).toBe(-14.2);
    expect(second.truePeakDbtp).toBe(-1.5);
    expect(second.isClipping).toBe(false);
    expect(visualCalls).toBe(1);
    expect(loudnessCalls).toBe(2);

    // 3. Third call: valid combined summary is now cached -> 0 additional visual or loudness spawns
    const third = await analyzeClipQa(runner, prober, clipPath);
    expect(third).toEqual(second);
    expect(visualCalls).toBe(1);
    expect(loudnessCalls).toBe(2);
  });
});
