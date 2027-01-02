import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PulseError } from "@pulse/protocol";
import {
  FfmpegRunner,
  MediaProber,
  analyzeLoudness,
  assertValidAudioMixInputs,
  preflightAudioStream,
  validateAudioMixInputs,
  type AudioMixTrackInput,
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
    pid: 4444,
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

function makeProbeJson(opts: { hasAudio: boolean; hasVideo?: boolean }): string {
  const streams: Array<Record<string, unknown>> = [];
  if (opts.hasVideo ?? true) {
    streams.push({
      codec_type: "video",
      codec_name: "h264",
      width: 1920,
      height: 1080,
      avg_frame_rate: "30/1",
      r_frame_rate: "30/1",
    });
  }
  if (opts.hasAudio) {
    streams.push({
      codec_type: "audio",
      codec_name: "aac",
      sample_rate: "48000",
      channels: 2,
    });
  }
  return JSON.stringify({
    format: { format_name: "mp4", duration: "10.0" },
    streams,
  });
}

describe("validateAudioMixInputs & assertValidAudioMixInputs", () => {
  it("accepts a clean valid multi-track mix with zero errors and zero warnings", () => {
    const tracks: AudioMixTrackInput[] = [
      { id: "vo", path: "D:/Audio/vo.wav", volume: 1.0, startSec: 0, durationSec: 10 },
      { id: "bgm", path: "D:/Audio/bgm.mp3", volume: 0.35, startSec: 1.5, durationSec: 8 },
    ];
    const result = validateAudioMixInputs(tracks, { targetDurationSec: 15 });
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
    expect(assertValidAudioMixInputs(tracks, { targetDurationSec: 15 })).toEqual(result);
  });

  it("rejects empty or non-array tracks by default and allows empty when requireAtLeastOneTrack is false", () => {
    const emptyDefault = validateAudioMixInputs([]);
    expect(emptyDefault.valid).toBe(false);
    expect(emptyDefault.errors.length).toBeGreaterThan(0);

    const emptyAllowed = validateAudioMixInputs([], { requireAtLeastOneTrack: false });
    expect(emptyAllowed).toEqual({ valid: true, errors: [], warnings: [] });

    const nonArray = validateAudioMixInputs(null as unknown as AudioMixTrackInput[]);
    expect(nonArray.valid).toBe(false);
    expect(nonArray.errors.length).toBeGreaterThan(0);
  });

  it("rejects invalid targetDurationSec and maxSafeVolume options", () => {
    const tracks: AudioMixTrackInput[] = [{ path: "D:/Audio/vo.wav" }];
    const badDuration = validateAudioMixInputs(tracks, { targetDurationSec: -1 });
    expect(badDuration.valid).toBe(false);
    expect(badDuration.errors.some((e) => /targetDurationSec/i.test(e))).toBe(true);

    const nanDuration = validateAudioMixInputs(tracks, { targetDurationSec: Number.NaN });
    expect(nanDuration.valid).toBe(false);

    const badVolCap = validateAudioMixInputs(tracks, { maxSafeVolume: 0 });
    expect(badVolCap.valid).toBe(false);
    expect(badVolCap.errors.some((e) => /maxSafeVolume/i.test(e))).toBe(true);

    const infVolCap = validateAudioMixInputs(tracks, { maxSafeVolume: Number.POSITIVE_INFINITY });
    expect(infVolCap.valid).toBe(false);
  });

  it("reports errors for negative/non-finite volume, negative startSec, non-positive durationSec, and empty/NUL path", () => {
    const tracks: AudioMixTrackInput[] = [
      { id: "neg-vol", path: "D:/Audio/a.wav", volume: -0.2 },
      { path: "   ", volume: Number.NaN, startSec: -1, durationSec: 0 },
      {
        id: "nul-path",
        path: "D:/Audio/bad\0.wav",
        startSec: Number.POSITIVE_INFINITY,
        durationSec: -2,
      },
    ];
    const result = validateAudioMixInputs(tracks);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("neg-vol") && /volume/i.test(e))).toBe(true);
    expect(result.errors.some((e) => e.includes("#1") && /path/i.test(e))).toBe(true);
    expect(result.errors.some((e) => e.includes("#1") && /volume/i.test(e))).toBe(true);
    expect(result.errors.some((e) => e.includes("#1") && /startSec/i.test(e))).toBe(true);
    expect(result.errors.some((e) => e.includes("#1") && /durationSec/i.test(e))).toBe(true);
    expect(result.errors.some((e) => e.includes("nul-path") && /NUL/i.test(e))).toBe(true);
  });

  it("warns on volume > maxSafeVolume (clipping risk) and startSec > targetDurationSec while keeping valid=true", () => {
    const tracks: AudioMixTrackInput[] = [
      { id: "loud-sfx", path: "D:/Audio/boom.wav", volume: 1.5, startSec: 2 },
      { path: "D:/Audio/late.wav", volume: 0.8, startSec: 12.5 },
    ];
    const result = validateAudioMixInputs(tracks, { targetDurationSec: 10 });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatch(/loud-sfx/);
    expect(result.warnings[0]).toMatch(/1\.5/);
    expect(result.warnings[0]).toMatch(/clip/i);
    expect(result.warnings[1]).toMatch(/#1/);
    expect(result.warnings[1]).toMatch(/startSec/i);
    expect(result.warnings[1]).toMatch(/targetDurationSec/i);

    // Custom maxSafeVolume
    const customCap = validateAudioMixInputs([{ id: "pad", path: "D:/pad.wav", volume: 0.9 }], {
      maxSafeVolume: 0.8,
    });
    expect(customCap.valid).toBe(true);
    expect(customCap.warnings).toHaveLength(1);
    expect(customCap.warnings[0]).toMatch(/pad/);

    // assertValidAudioMixInputs returns result including warnings when valid
    expect(assertValidAudioMixInputs(tracks, { targetDurationSec: 10 })).toEqual(result);
  });

  it("assertValidAudioMixInputs throws PulseError ERR_INVALID_PARAMS with errors and warnings details", () => {
    const tracks: AudioMixTrackInput[] = [
      { id: "bad", path: "", volume: -1 },
      { id: "hot", path: "D:/hot.wav", volume: 1.8 },
    ];

    let caught: unknown;
    try {
      assertValidAudioMixInputs(tracks);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PulseError);
    const pulseErr = caught as PulseError;
    expect(pulseErr.code).toBe("ERR_INVALID_PARAMS");
    expect(pulseErr.details).toMatchObject({
      errors: expect.any(Array),
      warnings: expect.any(Array),
    });
    expect((pulseErr.details as { errors: string[] }).errors.length).toBeGreaterThanOrEqual(2);
    expect((pulseErr.details as { warnings: string[] }).warnings).toHaveLength(1);
  });
});

describe("preflightAudioStream & hardened analyzeLoudness", () => {
  let tempDir: string;
  let clipPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-audio-preflight-"));
    clipPath = path.join(tempDir, "clip.mp4");
    await writeFile(clipPath, Buffer.alloc(512, 0x22));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("fails closed with ERR_INVALID_PARAMS when media file has no audio stream", async () => {
    const spawnImpl: SpawnFn = (command) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson({ hasAudio: false }));
          fake.close(0);
        } else {
          fake.close(1);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);

    await expect(preflightAudioStream(runner, prober, clipPath)).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
    await expect(analyzeLoudness(runner, prober, clipPath)).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
  });

  it("fails closed with ERR_HOST_EXECUTION and silent/-inf LUFS diagnostic on -inf, empty string, null, NaN, inf, <= -99 LUFS, or negative LRA", async () => {
    const badPayloads: Array<Record<string, unknown>> = [
      { input_i: "-inf", input_tp: "-inf", input_lra: "0.00" },
      { input_i: "inf", input_tp: "-1.0", input_lra: "4.0" },
      { input_i: "NaN", input_tp: "-1.0", input_lra: "4.0" },
      { input_i: "", input_tp: "-1.0", input_lra: "4.0" },
      { input_i: null, input_tp: "-1.0", input_lra: "4.0" },
      { input_i: "-16.0", input_tp: "", input_lra: "4.0" },
      { input_i: "-16.0", input_tp: "-1.5", input_lra: null },
      { input_i: "-99.0", input_tp: "-80.0", input_lra: "0.0" },
      { input_i: "-120.5", input_tp: "-95.0", input_lra: "0.0" },
      { input_i: "-16.0", input_tp: "-1.5", input_lra: "-0.5" },
    ];

    for (const payload of badPayloads) {
      const spawnImpl: SpawnFn = (command) => {
        const fake = makeFakeChild();
        queueMicrotask(() => {
          if (command === "ffprobe") {
            fake.stdout.write(makeProbeJson({ hasAudio: true }));
            fake.close(0);
          } else {
            fake.stderr.write(`[Parsed_loudnorm_0 @ 0x1] ${JSON.stringify(payload)}\n`);
            fake.close(0);
          }
        });
        return fake.child;
      };

      const runner = new FfmpegRunner({ spawnImpl });
      const prober = new MediaProber(runner);

      await expect(preflightAudioStream(runner, prober, clipPath)).rejects.toMatchObject({
        code: "ERR_HOST_EXECUTION",
        message: expect.stringMatching(/silent|-inf LUFS/i),
      });
    }
  });

  it("returns LoudnessReport on valid audible audio and propagates ERR_DEPENDENCY_MISSING", async () => {
    const validSpawn: SpawnFn = (command) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson({ hasAudio: true }));
          fake.close(0);
        } else {
          fake.stderr.write(
            `[Parsed_loudnorm_0 @ 0x1] ${JSON.stringify({
              input_i: "-15.20",
              input_tp: "-1.20",
              input_lra: "6.10",
            })}\n`,
          );
          fake.close(0);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl: validSpawn });
    const prober = new MediaProber(runner);
    const report = await preflightAudioStream(runner, prober, clipPath);
    expect(report.integratedLufs).toBeCloseTo(-15.2, 2);
    expect(report.truePeakDbtp).toBeCloseTo(-1.2, 2);
    expect(report.loudnessRangeLu).toBeCloseTo(6.1, 2);
    expect(report.isClipping).toBe(false);

    const missingSpawn: SpawnFn = () => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.error(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      });
      return fake.child;
    };
    const missingRunner = new FfmpegRunner({ spawnImpl: missingSpawn });
    const missingProber = new MediaProber(missingRunner);
    await expect(
      preflightAudioStream(missingRunner, missingProber, clipPath),
    ).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
    });

    await expect(preflightAudioStream(runner, prober, "   ")).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
    await expect(preflightAudioStream(runner, prober, "bad\0clip.mp4")).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
  });
});
