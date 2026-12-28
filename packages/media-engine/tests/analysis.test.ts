import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EditPlanStep, MediaProvenance } from "@pulse/protocol";
import {
  FfmpegRunner,
  MediaProber,
  analyzeLoudness,
  detectBeats,
  detectBeatsFromPcm,
  detectScenes,
  detectSilences,
  detectSilencesFromPcm,
  validateEditPlan,
  type SpawnFn,
} from "../src/index.js";

const MOCK_PROVENANCE: MediaProvenance = {
  schemaVersion: 1,
  path: "D:/Footage/sample.mp4",
  fingerprintSha256_64k: "a".repeat(64),
  sizeBytes: 4096,
  mtimeMs: 1_700_000_000_000,
  durationSec: 4.0,
  fps: 30000 / 1001,
  timebase: { numerator: 30000, denominator: 1001 },
};

function makeFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  close: (code: number) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: 5555,
    stdout,
    stderr,
    stdin: null,
    killed: false,
    kill: () => true,
  }) as unknown as ChildProcess;
  return {
    child,
    stdout,
    stderr,
    close: (code) => {
      stdout.end();
      stderr.end();
      emitter.emit("close", code, null);
    },
  };
}

function float32ToBuffer(samples: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(samples.length * 4);
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeFloatLE(samples[i] ?? 0, i * 4);
  }
  return buf;
}

describe("detectSilencesFromPcm", () => {
  it("detects silence region and builds clamped keepSegments with margin", () => {
    const sampleRate = 8000;
    const totalSamples = sampleRate * 4; // 4.0s
    const samples = new Float32Array(totalSamples);

    // [0..1.0s] speech (-6 dBFS sine), [1.0..2.5s] silence, [2.5..4.0s] speech
    for (let i = 0; i < totalSamples; i += 1) {
      const t = i / sampleRate;
      if (t < 1.0 || t >= 2.5) {
        samples[i] = 0.5 * Math.sin(2 * Math.PI * 440 * t);
      } else {
        samples[i] = 0;
      }
    }

    const result = detectSilencesFromPcm(samples, sampleRate, MOCK_PROVENANCE, {
      thresholdDb: -35,
      minDurationSec: 0.4,
      keepMarginSec: 0.1,
      windowMs: 20,
    });

    expect(result.silenceRegions).toHaveLength(1);
    const silence = result.silenceRegions[0]!;
    expect(silence.startSec).toBeCloseTo(1.0, 1);
    expect(silence.endSec).toBeCloseTo(2.5, 1);
    expect(Number.isFinite(silence.avgDb)).toBe(true);

    expect(result.keepSegments).toHaveLength(2);
    expect(result.keepSegments[0]!.startSec).toBe(0);
    expect(result.keepSegments[0]!.endSec).toBeCloseTo(1.1, 1);
    expect(result.keepSegments[1]!.startSec).toBeCloseTo(2.4, 1);
    expect(result.keepSegments[1]!.endSec).toBeCloseTo(4.0, 1);
    expect(result.keepSegments[0]!.endFrame).toBeGreaterThan(result.keepSegments[0]!.startFrame);
  });

  it("handles completely silent PCM with finite avgDb and empty keepSegments", () => {
    const samples = new Float32Array(8000 * 2); // 2.0s digital silence
    const result = detectSilencesFromPcm(samples, 8000, {
      ...MOCK_PROVENANCE,
      durationSec: 2.0,
    });
    expect(result.silenceRegions).toHaveLength(1);
    expect(Number.isFinite(result.silenceRegions[0]!.avgDb)).toBe(true);
    expect(result.keepSegments).toEqual([]);
  });
});

describe("detectBeatsFromPcm", () => {
  it("estimates 120 BPM from a synthetic click track and snaps beats rationally to fps", () => {
    const sampleRate = 8000;
    const durationSec = 8.0;
    const samples = new Float32Array(sampleRate * durationSec);

    // 120 BPM = click every 0.5s starting at 0.25s
    for (let clickSec = 0.25; clickSec < durationSec; clickSec += 0.5) {
      const startIdx = Math.round(clickSec * sampleRate);
      for (let k = 0; k < 160 && startIdx + k < samples.length; k += 1) {
        const env = Math.exp(-k / 40);
        samples[startIdx + k] = env * Math.sin(2 * Math.PI * 1000 * (k / sampleRate));
      }
    }

    const grid = detectBeatsFromPcm(samples, sampleRate, {
      ...MOCK_PROVENANCE,
      durationSec,
    });

    expect(grid.bpm).toBeGreaterThanOrEqual(118);
    expect(grid.bpm).toBeLessThanOrEqual(122);
    expect(grid.beats.length).toBeGreaterThanOrEqual(12);
    expect(grid.beats[0]!.isDownbeat).toBe(true);
    expect(grid.beats[1]!.isDownbeat).toBe(false);
    expect(grid.beats[4]!.isDownbeat).toBe(true);
    for (const beat of grid.beats) {
      expect(beat.strength).toBeGreaterThanOrEqual(0);
      expect(beat.strength).toBeLessThanOrEqual(1);
      expect(Math.abs(beat.residualMs)).toBeLessThanOrEqual(20);
      // Verify rational snap matches frame * 1001 / 30000
      expect(beat.snappedSec).toBeCloseTo((beat.frame * 1001) / 30000, 6);
    }
  });

  it("respects an explicit bpmHint", () => {
    const sampleRate = 8000;
    const samples = new Float32Array(sampleRate * 4);
    const grid = detectBeatsFromPcm(samples, sampleRate, MOCK_PROVENANCE, {
      bpmHint: 128,
      beatsPerBar: 3,
    });
    expect(grid.bpm).toBe(128);
    expect(grid.beatsPerBar).toBe(3);
    expect(grid.beats[3]!.isDownbeat).toBe(true);
  });
});

describe("FFmpeg-backed analysis functions", () => {
  let tempDir: string;
  let clipPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-analysis-"));
    clipPath = path.join(tempDir, "demo.mp4");
    await writeFile(clipPath, Buffer.alloc(1024, 0x33));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function makeProbeJson(duration = "10.0"): string {
    return JSON.stringify({
      format: { format_name: "mp4", duration },
      streams: [
        {
          codec_type: "video",
          codec_name: "h264",
          width: 1920,
          height: 1080,
          avg_frame_rate: "30/1",
          r_frame_rate: "30/1",
        },
        {
          codec_type: "audio",
          codec_name: "aac",
          sample_rate: "48000",
          channels: 2,
        },
      ],
    });
  }

  it("detectSilences and detectBeats pipe 8kHz mono f32le PCM via FfmpegRunner", async () => {
    const sampleRate = 8000;
    const pcm = new Float32Array(sampleRate * 4);
    for (let i = 0; i < pcm.length; i += 1) {
      const t = i / sampleRate;
      if (t < 1.0 || t >= 2.5) {
        pcm[i] = 0.5 * Math.sin(2 * Math.PI * 300 * t);
      }
    }
    const pcmBuf = float32ToBuffer(pcm);
    const ffmpegCalls: (readonly string[])[] = [];

    const spawnImpl: SpawnFn = (command, args) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson("4.0"));
          fake.close(0);
        } else {
          ffmpegCalls.push(args);
          fake.stdout.write(pcmBuf);
          fake.close(0);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);

    const silences = await detectSilences(runner, prober, clipPath);
    expect(silences.silenceRegions).toHaveLength(1);
    expect(ffmpegCalls[0]).toContain("f32le");
    expect(ffmpegCalls[0]).toContain("pipe:1");

    const beats = await detectBeats(runner, prober, clipPath, { bpmHint: 120 });
    expect(beats.bpm).toBe(120);
    expect(beats.fps).toBe(30);
  });

  it("detectScenes parses pts_time and lavfi.scene_score and builds closed shots", async () => {
    const spawnImpl: SpawnFn = (command) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson("10.0"));
          fake.close(0);
        } else {
          fake.stdout.write(
            [
              "frame:0    pts:72000   pts_time:2.4",
              "lavfi.scene_score=0.612345",
              "frame:1    pts:78000   pts_time:2.6", // too close (< 0.5s minSceneDurationSec)
              "lavfi.scene_score=0.510000",
              "frame:2    pts:210000  pts_time:7.0",
              "lavfi.scene_score=0.845000",
            ].join("\n"),
          );
          fake.close(0);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);
    const scenes = await detectScenes(runner, prober, clipPath, {
      threshold: 0.35,
      minSceneDurationSec: 0.5,
    });

    expect(scenes.cuts).toHaveLength(2);
    expect(scenes.cuts[0]!.timestampSec).toBeCloseTo(2.4, 3);
    expect(scenes.cuts[0]!.frame).toBe(72);
    expect(scenes.cuts[1]!.timestampSec).toBeCloseTo(7.0, 3);
    expect(scenes.shots).toHaveLength(3);
    expect(scenes.shots[0]).toEqual({
      index: 0,
      startSec: 0,
      endSec: 2.4,
      startFrame: 0,
      endFrame: 72,
    });
    expect(scenes.shots[2]).toEqual({
      index: 2,
      startSec: 7.0,
      endSec: 10.0,
      startFrame: 210,
      endFrame: 300,
    });
  });

  it("analyzeLoudness parses loudnorm JSON, flags clipping, and measures blackLeadSec", async () => {
    const spawnImpl: SpawnFn = (command, args) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson("10.0"));
          fake.close(0);
        } else if (args.some((a) => a.includes("loudnorm"))) {
          fake.stderr.write(
            `[Parsed_loudnorm_0 @ 0x1] {\n` +
              `  "input_i": "-13.40",\n` +
              `  "input_tp": "-0.45",\n` +
              `  "input_lra": "5.20",\n` +
              `  "input_thresh": "-24.10"\n` +
              `}\n`,
          );
          fake.close(0);
        } else {
          fake.stderr.write(
            "[blackdetect @ 0x2] black_start:0 black_end:0.85 black_duration:0.85\n",
          );
          fake.close(0);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);
    const report = await analyzeLoudness(runner, prober, clipPath, {
      blackLeadLookaheadSec: 2.0,
    });

    expect(report.integratedLufs).toBeCloseTo(-13.4, 2);
    expect(report.truePeakDbtp).toBeCloseTo(-0.45, 2);
    expect(report.loudnessRangeLu).toBeCloseTo(5.2, 2);
    expect(report.isClipping).toBe(true);
    expect(report.blackLeadSec).toBeCloseTo(0.85, 2);
  });

  it("analyzeLoudness fails closed on -inf silent audio or missing JSON", async () => {
    const spawnImpl: SpawnFn = (command) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson("10.0"));
          fake.close(0);
        } else {
          fake.stderr.write(
            `[Parsed_loudnorm_0 @ 0x1] {\n` +
              `  "input_i": "-inf",\n` +
              `  "input_tp": "-inf",\n` +
              `  "input_lra": "0.00"\n` +
              `}\n`,
          );
          fake.close(0);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);
    await expect(analyzeLoudness(runner, prober, clipPath)).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });
  });

  it("analyzeLoudness marks non-clipping audio when truePeakDbtp <= -1 and fails on missing JSON", async () => {
    let mode: "clean" | "missing" = "clean";
    const spawnImpl: SpawnFn = (command) => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        if (command === "ffprobe") {
          fake.stdout.write(makeProbeJson("10.0"));
          fake.close(0);
        } else if (mode === "clean") {
          fake.stderr.write(
            `[Parsed_loudnorm_0 @ 0x1] {\n  "input_i": "-16.0",\n  "input_tp": "-1.5",\n  "input_lra": "4.0"\n}\n`,
          );
          fake.close(0);
        } else {
          fake.stderr.write("ffmpeg finished without loudnorm json\n");
          fake.close(0);
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);
    const clean = await analyzeLoudness(runner, prober, clipPath);
    expect(clean.isClipping).toBe(false);
    expect(clean.blackLeadSec).toBe(0);

    mode = "missing";
    await expect(analyzeLoudness(runner, prober, clipPath)).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });
  });
});

describe("validateEditPlan", () => {
  it("accepts valid non-overlapping steps across tracks", () => {
    const steps: EditPlanStep[] = [
      { id: "s1", kind: "place", startSec: 0, endSec: 2.0, trackIndex: 0 },
      { id: "s2", kind: "place", startSec: 2.0, endSec: 5.0, trackIndex: 0 },
      { id: "s3", kind: "sfx", startSec: 1.0, endSec: 2.5, trackIndex: 1 },
      { id: "s4", kind: "marker", startSec: 3.0 },
    ];
    const receipt = validateEditPlan(steps, 10.0, 30);
    expect(receipt.valid).toBe(true);
    expect(receipt.errors).toEqual([]);
  });

  it("rejects out-of-bounds timestamps, invalid ranges, and same-track overlaps", () => {
    const steps: EditPlanStep[] = [
      { id: "a", kind: "place", startSec: 0, endSec: 3.0, trackIndex: 0 },
      { id: "b", kind: "place", startSec: 2.0, endSec: 4.5, trackIndex: 0 },
      { id: "c", kind: "trim", startSec: 9.0, endSec: 12.0, trackIndex: 1 },
      { id: "d", kind: "cut", startSec: 5.0, trackIndex: 2 },
      { id: "e", kind: "cut", startSec: 5.0, trackIndex: 2 },
    ];
    const receipt = validateEditPlan(steps, 10.0, 30);
    expect(receipt.valid).toBe(false);
    expect(receipt.errors.some((e) => e.toLowerCase().includes("overlap"))).toBe(true);
    expect(receipt.errors.some((e) => e.includes("exceeds media duration"))).toBe(true);
    expect(receipt.errors.some((e) => e.toLowerCase().includes("duplicate cut"))).toBe(true);
  });

  it("warns when timestamps are not aligned to frame boundaries", () => {
    const steps: EditPlanStep[] = [
      { id: "unaligned", kind: "place", startSec: 0.012, endSec: 1.0, trackIndex: 0 },
    ];
    const receipt = validateEditPlan(steps, 10.0, 30);
    expect(receipt.valid).toBe(true);
    expect(receipt.warnings.length).toBeGreaterThan(0);
  });

  it("reports all nested-interval secondary overlaps via sweep-line maxEnd tracking", () => {
    const steps: EditPlanStep[] = [
      { id: "outer", kind: "place", startSec: 0, endSec: 10, trackIndex: 0 },
      { id: "inner1", kind: "place", startSec: 1, endSec: 2, trackIndex: 0 },
      { id: "inner2", kind: "place", startSec: 5, endSec: 8, trackIndex: 0 },
    ];
    const receipt = validateEditPlan(steps, 12.0, 30);
    expect(receipt.valid).toBe(false);
    expect(receipt.errors.some((e) => e.includes("'outer'") && e.includes("'inner1'"))).toBe(true);
    expect(receipt.errors.some((e) => e.includes("'outer'") && e.includes("'inner2'"))).toBe(true);
  });
});
