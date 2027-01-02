import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PulseError } from "@pulse/protocol";
import {
  DEFAULT_MAX_BATCH_CAPTURE_BYTES,
  DEFAULT_MAX_FRAME_CAPTURE_BYTES,
  FfmpegRunner,
  MAX_BATCH_CAPTURE_FRAMES,
  captureKeyframesBatch,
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
    pid: 7777,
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

function extractOutputPngArgs(args: readonly string[]): string[] {
  return args.filter((a) => a.toLowerCase().endsWith(".png"));
}

describe("captureKeyframesBatch", () => {
  let tempDir: string;
  let outputDir: string;
  let sourcePath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-batch-capture-"));
    outputDir = path.join(tempDir, "frames");
    sourcePath = path.join(tempDir, "sample.mp4");
    await writeFile(sourcePath, Buffer.alloc(256, 0x11));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("exports expected default byte caps and frame count limits", () => {
    expect(DEFAULT_MAX_BATCH_CAPTURE_BYTES).toBe(12 * 1024 * 1024);
    expect(DEFAULT_MAX_FRAME_CAPTURE_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_BATCH_CAPTURE_FRAMES).toBe(32);
  });

  it("captures multiple keyframes in a single multi--ss FFmpeg invocation and returns ordered entries with exact totalBytes", async () => {
    const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
    const sizes = [120, 240, 360];

    const spawnImpl: SpawnFn = vi.fn((command, args, options) => {
      calls.push({ command, args, options });
      const fake = makeFakeChild();
      void (async () => {
        const outputs = extractOutputPngArgs(args);
        for (let i = 0; i < outputs.length; i += 1) {
          await writeFile(outputs[i]!, Buffer.alloc(sizes[i]!, 0x89));
        }
        fake.close(0);
      })();
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });
    const result = await captureKeyframesBatch(runner, sourcePath, [0.5, 2.25, 5], {
      outputDir,
      filenamePrefix: "shot",
      scaleWidth: 640,
    });

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.options.shell).toBe(false);
    expect(call.args).toContain("-protocol_whitelist");
    expect(call.args).toContain("file,pipe");

    // Verify repeated -ss <t> -i <file> input pairs
    const ssIndices = call.args
      .map((arg, idx) => (arg === "-ss" ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(ssIndices).toHaveLength(3);
    expect(call.args[ssIndices[0]! + 1]).toBe("0.5");
    expect(call.args[ssIndices[0]! + 2]).toBe("-i");
    expect(call.args[ssIndices[0]! + 3]).toBe(sourcePath);
    expect(call.args[ssIndices[1]! + 1]).toBe("2.25");
    expect(call.args[ssIndices[2]! + 1]).toBe("5");

    // Verify -map <i>:v:0 -frames:v 1 -vf scale=640:-2 per output
    expect(call.args).toContain("0:v:0");
    expect(call.args).toContain("1:v:0");
    expect(call.args).toContain("2:v:0");
    expect(call.args.filter((a) => a === "-frames:v")).toHaveLength(3);
    expect(call.args.filter((a) => a === "scale=640:-2")).toHaveLength(3);

    expect(result.filePath).toBe(sourcePath);
    expect(result.usedFallback).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.totalBytes).toBe(120 + 240 + 360);
    expect(result.frames).toHaveLength(3);
    expect(result.frames.map((f) => f.index)).toEqual([0, 1, 2]);
    expect(result.frames.map((f) => f.timeSec)).toEqual([0.5, 2.25, 5]);
    expect(result.frames.map((f) => f.byteLength)).toEqual([120, 240, 360]);
    for (const frame of result.frames) {
      expect(path.dirname(frame.filePath)).toBe(path.resolve(outputDir));
      expect(path.basename(frame.filePath)).toMatch(/^shot_\d+\.png$/);
    }
  });

  it("runs per-frame fallback ONLY for missing or empty frames when single-call batch leaves a gap", async () => {
    const calls: (readonly string[])[] = [];

    const spawnImpl: SpawnFn = vi.fn((_command, args) => {
      calls.push(args);
      const fake = makeFakeChild();
      void (async () => {
        const outputs = extractOutputPngArgs(args);
        if (calls.length === 1) {
          // Batch call writes frame 0 and frame 2, writes 0 bytes for frame 1
          await writeFile(outputs[0]!, Buffer.alloc(100, 0xaa));
          await writeFile(outputs[1]!, Buffer.alloc(0));
          await writeFile(outputs[2]!, Buffer.alloc(300, 0xcc));
          fake.close(0);
        } else {
          // Fallback call for frame 1 only
          await writeFile(outputs[0]!, Buffer.alloc(200, 0xbb));
          fake.close(0);
        }
      })();
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });
    const result = await captureKeyframesBatch(runner, sourcePath, [1, 3.5, 7], { outputDir });

    expect(calls).toHaveLength(2);
    // Fallback call targets only timestamp 3.5 without multi-input -map
    expect(calls[1]).toContain("-ss");
    expect(calls[1]![calls[1]!.indexOf("-ss") + 1]).toBe("3.5");
    expect(calls[1]).toContain("-frames:v");
    expect(calls[1]).not.toContain("-map");

    expect(result.usedFallback).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.totalBytes).toBe(600);
    expect(result.frames.map((f) => f.byteLength)).toEqual([100, 200, 300]);
  });

  it("falls back to per-frame capture when single-call batch exits non-zero, and cleans up if fallback also fails", async () => {
    let failFallback = false;
    const calls: (readonly string[])[] = [];

    const spawnImpl: SpawnFn = vi.fn((_command, args) => {
      calls.push(args);
      const fake = makeFakeChild();
      void (async () => {
        await Promise.resolve();
        const outputs = extractOutputPngArgs(args);
        if (outputs.length > 1) {
          // Single-call batch fails
          fake.stderr.write("batch filter error");
          fake.close(1);
          return;
        }
        if (failFallback && path.basename(outputs[0]!).includes("001")) {
          fake.stderr.write("decode failed on frame 1");
          fake.close(1);
          return;
        }
        await writeFile(outputs[0]!, Buffer.alloc(150, 0x55));
        fake.close(0);
      })();
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });
    const recovered = await captureKeyframesBatch(runner, sourcePath, [0, 2], { outputDir });
    expect(calls).toHaveLength(3); // 1 failed batch + 2 fallback calls
    expect(recovered.usedFallback).toBe(true);
    expect(recovered.warnings.length).toBeGreaterThan(0);
    expect(recovered.totalBytes).toBe(300);

    // Now fail fallback on frame 1 -> must clean up frame 0 and throw ERR_HOST_EXECUTION
    const failDir = path.join(tempDir, "fail-fallback");
    failFallback = true;
    await expect(
      captureKeyframesBatch(runner, sourcePath, [0, 2], { outputDir: failDir }),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });

    const remaining = await readdir(failDir);
    expect(remaining).toEqual([]);

    // Also fail-closed and clean up if fallback exits 0 but writes a 0-byte file
    const emptyFallbackDir = path.join(tempDir, "empty-fallback");
    const emptyFallbackSpawn: SpawnFn = vi.fn((_command, args) => {
      const fake = makeFakeChild();
      void (async () => {
        await Promise.resolve();
        const outputs = extractOutputPngArgs(args);
        if (outputs.length > 1) {
          await writeFile(outputs[0]!, Buffer.alloc(128, 0x33));
          fake.close(0);
        } else {
          await writeFile(outputs[0]!, Buffer.alloc(0));
          fake.close(0);
        }
      })();
      return fake.child;
    });
    const emptyFallbackRunner = new FfmpegRunner({ spawnImpl: emptyFallbackSpawn });
    await expect(
      captureKeyframesBatch(emptyFallbackRunner, sourcePath, [0, 2], {
        outputDir: emptyFallbackDir,
      }),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });
    expect(await readdir(emptyFallbackDir)).toEqual([]);
  });

  it("discards untrusted partial files from a non-zero batch exit and re-captures every frame via fallback", async () => {
    const calls: (readonly string[])[] = [];
    const corruptPayload = Buffer.from("truncated-png-bytes");
    const cleanFrame0 = Buffer.alloc(180, 0x1a);
    const cleanFrame1 = Buffer.alloc(220, 0x2b);

    const spawnImpl: SpawnFn = vi.fn((_command, args) => {
      calls.push(args);
      const fake = makeFakeChild();
      void (async () => {
        await Promise.resolve();
        const outputs = extractOutputPngArgs(args);
        if (outputs.length > 1) {
          // Batch invocation writes non-empty partial/truncated files before failing non-zero
          await writeFile(outputs[0]!, corruptPayload);
          await writeFile(outputs[1]!, corruptPayload);
          fake.stderr.write("error writing PNG stream");
          fake.close(1);
          return;
        }
        const payload = path.basename(outputs[0]!).includes("000") ? cleanFrame0 : cleanFrame1;
        await writeFile(outputs[0]!, payload);
        fake.close(0);
      })();
      return fake.child;
    });

    const runner = new FfmpegRunner({ spawnImpl });
    const result = await captureKeyframesBatch(runner, sourcePath, [0.5, 2.0], { outputDir });

    // Must run 1 failed batch + 2 per-frame fallback calls (not trust the truncated batch files)
    expect(calls).toHaveLength(3);
    expect(result.usedFallback).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.frames.map((f) => f.byteLength)).toEqual([180, 220]);
    expect(result.totalBytes).toBe(400);
    expect(await readFile(result.frames[0]!.filePath)).toEqual(cleanFrame0);
    expect(await readFile(result.frames[1]!.filePath)).toEqual(cleanFrame1);
  });

  it("enforces maxFrameBytes and maxTotalBytes caps and deletes all batch files on violation", async () => {
    const spawnImpl: SpawnFn = vi.fn((_command, args) => {
      const fake = makeFakeChild();
      void (async () => {
        const outputs = extractOutputPngArgs(args);
        for (const out of outputs) {
          await writeFile(out, Buffer.alloc(1000, 0x77));
        }
        fake.close(0);
      })();
      return fake.child;
    });
    const runner = new FfmpegRunner({ spawnImpl });

    // Single frame cap exceeded (1000 > 500)
    const frameCapDir = path.join(tempDir, "frame-cap");
    let frameErr: unknown;
    try {
      await captureKeyframesBatch(runner, sourcePath, [0, 1], {
        outputDir: frameCapDir,
        maxFrameBytes: 500,
        maxTotalBytes: 5000,
      });
    } catch (err) {
      frameErr = err;
    }
    expect(frameErr).toBeInstanceOf(PulseError);
    expect((frameErr as PulseError).code).toBe("ERR_HOST_EXECUTION");
    expect((frameErr as PulseError).details).toMatchObject({
      maxFrameBytes: 500,
      maxTotalBytes: 5000,
    });
    expect(await readdir(frameCapDir)).toEqual([]);

    // Total batch cap exceeded (3 * 1000 = 3000 > 2500, while each frame <= 1500)
    const totalCapDir = path.join(tempDir, "total-cap");
    let totalErr: unknown;
    try {
      await captureKeyframesBatch(runner, sourcePath, [0, 1, 2], {
        outputDir: totalCapDir,
        maxFrameBytes: 1500,
        maxTotalBytes: 2500,
      });
    } catch (err) {
      totalErr = err;
    }
    expect(totalErr).toBeInstanceOf(PulseError);
    expect((totalErr as PulseError).code).toBe("ERR_HOST_EXECUTION");
    expect((totalErr as PulseError).details).toMatchObject({
      totalBytes: 3000,
      maxTotalBytes: 2500,
      maxFrameBytes: 1500,
    });
    expect(await readdir(totalCapDir)).toEqual([]);
  });

  it("rethrows ERR_DEPENDENCY_MISSING and ERR_TIMEOUT immediately without entering fallback loop", async () => {
    let missingCalls = 0;
    const missingSpawn: SpawnFn = vi.fn(() => {
      missingCalls += 1;
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.error(Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" }));
      });
      return fake.child;
    });
    const missingRunner = new FfmpegRunner({ spawnImpl: missingSpawn });
    await expect(
      captureKeyframesBatch(missingRunner, sourcePath, [0, 1, 2], { outputDir }),
    ).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
    });
    expect(missingCalls).toBe(1);

    // Timeout via pre-aborted signal -> 0 spawns or immediate ERR_TIMEOUT, no fallback loop
    let timeoutCalls = 0;
    const slowSpawn: SpawnFn = vi.fn(() => {
      timeoutCalls += 1;
      const fake = makeFakeChild();
      return fake.child;
    });
    const slowRunner = new FfmpegRunner({
      spawnImpl: slowSpawn,
      killTreeImpl: () => {},
    });
    await expect(
      captureKeyframesBatch(slowRunner, sourcePath, [0, 1], {
        outputDir,
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({
      code: "ERR_TIMEOUT",
    });
    expect(timeoutCalls).toBe(1);
  });

  it("treats aborted AbortSignal as non-retryable and never spawns per-frame fallback processes", async () => {
    // Case 1: signal aborts just as batch FFmpeg exits non-zero (race with ERR_HOST_EXECUTION)
    const abortCtrl1 = new AbortController();
    let calls1 = 0;
    const raceFailDir = path.join(tempDir, "abort-race-fail");
    const spawnRaceFail: SpawnFn = vi.fn((_command, args) => {
      calls1 += 1;
      const fake = makeFakeChild();
      void (async () => {
        const outputs = extractOutputPngArgs(args);
        if (outputs[0]) {
          await writeFile(outputs[0], Buffer.alloc(64, 0xaa));
        }
        fake.close(1);
        abortCtrl1.abort();
      })();
      return fake.child;
    });

    const runner1 = new FfmpegRunner({ spawnImpl: spawnRaceFail, killTreeImpl: () => {} });
    await expect(
      captureKeyframesBatch(runner1, sourcePath, [0, 1], {
        outputDir: raceFailDir,
        signal: abortCtrl1.signal,
      }),
    ).rejects.toBeInstanceOf(PulseError);
    expect(calls1).toBe(1);
    expect(await readdir(raceFailDir)).toEqual([]);

    // Case 2: signal aborts after batch FFmpeg exits 0 with a missing frame (before fallback loop)
    const abortCtrl2 = new AbortController();
    let calls2 = 0;
    const raceMissingDir = path.join(tempDir, "abort-race-missing");
    const spawnRaceMissing: SpawnFn = vi.fn((_command, args) => {
      calls2 += 1;
      const fake = makeFakeChild();
      void (async () => {
        const outputs = extractOutputPngArgs(args);
        if (outputs[0]) {
          await writeFile(outputs[0], Buffer.alloc(64, 0xbb));
        }
        // Leave outputs[1] missing, then abort signal right as batch completes
        fake.close(0);
        abortCtrl2.abort();
      })();
      return fake.child;
    });

    const runner2 = new FfmpegRunner({ spawnImpl: spawnRaceMissing, killTreeImpl: () => {} });
    await expect(
      captureKeyframesBatch(runner2, sourcePath, [0, 1], {
        outputDir: raceMissingDir,
        signal: abortCtrl2.signal,
      }),
    ).rejects.toMatchObject({ code: "ERR_TIMEOUT" });
    expect(calls2).toBe(1);
    expect(await readdir(raceMissingDir)).toEqual([]);
  });

  it("rejects invalid inputs fail-closed with zero FFmpeg calls and sanitizes filenamePrefix", async () => {
    const spawnImpl = vi.fn<SpawnFn>(() => {
      throw new Error("should not spawn");
    });
    const runner = new FfmpegRunner({ spawnImpl });

    await expect(
      captureKeyframesBatch(runner, sourcePath, [], { outputDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [-0.1], { outputDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [Number.NaN], { outputDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(
        runner,
        sourcePath,
        Array.from({ length: MAX_BATCH_CAPTURE_FRAMES + 1 }, (_, i) => i),
        { outputDir },
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, "bad\0path.mp4", [0], { outputDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [0], { outputDir: "   " }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [0], { outputDir: "bad\0dir" }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [0], { outputDir, scaleWidth: 0 }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [0], { outputDir, maxTotalBytes: 0 }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    await expect(
      captureKeyframesBatch(runner, sourcePath, [0], { outputDir, maxFrameBytes: -5 }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    expect(spawnImpl).not.toHaveBeenCalled();

    // Verify filenamePrefix sanitization prevents path traversal
    const sanitizedSpawn: SpawnFn = vi.fn((_command, args) => {
      const fake = makeFakeChild();
      void (async () => {
        for (const out of extractOutputPngArgs(args)) {
          await writeFile(out, Buffer.alloc(64, 0x42));
        }
        fake.close(0);
      })();
      return fake.child;
    });
    const sanitizedRunner = new FfmpegRunner({ spawnImpl: sanitizedSpawn });
    const res = await captureKeyframesBatch(sanitizedRunner, sourcePath, [0], {
      outputDir,
      filenamePrefix: "../../evil:prefix",
    });
    expect(path.dirname(res.frames[0]!.filePath)).toBe(path.resolve(outputDir));
    expect(path.basename(res.frames[0]!.filePath)).toMatch(/^[A-Za-z0-9_-]+_000\.png$/);
  });
});
