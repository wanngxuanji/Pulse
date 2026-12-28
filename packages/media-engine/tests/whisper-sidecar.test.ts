import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { MediaProvenance } from "@pulse/protocol";
import { transcribeAudio, type SpawnFn } from "../src/index.js";

const PROVENANCE: MediaProvenance = {
  schemaVersion: 1,
  path: "D:/Audio/interview.wav",
  fingerprintSha256_64k: "b".repeat(64),
  sizeBytes: 2048,
  mtimeMs: 1_700_000_000_000,
  durationSec: 5.0,
  fps: 0,
  timebase: { numerator: 1, denominator: 48000 },
};

function makeFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  close: (code: number) => void;
  error: (err: Error) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: 6161,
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
    error: (err) => {
      emitter.emit("error", err);
    },
  };
}

describe("transcribeAudio (Whisper sidecar)", () => {
  it("invokes python via arg array with shell: false and enforces monotonic word timestamps", async () => {
    const captured: { command: string; args: readonly string[]; shell: unknown }[] = [];
    const spawnImpl: SpawnFn = (command, args, options) => {
      captured.push({ command, args, shell: options?.shell });
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.stdout.write(
          JSON.stringify({
            language: "en",
            segments: [
              {
                index: 0,
                startSec: 0.1,
                endSec: 1.5,
                text: "Hello world",
                noSpeechProb: 0.02,
                words: [
                  { word: "Hello", startSec: 0.1, endSec: 0.8, probability: 0.99 },
                  // Non-monotonic overlap: starts at 0.6 < prev end 0.8, and inverted end 0.5
                  { word: "world", startSec: 0.6, endSec: 0.5, probability: 0.95 },
                ],
              },
            ],
          }),
        );
        fake.close(0);
      });
      return fake.child;
    };

    const result = await transcribeAudio("D:/Audio/interview.wav", {
      pythonPath: "python3",
      model: "small",
      language: "en",
      provenance: PROVENANCE,
      spawnImpl,
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.command).toBe("python3");
    expect(captured[0]!.shell).toBe(false);
    expect(captured[0]!.args[0]).toBe("-c");
    expect(captured[0]!.args[3]).toBe("small");
    expect(captured[0]!.args[4]).toBe("en");

    expect(result.backend).toBe("faster-whisper");
    expect(result.language).toBe("en");
    const words = result.segments[0]!.words;
    expect(words).toHaveLength(2);
    expect(words[1]!.startSec).toBeGreaterThanOrEqual(words[0]!.endSec);
    expect(words[1]!.endSec).toBeGreaterThanOrEqual(words[1]!.startSec);
    expect(result.timingAdjustments.length).toBeGreaterThan(0);
  });

  it("throws ERR_DEPENDENCY_MISSING with install hint when python is missing (ENOENT)", async () => {
    const spawnImpl: SpawnFn = () => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.error(Object.assign(new Error("spawn python ENOENT"), { code: "ENOENT" }));
      });
      return fake.child;
    };

    await expect(
      transcribeAudio("D:/Audio/interview.wav", {
        provenance: PROVENANCE,
        spawnImpl,
      }),
    ).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
      message: expect.stringContaining("pip install faster-whisper"),
    });
  });

  it("throws ERR_DEPENDENCY_MISSING with install hint when faster_whisper module is missing", async () => {
    const spawnImpl: SpawnFn = () => {
      const fake = makeFakeChild();
      queueMicrotask(() => {
        fake.stderr.write(
          "Traceback (most recent call last):\nModuleNotFoundError: No module named 'faster_whisper'\n",
        );
        fake.close(1);
      });
      return fake.child;
    };

    await expect(
      transcribeAudio("D:/Audio/interview.wav", {
        provenance: PROVENANCE,
        spawnImpl,
      }),
    ).rejects.toMatchObject({
      code: "ERR_DEPENDENCY_MISSING",
      message: expect.stringContaining("pip install faster-whisper"),
    });
  });

  it("kills process tree and throws ERR_TIMEOUT when sidecar exceeds timeoutMs", async () => {
    const killTreeImpl = vi.fn();
    const spawnImpl: SpawnFn = () => {
      return makeFakeChild().child;
    };

    await expect(
      transcribeAudio("D:/Audio/interview.wav", {
        provenance: PROVENANCE,
        spawnImpl,
        killTreeImpl,
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({ code: "ERR_TIMEOUT" });
    expect(killTreeImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects NUL bytes in filePath with ERR_INVALID_PARAMS", async () => {
    await expect(
      transcribeAudio("D:/Audio/bad\0.wav", { provenance: PROVENANCE }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
  });
});
