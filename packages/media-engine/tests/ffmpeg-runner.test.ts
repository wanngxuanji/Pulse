import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PulseError } from "@pulse/protocol";
import {
  FfmpegRunner,
  MediaProber,
  computePartialSha256,
  defaultKillProcessTree,
  escapeFfmpegFilterPath,
  parseRationalFrameRate,
  sanitizeFfmpegNumber,
  type SpawnFn,
} from "../src/index.js";

interface FakeChildHandle {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (err: Error) => void;
  killSpy: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid = 4242): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killSpy = vi.fn().mockReturnValue(true);

  const child = Object.assign(emitter, {
    pid,
    stdout,
    stderr,
    stdin: null,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: killSpy,
  }) as unknown as ChildProcess;

  return {
    child,
    stdout,
    stderr,
    killSpy,
    emitClose: (code, signal = null) => {
      stdout.end();
      stderr.end();
      emitter.emit("close", code, signal);
    },
    emitError: (err) => {
      emitter.emit("error", err);
    },
  };
}

describe("escapeFfmpegFilterPath", () => {
  it("produces unquoted Windows filtergraph path with double-escaped colons", () => {
    const escaped = escapeFfmpegFilterPath("C:\\dir\\sub:1.ass", "win32");
    expect(escaped).toBe("C\\\\:/dir/sub\\\\:1.ass");
    expect(escaped.startsWith("'")).toBe(false);
    expect(escaped.endsWith("'")).toBe(false);
  });

  it("escapes special Windows filtergraph chars without wrapping quotes", () => {
    const escaped = escapeFfmpegFilterPath("D:\\my'clips\\a,b;c[1].srt", "win32");
    expect(escaped).toBe("D\\\\:/my\\\\'clips/a\\,b\\;c\\[1\\].srt");
  });

  it("handles Windows relative paths without drive letters", () => {
    const escaped = escapeFfmpegFilterPath("subs\\track:1.ass", "win32");
    expect(escaped).toBe("subs/track\\\\:1.ass");
  });

  it("quotes and escapes POSIX filtergraph paths", () => {
    const escaped = escapeFfmpegFilterPath("/tmp/my'dir/sub:1,[2];a.ass", "linux");
    expect(escaped).toBe("'/tmp/my'\\''dir/sub\\:1\\,\\[2\\]\\;a.ass'");
  });

  it("rejects NUL bytes and empty strings with ERR_INVALID_PARAMS", () => {
    expect(() => escapeFfmpegFilterPath("C:\\bad\0.ass", "win32")).toThrow(PulseError);
    try {
      escapeFfmpegFilterPath("C:\\bad\0.ass", "win32");
    } catch (err) {
      expect(err).toBeInstanceOf(PulseError);
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }
    expect(() => escapeFfmpegFilterPath("", "linux")).toThrow(PulseError);
  });
});

describe("sanitizeFfmpegNumber", () => {
  it("formats finite numbers cleanly and normalizes -0 to 0", () => {
    expect(sanitizeFfmpegNumber(0.35, "threshold")).toBe("0.35");
    expect(sanitizeFfmpegNumber(-16, "lufs")).toBe("-16");
    expect(sanitizeFfmpegNumber(-0, "zero")).toBe("0");
  });

  it("rejects non-finite or non-number inputs with ERR_INVALID_PARAMS", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => sanitizeFfmpegNumber(bad, "threshold")).toThrow(PulseError);
      try {
        sanitizeFfmpegNumber(bad, "threshold");
      } catch (err) {
        expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
      }
    }
    expect(() => sanitizeFfmpegNumber("12" as unknown as number, "x")).toThrow(PulseError);
  });
});

describe("FfmpegRunner", () => {
  it("enforces shell: false, -nostdin, and -protocol_whitelist file,pipe before caller args", async () => {
    const captured: { command: string; args: readonly string[]; shell: unknown }[] = [];
    const spawnImpl: SpawnFn = (command, args, options) => {
      captured.push({ command, args, shell: options?.shell });
      const fake = createFakeChild();
      queueMicrotask(() => {
        fake.stdout.write("ok");
        fake.emitClose(0);
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({
      ffmpegPath: "/custom/ffmpeg",
      spawnImpl,
    });
    const res = await runner.runFfmpeg(["-i", "clip.mp4", "-f", "null", "-"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdoutText).toBe("ok");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toEqual({
      command: "/custom/ffmpeg",
      args: ["-nostdin", "-protocol_whitelist", "file,pipe", "-i", "clip.mp4", "-f", "null", "-"],
      shell: false,
    });
  });

  it("rejects caller attempts to override -protocol_whitelist or pass NUL bytes", async () => {
    const spawnSpy = vi.fn();
    const runner = new FfmpegRunner({ spawnImpl: spawnSpy as unknown as SpawnFn });

    await expect(
      runner.runFfmpeg(["-protocol_whitelist", "http,https", "-i", "https://evil"]),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(runner.runFfmpeg(["-i", "bad\0path.mp4"])).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });

    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("maps ENOENT on ffmpeg and ffprobe to ERR_DEPENDENCY_MISSING", async () => {
    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild();
      queueMicrotask(() => {
        const err = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
        fake.emitError(err);
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    await expect(runner.runFfmpeg(["-version"])).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
    });
    await expect(runner.runFfprobe(["-version"])).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
    });
  });

  it("kills process tree and throws ERR_HOST_EXECUTION when stdout exceeds maxStdoutBytes", async () => {
    const killTreeImpl = vi.fn();
    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild(9999);
      queueMicrotask(() => {
        fake.stdout.write(Buffer.alloc(200, 0x41));
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({
      spawnImpl,
      killTreeImpl,
      defaultMaxStdoutBytes: 100,
    });

    await expect(runner.runFfmpeg(["-i", "a.mp4", "pipe:1"])).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });
    expect(killTreeImpl).toHaveBeenCalledTimes(1);
  });

  it("kills process tree and throws ERR_HOST_EXECUTION when stderr exceeds maxStderrBytes", async () => {
    const killTreeImpl = vi.fn();
    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild(9998);
      queueMicrotask(() => {
        fake.stderr.write(Buffer.alloc(150, 0x42));
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({
      spawnImpl,
      killTreeImpl,
      defaultMaxStderrBytes: 64,
    });

    await expect(runner.runFfprobe(["-v", "error", "a.mp4"])).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });
    expect(killTreeImpl).toHaveBeenCalledTimes(1);
  });

  it("kills process tree and throws ERR_TIMEOUT when command exceeds timeoutMs", async () => {
    const killTreeImpl = vi.fn();
    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild(7777);
      // Never emits close -> forces timeout
      return fake.child;
    };

    const runner = new FfmpegRunner({
      spawnImpl,
      killTreeImpl,
      defaultTimeoutMs: 25,
    });

    await expect(runner.runFfmpeg(["-i", "slow.mp4", "-f", "null", "-"])).rejects.toMatchObject({
      code: "ERR_TIMEOUT",
    });
    expect(killTreeImpl).toHaveBeenCalledTimes(1);
  });

  it("checks binary availability independently for ffmpeg and ffprobe", async () => {
    const spawnImpl: SpawnFn = (command) => {
      const fake = createFakeChild();
      queueMicrotask(() => {
        if (command === "ffmpeg") {
          fake.stdout.write("ffmpeg version 7.1");
          fake.emitClose(0);
        } else {
          fake.emitError(Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" }));
        }
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const avail = await runner.checkAvailability();
    expect(avail).toEqual({ ffmpeg: true, ffprobe: false });
  });
});

describe("defaultKillProcessTree", () => {
  it("waits for taskkill completion on win32 instead of synchronously calling child.kill(SIGKILL)", async () => {
    const target = createFakeChild(4242);
    const killerEmitter = new EventEmitter();
    const spawned: { command: string; args: readonly string[]; shell: unknown }[] = [];

    const spawnImpl: SpawnFn = (command, args, options) => {
      spawned.push({ command, args, shell: options.shell });
      return killerEmitter as unknown as ChildProcess;
    };

    const killPromise = defaultKillProcessTree(target.child, "win32", spawnImpl, 500);

    expect(spawned).toEqual([
      {
        command: "taskkill",
        args: ["/PID", "4242", "/T", "/F"],
        shell: false,
      },
    ]);
    // Must NOT call child.kill("SIGKILL") synchronously before taskkill finishes
    expect(target.killSpy).not.toHaveBeenCalled();

    killerEmitter.emit("close", 0, null);
    await killPromise;
    expect(target.killSpy).toHaveBeenCalledTimes(1);
    expect(target.killSpy).toHaveBeenCalledWith("SIGKILL");
  });

  it("falls back to SIGKILL after fallbackMs if taskkill hangs", async () => {
    const target = createFakeChild(4343);
    const hangingKiller = new EventEmitter();
    const spawnImpl: SpawnFn = () => hangingKiller as unknown as ChildProcess;

    const killPromise = defaultKillProcessTree(target.child, "win32", spawnImpl, 25);
    expect(target.killSpy).not.toHaveBeenCalled();

    await killPromise;
    expect(target.killSpy).toHaveBeenCalledWith("SIGKILL");
  });
});

describe("parseRationalFrameRate", () => {
  it("parses valid rational and numeric frame rates", () => {
    const ntsc = parseRationalFrameRate("30000/1001");
    expect(ntsc).not.toBeNull();
    expect(ntsc?.numerator).toBe(30000);
    expect(ntsc?.denominator).toBe(1001);
    expect(ntsc?.fps).toBeCloseTo(29.97002997, 5);

    expect(parseRationalFrameRate("24/1")).toEqual({ numerator: 24, denominator: 1, fps: 24 });
    expect(parseRationalFrameRate("60")).toEqual({ numerator: 60, denominator: 1, fps: 60 });
  });

  it("returns null for 0/0, 0/1, division by zero, and malformed values", () => {
    expect(parseRationalFrameRate("0/0")).toBeNull();
    expect(parseRationalFrameRate("0/1")).toBeNull();
    expect(parseRationalFrameRate("30/0")).toBeNull();
    expect(parseRationalFrameRate("-24/1")).toBeNull();
    expect(parseRationalFrameRate("NaN")).toBeNull();
    expect(parseRationalFrameRate(undefined)).toBeNull();
    expect(parseRationalFrameRate("")).toBeNull();
  });
});

describe("computePartialSha256 and MediaProber", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-media-probe-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("hashes only the first 64 KB of a file", async () => {
    const fileA = path.join(tempDir, "a.bin");
    const fileB = path.join(tempDir, "b.bin");
    const bufA = Buffer.alloc(80_000, 0x11);
    const bufB = Buffer.alloc(80_000, 0x11);
    bufB[70_000] = 0x22; // Beyond 64 KB boundary
    await writeFile(fileA, bufA);
    await writeFile(fileB, bufB);

    const hashA = await computePartialSha256(fileA);
    const hashB = await computePartialSha256(fileB);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).toBe(hashB);

    bufB[10] = 0x99; // Inside first 64 KB
    await writeFile(fileB, bufB);
    const hashB2 = await computePartialSha256(fileB);
    expect(hashB2).not.toBe(hashA);
  });

  it("caches probe by path:size:mtimeMs and invalidates on mutation", async () => {
    const mediaPath = path.join(tempDir, "clip.mp4");
    await writeFile(mediaPath, Buffer.alloc(1024, 0x05));

    let ffprobeCalls = 0;
    const spawnImpl: SpawnFn = () => {
      ffprobeCalls += 1;
      const fake = createFakeChild();
      queueMicrotask(() => {
        fake.stdout.write(
          JSON.stringify({
            format: { format_name: "mov,mp4", duration: "12.5" },
            streams: [
              {
                codec_type: "video",
                codec_name: "h264",
                width: 1920,
                height: 1080,
                avg_frame_rate: "30000/1001",
                r_frame_rate: "30000/1001",
              },
              {
                codec_type: "audio",
                codec_name: "aac",
                sample_rate: "48000",
                channels: 2,
              },
            ],
          }),
        );
        fake.emitClose(0);
      });
      return fake.child;
    };

    const runner = new FfmpegRunner({ spawnImpl });
    const prober = new MediaProber(runner);

    const first = await prober.probe(mediaPath);
    const second = await prober.probe(mediaPath);
    expect(ffprobeCalls).toBe(1);
    expect(first).toEqual(second);
    expect(first.hasVideo).toBe(true);
    expect(first.hasAudio).toBe(true);
    expect(first.provenance.timebase).toEqual({ numerator: 30000, denominator: 1001 });
    expect(first.provenance.fps).toBeCloseTo(29.97, 2);

    // Mutate file size -> cache miss
    await writeFile(mediaPath, Buffer.alloc(2048, 0x07));
    const third = await prober.probe(mediaPath);
    expect(ffprobeCalls).toBe(2);
    expect(third.provenance.sizeBytes).toBe(2048);
  });

  it("fails closed if the file changes mid-probe", async () => {
    const mediaPath = path.join(tempDir, "mutating.mp4");
    await writeFile(mediaPath, Buffer.alloc(512, 0x01));

    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild();
      void (async () => {
        // Mutate file while ffprobe is running
        await writeFile(mediaPath, Buffer.alloc(2048, 0x09));
        fake.stdout.write(
          JSON.stringify({
            format: { format_name: "mp4", duration: "5.0" },
            streams: [
              { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
            ],
          }),
        );
        fake.emitClose(0);
      })();
      return fake.child;
    };

    const prober = new MediaProber(new FfmpegRunner({ spawnImpl }));
    await expect(prober.probe(mediaPath)).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });
  });

  it("ignores single-frame cover art image streams (mjpeg/png/webp) when picking primary video", async () => {
    const audioPath = path.join(tempDir, "song.mp3");
    await writeFile(audioPath, Buffer.alloc(512, 0x02));

    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild();
      queueMicrotask(() => {
        fake.stdout.write(
          JSON.stringify({
            format: { format_name: "mp3", duration: "180.0" },
            streams: [
              {
                codec_type: "video",
                codec_name: "mjpeg",
                width: 600,
                height: 600,
                avg_frame_rate: "0/0",
                r_frame_rate: "90000/1",
                disposition: { attached_pic: 1 },
              },
              {
                codec_type: "audio",
                codec_name: "mp3",
                sample_rate: "44100",
                channels: 2,
              },
            ],
          }),
        );
        fake.emitClose(0);
      });
      return fake.child;
    };

    const prober = new MediaProber(new FfmpegRunner({ spawnImpl }));
    const result = await prober.probe(audioPath);
    expect(result.hasVideo).toBe(false);
    expect(result.hasAudio).toBe(true);
    expect(result.videoCodec).toBeUndefined();
    expect(result.provenance.fps).toBe(0);
    expect(result.provenance.timebase).toEqual({ numerator: 1, denominator: 44100 });
  });

  it("skips png/webp thumbnail stream and selects the real h264 video stream", async () => {
    const mp4Path = path.join(tempDir, "with-thumb.mp4");
    await writeFile(mp4Path, Buffer.alloc(512, 0x04));

    const spawnImpl: SpawnFn = () => {
      const fake = createFakeChild();
      queueMicrotask(() => {
        fake.stdout.write(
          JSON.stringify({
            format: { format_name: "mp4", duration: "30.0" },
            streams: [
              {
                codec_type: "video",
                codec_name: "png",
                width: 320,
                height: 180,
                avg_frame_rate: "0/0",
                nb_frames: "1",
              },
              {
                codec_type: "video",
                codec_name: "h264",
                width: 1920,
                height: 1080,
                avg_frame_rate: "24/1",
              },
            ],
          }),
        );
        fake.emitClose(0);
      });
      return fake.child;
    };

    const prober = new MediaProber(new FfmpegRunner({ spawnImpl }));
    const result = await prober.probe(mp4Path);
    expect(result.hasVideo).toBe(true);
    expect(result.videoCodec).toBe("h264");
    expect(result.width).toBe(1920);
    expect(result.provenance.fps).toBe(24);
  });
});
