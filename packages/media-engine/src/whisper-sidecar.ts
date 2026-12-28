import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  MediaProvenanceSchema,
  PulseError,
  TranscriptResultSchema,
  type MediaProvenance,
  type TranscriptResult,
  type TranscriptSegment,
  type TranscriptWord,
} from "@pulse/protocol";
import { defaultKillProcessTree, type KillTreeFn, type SpawnFn } from "./ffmpeg-runner.js";
import { computePartialSha256, type MediaProber } from "./probe.js";

export interface TranscribeAudioOptions {
  pythonPath?: string;
  model?: string;
  language?: string;
  prober?: MediaProber;
  provenance?: MediaProvenance;
  spawnImpl?: SpawnFn;
  killTreeImpl?: KillTreeFn;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  platform?: NodeJS.Platform;
}

interface RawWhisperWord {
  word?: unknown;
  startSec?: unknown;
  endSec?: unknown;
  start?: unknown;
  end?: unknown;
  probability?: unknown;
}

interface RawWhisperSegment {
  index?: unknown;
  startSec?: unknown;
  endSec?: unknown;
  start?: unknown;
  end?: unknown;
  text?: unknown;
  noSpeechProb?: unknown;
  no_speech_prob?: unknown;
  words?: unknown;
}

interface RawWhisperPayload {
  language?: unknown;
  segments?: unknown;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 4 * 1024 * 1024;

const WHISPER_PYTHON_SCRIPT = [
  "import json, sys",
  "from faster_whisper import WhisperModel",
  "audio_path = sys.argv[1]",
  "model_name = sys.argv[2]",
  "lang = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None",
  'model = WhisperModel(model_name, compute_type="auto")',
  "segments_iter, info = model.transcribe(audio_path, language=lang, word_timestamps=True)",
  "out_segments = []",
  "for idx, seg in enumerate(segments_iter):",
  "    words = []",
  "    for w in (seg.words or []):",
  '        words.append({"word": w.word, "startSec": float(w.start), "endSec": float(w.end), "probability": float(w.probability)})',
  '    out_segments.append({"index": idx, "startSec": float(seg.start), "endSec": float(seg.end), "text": seg.text, "noSpeechProb": float(getattr(seg, "no_speech_prob", 0.0)), "words": words})',
  'print(json.dumps({"language": getattr(info, "language", lang or "unknown"), "segments": out_segments}))',
].join("\n");

function parseFiniteOrZero(val: unknown): number {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : 0;
}

function parseOptionalProbability(val: unknown): number | undefined {
  if (val === undefined || val === null) return undefined;
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1, Math.max(0, n));
}

function runPythonSidecar(
  pythonPath: string,
  args: readonly string[],
  opts: {
    spawnImpl: SpawnFn;
    killTreeImpl: KillTreeFn;
    timeoutMs: number;
    maxStdoutBytes: number;
    maxStderrBytes: number;
    platform: NodeJS.Platform;
  },
): Promise<{ stdoutText: string; stderrText: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = opts.spawnImpl(pythonPath, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const failAndKill = (err: PulseError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void Promise.resolve(opts.killTreeImpl(child, opts.platform)).catch(() => {
        // Ignore cleanup errors
      });
      reject(err);
    };

    const timer = setTimeout(() => {
      failAndKill(
        new PulseError(
          "ERR_TIMEOUT",
          `Whisper Python sidecar timed out after ${opts.timeoutMs}ms`,
          { binary: pythonPath, timeoutMs: opts.timeoutMs },
        ),
      );
    }, opts.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > opts.maxStdoutBytes) {
        failAndKill(
          new PulseError(
            "ERR_HOST_EXECUTION",
            `Whisper sidecar stdout exceeded max limit of ${opts.maxStdoutBytes} bytes`,
            { maxStdoutBytes: opts.maxStdoutBytes },
          ),
        );
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buf.length;
      if (stderrBytes > opts.maxStderrBytes) {
        failAndKill(
          new PulseError(
            "ERR_HOST_EXECUTION",
            `Whisper sidecar stderr exceeded max limit of ${opts.maxStderrBytes} bytes`,
            { maxStderrBytes: opts.maxStderrBytes },
          ),
        );
        return;
      }
      stderrChunks.push(buf);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err.code === "ENOENT") {
        reject(
          new PulseError(
            "ERR_DEPENDENCY_MISSING",
            `Python runtime not found (${pythonPath}). Install Python 3.9+ and run: pip install faster-whisper`,
            { binary: pythonPath, installHint: "pip install faster-whisper" },
            { cause: err },
          ),
        );
        return;
      }
      reject(
        new PulseError(
          "ERR_HOST_EXECUTION",
          `Failed to spawn Whisper Python sidecar: ${err.message}`,
          { binary: pythonPath },
          { cause: err },
        ),
      );
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
      const stderrText = Buffer.concat(stderrChunks).toString("utf8");

      if (code !== 0) {
        if (/ModuleNotFoundError|No module named/i.test(stderrText)) {
          reject(
            new PulseError(
              "ERR_DEPENDENCY_MISSING",
              "Optional Python dependency 'faster-whisper' is not installed. Run: pip install faster-whisper",
              {
                dependency: "faster-whisper",
                installHint: "pip install faster-whisper",
                stderr: stderrText.slice(0, 2048),
              },
            ),
          );
          return;
        }
        reject(
          new PulseError(
            "ERR_HOST_EXECUTION",
            `Whisper sidecar exited with code ${code ?? "null"}: ${stderrText.trim().slice(0, 500)}`,
            { exitCode: code, stderr: stderrText.slice(0, 4096) },
          ),
        );
        return;
      }

      resolve({ stdoutText, stderrText });
    });
  });
}

/**
 * Runs the optional local `faster-whisper` Python sidecar to transcribe an audio/video file
 * with word-level monotonic timestamp enforcement.
 */
export async function transcribeAudio(
  filePath: string,
  opts: TranscribeAudioOptions = {},
): Promise<TranscriptResult> {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "filePath must be a non-empty string without NUL bytes",
    );
  }

  const pythonPath = opts.pythonPath ?? "python";
  const model = opts.model ?? "base";
  const language = opts.language ?? "";

  if (model.length === 0 || model.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "model must be a non-empty string without NUL bytes",
    );
  }
  if (language.includes("\0")) {
    throw new PulseError("ERR_INVALID_PARAMS", "language must not contain NUL bytes");
  }

  const resolvedPath = path.resolve(filePath);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStdoutBytes = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = opts.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "timeoutMs must be a positive finite number");
  }

  const { stdoutText } = await runPythonSidecar(
    pythonPath,
    ["-c", WHISPER_PYTHON_SCRIPT, resolvedPath, model, language],
    {
      spawnImpl: opts.spawnImpl ?? spawn,
      killTreeImpl: opts.killTreeImpl ?? defaultKillProcessTree,
      timeoutMs,
      maxStdoutBytes,
      maxStderrBytes,
      platform: opts.platform ?? process.platform,
    },
  );

  let payload: RawWhisperPayload;
  try {
    payload = JSON.parse(stdoutText.trim()) as RawWhisperPayload;
  } catch (err) {
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      "Whisper sidecar returned invalid JSON output",
      { stdoutSnippet: stdoutText.slice(0, 500) },
      { cause: err },
    );
  }

  const rawSegments = Array.isArray(payload.segments)
    ? (payload.segments as RawWhisperSegment[])
    : [];

  const timingAdjustments: string[] = [];
  const warnings: string[] = [];
  const segments: TranscriptSegment[] = [];

  let prevSegEnd = 0;
  let prevWordEnd = 0;

  for (let i = 0; i < rawSegments.length; i += 1) {
    const rawSeg = rawSegments[i]!;
    const rawSegStart = parseFiniteOrZero(rawSeg.startSec ?? rawSeg.start);
    const rawSegEnd = parseFiniteOrZero(rawSeg.endSec ?? rawSeg.end);

    let segStart = rawSegStart;
    if (segStart < 0) {
      timingAdjustments.push(`Clamped negative segment ${i} startSec from ${segStart}s to 0s`);
      segStart = 0;
    }
    if (segStart < prevSegEnd) {
      timingAdjustments.push(
        `Clamped overlapping segment ${i} startSec from ${segStart}s to ${prevSegEnd}s`,
      );
      segStart = prevSegEnd;
    }

    let segEnd = rawSegEnd;
    if (segEnd < segStart) {
      timingAdjustments.push(
        `Clamped inverted segment ${i} endSec from ${segEnd}s to ${segStart}s`,
      );
      segEnd = segStart;
    }

    const rawWords = Array.isArray(rawSeg.words) ? (rawSeg.words as RawWhisperWord[]) : [];
    const words: TranscriptWord[] = [];

    for (let wIdx = 0; wIdx < rawWords.length; wIdx += 1) {
      const rawWord = rawWords[wIdx]!;
      const wordText = typeof rawWord.word === "string" ? rawWord.word.trim() : "";
      if (wordText.length === 0) {
        warnings.push(`Skipped empty word token in segment ${i} at position ${wIdx}`);
        continue;
      }

      let wStart = parseFiniteOrZero(rawWord.startSec ?? rawWord.start);
      let wEnd = parseFiniteOrZero(rawWord.endSec ?? rawWord.end);

      if (wStart < 0) {
        timingAdjustments.push(
          `Clamped negative word start on segment ${i} word '${wordText}' from ${wStart}s to 0s`,
        );
        wStart = 0;
      }
      if (wStart < prevWordEnd) {
        timingAdjustments.push(
          `Clamped non-monotonic word start on segment ${i} word '${wordText}' from ${wStart}s to ${prevWordEnd}s`,
        );
        wStart = prevWordEnd;
      }
      if (wEnd < wStart) {
        timingAdjustments.push(
          `Clamped inverted word end on segment ${i} word '${wordText}' from ${wEnd}s to ${wStart}s`,
        );
        wEnd = wStart;
      }

      prevWordEnd = wEnd;
      const probability = parseOptionalProbability(rawWord.probability);
      words.push({
        word: wordText,
        startSec: wStart,
        endSec: wEnd,
        ...(probability !== undefined ? { probability } : {}),
      });
    }

    if (prevWordEnd > segEnd) {
      timingAdjustments.push(
        `Extended segment ${i} endSec from ${segEnd}s to ${prevWordEnd}s to enclose clamped words`,
      );
      segEnd = prevWordEnd;
    }

    prevSegEnd = segEnd;
    const noSpeechProb = parseOptionalProbability(rawSeg.noSpeechProb ?? rawSeg.no_speech_prob);
    segments.push({
      index: i,
      startSec: segStart,
      endSec: segEnd,
      text: typeof rawSeg.text === "string" ? rawSeg.text : "",
      ...(noSpeechProb !== undefined ? { noSpeechProb } : {}),
      words,
    });
  }

  let provenance: MediaProvenance;
  if (opts.provenance !== undefined) {
    provenance = MediaProvenanceSchema.parse(opts.provenance);
  } else if (opts.prober !== undefined) {
    provenance = (await opts.prober.probe(resolvedPath)).provenance;
  } else {
    const fileStat = await stat(resolvedPath);
    const fingerprintSha256_64k = await computePartialSha256(resolvedPath);
    provenance = MediaProvenanceSchema.parse({
      schemaVersion: 1,
      path: resolvedPath,
      fingerprintSha256_64k,
      sizeBytes: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      durationSec: prevSegEnd,
      fps: 0,
      timebase: { numerator: 1, denominator: 1000 },
    });
  }

  const detectedLanguage =
    typeof payload.language === "string" && payload.language.trim().length > 0
      ? payload.language.trim()
      : language.trim().length > 0
        ? language.trim()
        : "unknown";

  return TranscriptResultSchema.parse({
    provenance,
    language: detectedLanguage,
    backend: "faster-whisper",
    segments,
    timingAdjustments,
    warnings,
  });
}
