import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { PulseError } from "@pulse/protocol";

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type KillTreeFn = (child: ChildProcess, platform: NodeJS.Platform) => void | Promise<void>;

export interface FfmpegRunnerOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  spawnImpl?: SpawnFn;
  killTreeImpl?: KillTreeFn;
  defaultTimeoutMs?: number;
  defaultMaxStdoutBytes?: number;
  defaultMaxStderrBytes?: number;
  platform?: NodeJS.Platform;
}

export interface RunOptions {
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  cwd?: string;
  signal?: AbortSignal;
}

export interface RunResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  stdoutText: string;
  stderrText: string;
  durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 8 * 1024 * 1024;

function escapeWindowsRest(segment: string): string {
  // Two-level unquoted FFmpeg filtergraph escaping on Windows:
  // colons and single quotes are double-escaped so they survive both filtergraph
  // and filter option parsing; filtergraph delimiters are single-escaped.
  let out = "";
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === ":") {
      out += "\\\\:";
    } else if (ch === "'") {
      out += "\\\\'";
    } else if (ch === "," || ch === ";" || ch === "[" || ch === "]") {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function escapePosixPath(filePath: string): string {
  let out = "";
  for (let i = 0; i < filePath.length; i += 1) {
    const ch = filePath[i]!;
    if (ch === "'") {
      out += "'\\''";
    } else if (ch === "\\" || ch === ":" || ch === "," || ch === ";" || ch === "[" || ch === "]") {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return `'${out}'`;
}

/**
 * Escapes a filesystem path for safe inclusion in an FFmpeg filtergraph argument.
 *
 * On Windows (`win32`), produces an unquoted path with forward slashes and
 * double-escaped drive/embedded colons (`C\\:/dir/sub\\:1.ass`), matching
 * FFmpeg 7.x Windows filtergraph parsing rules. On POSIX, escapes special
 * filter characters and single quotes inside single-quoted literal tokens.
 */
export function escapeFfmpegFilterPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Filter path must be a non-empty string without NUL bytes",
    );
  }

  if (platform === "win32") {
    const normalized = filePath.replace(/\\/g, "/");
    const driveMatch = /^([A-Za-z]):(.*)$/.exec(normalized);
    if (driveMatch !== null) {
      const drive = driveMatch[1]!;
      const rest = driveMatch[2]!;
      return `${drive}\\\\:${escapeWindowsRest(rest)}`;
    }
    return escapeWindowsRest(normalized);
  }

  return escapePosixPath(filePath);
}

/**
 * Validates that a numeric parameter intended for an FFmpeg filter/flag is finite
 * and formats it cleanly as a string.
 */
export function sanitizeFfmpegNumber(value: number, label: string): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PulseError("ERR_INVALID_PARAMS", `${label} must be a finite number`, {
      label,
      value: String(value),
    });
  }
  return Object.is(value, -0) ? "0" : String(value);
}

/**
 * Default orphan-proof process-tree termination helper.
 * On Windows, waits for `taskkill /PID <pid> /T /F` (`shell: false`) to finish
 * (up to `fallbackMs`, unref'd) before falling back to `child.kill("SIGKILL")`
 * if the root process is still running, avoiding the race that leaves grandchild
 * processes orphaned.
 */
export function defaultKillProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: SpawnFn = spawn,
  fallbackMs: number = 500,
): Promise<void> {
  const killDirectIfRunning = (): void => {
    if (child.exitCode !== null || child.signalCode !== null || child.killed) {
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Ignore errors when process is already terminated
    }
  };

  if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    return new Promise<void>((resolve) => {
      let done = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (): void => {
        if (done) return;
        done = true;
        if (fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
        }
        killDirectIfRunning();
        resolve();
      };

      try {
        const killer = spawnImpl("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        fallbackTimer = setTimeout(finish, fallbackMs);
        fallbackTimer.unref?.();
        killer.once("close", finish);
        killer.once("error", finish);
      } catch {
        finish();
      }
    });
  }

  killDirectIfRunning();
  return Promise.resolve();
}

function validateArgsNoNul(args: readonly string[]): void {
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new PulseError("ERR_INVALID_PARAMS", "Process arguments must not contain NUL bytes");
    }
  }
}

export class FfmpegRunner {
  private readonly ffmpegPath: string;
  private readonly ffprobePath: string;
  private readonly spawnImpl: SpawnFn;
  private readonly killTreeImpl: KillTreeFn;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxStdoutBytes: number;
  private readonly defaultMaxStderrBytes: number;
  private readonly platform: NodeJS.Platform;

  constructor(options: FfmpegRunnerOptions = {}) {
    this.ffmpegPath = options.ffmpegPath ?? "ffmpeg";
    this.ffprobePath = options.ffprobePath ?? "ffprobe";
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.killTreeImpl = options.killTreeImpl ?? defaultKillProcessTree;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxStdoutBytes = options.defaultMaxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
    this.defaultMaxStderrBytes = options.defaultMaxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    this.platform = options.platform ?? process.platform;
  }

  async runFfmpeg(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    validateArgsNoNul(args);
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "-protocol_whitelist") {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          "Callers may not override -protocol_whitelist; FfmpegRunner enforces file,pipe",
        );
      }
    }

    const hardenedArgs = ["-nostdin", "-protocol_whitelist", "file,pipe", ...args];
    return this.execute(this.ffmpegPath, "ffmpeg", hardenedArgs, opts);
  }

  async runFfprobe(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    validateArgsNoNul(args);
    return this.execute(this.ffprobePath, "ffprobe", args, opts);
  }

  async checkAvailability(): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
    const [ffmpeg, ffprobe] = await Promise.all([
      this.runFfmpeg(["-version"], { timeoutMs: 5_000 })
        .then(() => true)
        .catch(() => false),
      this.runFfprobe(["-version"], { timeoutMs: 5_000 })
        .then(() => true)
        .catch(() => false),
    ]);
    return { ffmpeg, ffprobe };
  }

  private execute(
    binary: string,
    binaryLabel: "ffmpeg" | "ffprobe",
    args: readonly string[],
    opts: RunOptions,
  ): Promise<RunResult> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const maxStdoutBytes = opts.maxStdoutBytes ?? this.defaultMaxStdoutBytes;
    const maxStderrBytes = opts.maxStderrBytes ?? this.defaultMaxStderrBytes;

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "timeoutMs must be a positive finite number");
    }
    if (!Number.isFinite(maxStdoutBytes) || maxStdoutBytes <= 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "maxStdoutBytes must be a positive finite number");
    }
    if (!Number.isFinite(maxStderrBytes) || maxStderrBytes <= 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "maxStderrBytes must be a positive finite number");
    }

    if (opts.signal?.aborted) {
      return Promise.reject(
        new PulseError("ERR_TIMEOUT", `${binaryLabel} execution aborted before spawn`, { binary }),
      );
    }

    return new Promise<RunResult>((resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const child = this.spawnImpl(binary, args, {
        shell: false,
        windowsHide: true,
        cwd: opts.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const cleanup = (): void => {
        clearTimeout(timer);
        if (opts.signal) {
          opts.signal.removeEventListener("abort", onAbort);
        }
      };

      const failAndKill = (err: PulseError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        void Promise.resolve(this.killTreeImpl(child, this.platform)).catch(() => {
          // Ignore kill errors during failure handling
        });
        reject(err);
      };

      const onAbort = (): void => {
        failAndKill(
          new PulseError("ERR_TIMEOUT", `${binaryLabel} execution aborted by signal`, { binary }),
        );
      };

      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        failAndKill(
          new PulseError("ERR_TIMEOUT", `${binaryLabel} timed out after ${timeoutMs}ms`, {
            binary,
            timeoutMs,
          }),
        );
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stdoutBytes += buf.length;
        if (stdoutBytes > maxStdoutBytes) {
          failAndKill(
            new PulseError(
              "ERR_HOST_EXECUTION",
              `${binaryLabel} stdout exceeded max limit of ${maxStdoutBytes} bytes`,
              { binary, maxStdoutBytes, receivedBytes: stdoutBytes },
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
        if (stderrBytes > maxStderrBytes) {
          failAndKill(
            new PulseError(
              "ERR_HOST_EXECUTION",
              `${binaryLabel} stderr exceeded max limit of ${maxStderrBytes} bytes`,
              { binary, maxStderrBytes, receivedBytes: stderrBytes },
            ),
          );
          return;
        }
        stderrChunks.push(buf);
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err.code === "ENOENT") {
          reject(
            new PulseError(
              "ERR_DEPENDENCY_MISSING",
              `${binaryLabel} binary not found (${binary}). Install FFmpeg and ensure it is available on PATH.`,
              { binary, code: "ENOENT" },
              { cause: err },
            ),
          );
          return;
        }
        reject(
          new PulseError(
            "ERR_HOST_EXECUTION",
            `Failed to spawn ${binaryLabel}: ${err.message}`,
            { binary, code: err.code },
            { cause: err },
          ),
        );
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const durationMs = Date.now() - startedAt;
        const stdout = Buffer.concat(stdoutChunks);
        const stderr = Buffer.concat(stderrChunks);
        const stdoutText = stdout.toString("utf8");
        const stderrText = stderr.toString("utf8");

        if (code !== 0) {
          const snippet = stderrText.trim().slice(0, 500);
          reject(
            new PulseError(
              "ERR_HOST_EXECUTION",
              `${binaryLabel} exited with code ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}${snippet ? `: ${snippet}` : ""}`,
              {
                binary,
                exitCode: code,
                signal,
                stderr: stderrText.slice(0, 4096),
              },
            ),
          );
          return;
        }

        resolve({
          exitCode: 0,
          stdout,
          stderr,
          stdoutText,
          stderrText,
          durationMs,
        });
      });
    });
  }
}
