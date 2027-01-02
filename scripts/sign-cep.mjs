#!/usr/bin/env node
/**
 * Clean-room, zero-dependency self-signed CEP signing pipeline for Pulse
 * (`com.pulse.premiere` and `com.pulse.ae`).
 *
 * Usage:
 *   node scripts/sign-cep.mjs --source <cep-dir> --out <bundle.zxp> \
 *     [--cert <file.p12>] [--zxp-cmd <path>] [--zxp-sha256 <hex>] \
 *     [--tsa <url>] [--allow-unsigned-fallback] [--allow-unpinned-binary] [--json]
 *
 * Environment defaults:
 *   PULSE_CEP_CERT_P12_BASE64  Base64-encoded PKCS#12 (.p12) certificate
 *   PULSE_CEP_CERT_PASSWORD    PKCS#12 certificate password
 *   PULSE_ZXPSIGNCMD_PATH      Path to ZXPSignCmd binary
 *   PULSE_ZXPSIGNCMD_SHA256    Expected 64-char hex SHA-256 of ZXPSignCmd binary
 *   PULSE_CEP_TSA_URL          RFC-3161 TSA URL (default: http://timestamp.digicert.com)
 *
 * Exit codes:
 *   0 - signing succeeded (or intentional --allow-unsigned-fallback)
 *   1 - signing, verification, or configuration failure
 *   2 - invalid CLI arguments
 */

import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_TSA_URL = "http://timestamp.digicert.com";

/**
 * Platform map of pinned ZXPSignCmd binary SHA-256 hex digests.
 * Defaults to `null` (fail-closed) because Adobe distributes ZXPSignCmd across
 * multiple versioned/arch artifacts; CI pins the exact downloaded artifact hash
 * via `--zxp-sha256` or `PULSE_ZXPSIGNCMD_SHA256`.
 *
 * @type {Readonly<Record<"win32" | "darwin" | "linux", string | null>>}
 */
export const ZXPSIGNCMD_PINNED_SHA256 = Object.freeze({
  win32: null,
  darwin: null,
  linux: null,
});

export const ENV_CERT_P12_BASE64 = "PULSE_CEP_CERT_P12_BASE64";
export const ENV_CERT_PASSWORD = "PULSE_CEP_CERT_PASSWORD";
export const ENV_ZXPSIGNCMD_PATH = "PULSE_ZXPSIGNCMD_PATH";
export const ENV_ZXPSIGNCMD_SHA256 = "PULSE_ZXPSIGNCMD_SHA256";
export const ENV_TSA_URL = "PULSE_CEP_TSA_URL";

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REDACTED_TOKEN = "[REDACTED]";

class CliUsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function assertSafePathString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty path string`);
  }
  if (value.includes("\0")) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
  return value;
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function computeFileSha256(filePath) {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error(`Expected regular file at ${filePath}`);
  }
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Replaces every non-empty secret value (plus URL-encoded, base64, and whitespace-stripped
 * variants for non-trivial length >= 3, and any `-p12` / password CLI or env values)
 * with `"[REDACTED]"`.
 *
 * @param {string} text
 * @param {readonly (string | undefined)[]} [secrets]
 * @returns {string}
 */
export function redactSecret(text, secrets = []) {
  if (typeof text !== "string" || text.length === 0) {
    return typeof text === "string" ? text : "";
  }

  /** @type {Set<string>} */
  const candidates = new Set();

  if (Array.isArray(secrets)) {
    for (const raw of secrets) {
      if (typeof raw !== "string" || raw.length === 0) {
        continue;
      }
      candidates.add(raw);
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        candidates.add(trimmed);
      }
      const compact = raw.replace(/\s+/g, "");
      if (compact.length >= 3) {
        candidates.add(compact);
      }
      if (raw.length >= 3) {
        try {
          const encoded = encodeURIComponent(raw);
          if (encoded.length >= 3) {
            candidates.add(encoded);
          }
        } catch {
          // Ignore malformed surrogate sequences
        }
        const b64 = Buffer.from(raw, "utf8").toString("base64");
        if (b64.length >= 3) {
          candidates.add(b64);
        }
      }
    }
  }

  const ordered = [...candidates].sort((a, b) => b.length - a.length);
  let result = text;

  for (const secret of ordered) {
    if (secret.length > 0 && result.includes(secret)) {
      result = result.split(secret).join(REDACTED_TOKEN);
    }
  }

  // Defense-in-depth: scrub `-p12`, `--password`, `--cert-password` CLI values
  result = result.replace(
    /(^|[\s"'])(-p12|--(?:cert-)?password)(=|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
    `$1$2$3${REDACTED_TOKEN}`,
  );

  // Defense-in-depth: scrub known Pulse CEP secret env assignments
  result = result.replace(
    /\b(PULSE_CEP_CERT_PASSWORD|PULSE_CEP_CERT_P12_BASE64)(=)(?:"[^"]*"|'[^']*'|\S+)/g,
    `$1$2${REDACTED_TOKEN}`,
  );

  return result;
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function coerceStreamText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  return undefined;
}

/**
 * @param {unknown} err
 * @param {readonly (string | undefined)[]} secrets
 * @param {WeakSet<object>} seen
 * @param {number} depth
 * @returns {Error & { cmd?: string; stdout?: string; stderr?: string; spawnargs?: string[]; code?: string | number; signal?: string; killed?: boolean; errno?: number; cause?: unknown }}
 */
function sanitizeErrorInternal(err, secrets, seen, depth) {
  const isObject = typeof err === "object" && err !== null;
  const rawMessage =
    err instanceof Error
      ? err.message
      : isObject && "message" in err && typeof err.message === "string"
        ? err.message
        : String(err);

  /** @type {Error & { cmd?: string; stdout?: string; stderr?: string; spawnargs?: string[]; code?: string | number; signal?: string; killed?: boolean; errno?: number; cause?: unknown }} */
  const sanitized = new Error(redactSecret(rawMessage, secrets));

  if (err instanceof Error && typeof err.name === "string" && err.name.length > 0) {
    sanitized.name = err.name;
  }

  if (err instanceof Error && typeof err.stack === "string") {
    sanitized.stack = redactSecret(err.stack, secrets);
  }

  if (!isObject) {
    return sanitized;
  }

  if (seen.has(err)) {
    return sanitized;
  }
  seen.add(err);

  /** @type {Record<string, unknown>} */
  const record = /** @type {Record<string, unknown>} */ (err);

  if (typeof record.code === "string" || typeof record.code === "number") {
    sanitized.code = record.code;
  }
  if (typeof record.signal === "string") {
    sanitized.signal = record.signal;
  }
  if (typeof record.killed === "boolean") {
    sanitized.killed = record.killed;
  }
  if (typeof record.errno === "number") {
    sanitized.errno = record.errno;
  }
  if (typeof record.cmd === "string") {
    sanitized.cmd = redactSecret(record.cmd, secrets);
  }

  const rawStdout = coerceStreamText(record.stdout);
  if (rawStdout !== undefined) {
    sanitized.stdout = redactSecret(rawStdout, secrets);
  }

  const rawStderr = coerceStreamText(record.stderr);
  if (rawStderr !== undefined) {
    sanitized.stderr = redactSecret(rawStderr, secrets);
  }

  if (Array.isArray(record.spawnargs)) {
    const scrubbedArgs = record.spawnargs.map((arg) => redactSecret(String(arg), secrets));
    const signIndex = scrubbedArgs.indexOf("-sign");
    if (signIndex !== -1 && signIndex + 4 < scrubbedArgs.length) {
      scrubbedArgs[signIndex + 4] = REDACTED_TOKEN;
    }
    sanitized.spawnargs = scrubbedArgs;
  }

  if ("cause" in record && record.cause !== undefined && depth < 4) {
    sanitized.cause = sanitizeErrorInternal(record.cause, secrets, seen, depth + 1);
  }

  return sanitized;
}

/**
 * Scrubs `message`, `cmd`, `stdout`, `stderr`, `spawnargs`, `stack`, and `cause`
 * from a child-process error so `.p12` passwords and temporary cert details never
 * leak into logs.
 *
 * @param {unknown} err
 * @param {readonly (string | undefined)[]} [secrets]
 */
export function sanitizeProcessError(err, secrets = []) {
  return sanitizeErrorInternal(err, secrets, new WeakSet(), 0);
}

/**
 * Computes the SHA-256 hex digest of `binaryPath` and verifies it matches
 * `expectedSha256` (64-char hex, case-insensitive). Fails closed on invalid
 * expected hash, unreadable binary, or digest mismatch.
 *
 * @param {string} binaryPath
 * @param {string} expectedSha256
 * @returns {Promise<{ sha256: string; matched: boolean }>}
 */
export async function verifyBinarySha256(binaryPath, expectedSha256) {
  const safePath = assertSafePathString(binaryPath, "binaryPath");
  if (typeof expectedSha256 !== "string" || !SHA256_HEX_RE.test(expectedSha256.trim())) {
    throw new Error("expectedSha256 must be a valid 64-char hexadecimal SHA-256 digest");
  }

  const normalizedExpected = expectedSha256.trim().toLowerCase();
  const resolvedBinaryPath = path.resolve(safePath);
  const actualSha256 = await computeFileSha256(resolvedBinaryPath);

  const expectedBuf = Buffer.from(normalizedExpected, "utf8");
  const actualBuf = Buffer.from(actualSha256, "utf8");
  const matched =
    expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);

  if (!matched) {
    throw new Error(
      `ZXPSignCmd binary SHA-256 mismatch for ${resolvedBinaryPath}: expected ${normalizedExpected}, got ${actualSha256}`,
    );
  }

  return { sha256: actualSha256, matched: true };
}

/**
 * Validates and decodes a base64-encoded `.p12` certificate into a `0o600` temp
 * file inside `tempDir`. Always call the returned `cleanup()` inside `finally`.
 *
 * @param {string} base64Content
 * @param {string} tempDir
 * @returns {Promise<{ certPath: string; cleanup: () => Promise<void> }>}
 */
export async function decodeBase64P12ToTempFile(base64Content, tempDir) {
  if (typeof base64Content !== "string") {
    throw new Error("Certificate base64 payload must be a non-empty string");
  }
  const safeTempDir = assertSafePathString(tempDir, "tempDir");

  const cleaned = base64Content.replace(/\s+/g, "");
  if (cleaned.length === 0 || !STRICT_BASE64_RE.test(cleaned)) {
    throw new Error("Certificate base64 payload is empty or invalid base64");
  }

  const decoded = Buffer.from(cleaned, "base64");
  if (decoded.byteLength === 0) {
    throw new Error("Certificate base64 payload decoded to zero bytes");
  }

  const certPath = path.join(path.resolve(safeTempDir), `pulse-cep-cert-${randomUUID()}.p12`);
  try {
    await writeFile(certPath, decoded, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      await chmod(certPath, 0o600);
    }
  } finally {
    decoded.fill(0);
  }

  let cleanedUp = false;
  const cleanup = async () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;

    try {
      const info = await stat(certPath);
      if (info.isFile() && info.size > 0) {
        const handle = await open(certPath, "r+");
        try {
          await handle.write(Buffer.alloc(info.size), 0, info.size, 0);
        } finally {
          await handle.close();
        }
      }
    } catch {
      // File already removed or inaccessible; proceed to unlink
    }

    try {
      await unlink(certPath);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code !== "ENOENT") {
        throw err;
      }
    }
  };

  return { certPath, cleanup };
}

/**
 * Default child-process invoker — strictly uses `execFile` with `shell: false`.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ shell: boolean; windowsHide?: boolean }} opts
 * @returns {Promise<{ stdout: string; stderr: string }>}
 */
function defaultExecFile(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...opts, shell: false, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const procErr = /** @type {Error & { stdout?: string; stderr?: string }} */ (error);
        if (procErr.stdout === undefined) {
          procErr.stdout = String(stdout ?? "");
        }
        if (procErr.stderr === undefined) {
          procErr.stderr = String(stderr ?? "");
        }
        reject(procErr);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/**
 * @param {string | null | undefined} tsaUrl
 * @returns {string | null}
 */
function normalizeTsaUrl(tsaUrl) {
  if (tsaUrl === undefined) {
    return DEFAULT_TSA_URL;
  }
  if (tsaUrl === null || tsaUrl === "") {
    return null;
  }
  if (typeof tsaUrl !== "string") {
    throw new Error("tsaUrl must be a string, empty string, or null");
  }
  const trimmed = tsaUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.includes("\0") || !/^https?:\/\/\S+$/i.test(trimmed)) {
    throw new Error(`Invalid TSA URL: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Signs a CEP extension bundle directory into a `.zxp` archive using `ZXPSignCmd`.
 *
 * @param {{
 *   sourceDir: string;
 *   outputZxpPath: string;
 *   unpackDir?: string;
 *   certPath?: string;
 *   certBase64?: string;
 *   certPassword?: string;
 *   zxpSignCmdPath?: string;
 *   expectedZxpSha256?: string;
 *   allowUnpinnedBinary?: boolean;
 *   tsaUrl?: string | null;
 *   allowUnsignedFallback?: boolean;
 *   execFileImpl?: (file: string, args: string[], opts: { shell: boolean; windowsHide?: boolean }) => Promise<{ stdout: string; stderr: string }>;
 * }} options
 */
export async function signCepBundle(options) {
  if (!options || typeof options !== "object") {
    throw new Error("signCepBundle options object is required");
  }

  const safeSourceDir = assertSafePathString(options.sourceDir, "sourceDir");
  const safeOutputZxpPath = assertSafePathString(options.outputZxpPath, "outputZxpPath");

  if (options.unpackDir !== undefined) {
    assertSafePathString(options.unpackDir, "unpackDir");
  }

  const resolvedSourceDir = path.resolve(safeSourceDir);
  const resolvedOutputZxp = path.resolve(safeOutputZxpPath);

  // Verify CEP bundle structure (`CSXS/manifest.xml`) before anything else
  const manifestPath = path.join(resolvedSourceDir, "CSXS", "manifest.xml");
  let manifestStat;
  try {
    manifestStat = await stat(manifestPath);
  } catch {
    throw new Error(`Invalid CEP bundle: missing CSXS/manifest.xml in ${resolvedSourceDir}`);
  }
  if (!manifestStat.isFile()) {
    throw new Error(`Invalid CEP bundle: CSXS/manifest.xml is not a file in ${resolvedSourceDir}`);
  }

  const hasCertPath = typeof options.certPath === "string" && options.certPath.trim().length > 0;
  const hasCertBase64 =
    typeof options.certBase64 === "string" && options.certBase64.trim().length > 0;
  const hasBinary =
    typeof options.zxpSignCmdPath === "string" && options.zxpSignCmdPath.trim().length > 0;

  if ((!hasCertPath && !hasCertBase64) || !hasBinary) {
    /** @type {string[]} */
    const warnings = [];
    if (!hasCertPath && !hasCertBase64) {
      warnings.push(
        `No CEP signing certificate configured (provide certPath/--cert or ${ENV_CERT_P12_BASE64}).`,
      );
    }
    if (!hasBinary) {
      warnings.push(
        `No ZXPSignCmd binary configured (provide zxpSignCmdPath/--zxp-cmd or ${ENV_ZXPSIGNCMD_PATH}).`,
      );
    }

    if (options.allowUnsignedFallback === true) {
      return {
        signed: false,
        mode: "unsigned_dev_fallback",
        sourceDir: resolvedSourceDir,
        outputZxpPath: null,
        warnings,
      };
    }

    throw new Error(
      `CEP signing failed (fail-closed): ${warnings.join(" ")} Pass allowUnsignedFallback / --allow-unsigned-fallback for unsigned local dev builds.`,
    );
  }

  if (typeof options.certPassword !== "string" || options.certPassword.length === 0) {
    throw new Error(
      `CEP signing certificate password is required (provide certPassword or ${ENV_CERT_PASSWORD}).`,
    );
  }

  const effectiveTsaUrl = normalizeTsaUrl(options.tsaUrl);
  const safeBinaryPath = assertSafePathString(options.zxpSignCmdPath, "zxpSignCmdPath");
  const resolvedBinaryPath = path.resolve(safeBinaryPath);

  // Pin & verify ZXPSignCmd SHA-256 BEFORE staging secrets or spawning the binary
  const platformKey = /** @type {"win32" | "darwin" | "linux"} */ (process.platform);
  const pinnedHash =
    typeof options.expectedZxpSha256 === "string" && options.expectedZxpSha256.trim().length > 0
      ? options.expectedZxpSha256.trim()
      : (ZXPSIGNCMD_PINNED_SHA256[platformKey] ?? null);

  let binarySha256;
  if (pinnedHash !== null) {
    const verified = await verifyBinarySha256(resolvedBinaryPath, pinnedHash);
    binarySha256 = verified.sha256;
  } else if (options.allowUnpinnedBinary === true) {
    binarySha256 = await computeFileSha256(resolvedBinaryPath);
  } else {
    throw new Error(
      `Missing pinned SHA-256 for ZXPSignCmd binary (${resolvedBinaryPath}). Provide expectedZxpSha256 / --zxp-sha256 / ${ENV_ZXPSIGNCMD_SHA256} (or explicitly set allowUnpinnedBinary: true).`,
    );
  }

  const execImpl = options.execFileImpl ?? defaultExecFile;

  /** @type {string | null} */
  let stagedTempDir = null;
  /** @type {(() => Promise<void>) | null} */
  let tempCertCleanup = null;
  /** @type {string | null} */
  let resolvedCertPath = null;

  try {
    if (hasCertPath) {
      const safeCertPath = assertSafePathString(options.certPath, "certPath");
      resolvedCertPath = path.resolve(safeCertPath);
      const certStat = await stat(resolvedCertPath);
      if (!certStat.isFile()) {
        throw new Error(`Certificate path is not a regular file: ${resolvedCertPath}`);
      }
    } else {
      stagedTempDir = await mkdtemp(path.join(tmpdir(), "pulse-cep-sign-"));
      if (process.platform !== "win32") {
        await chmod(stagedTempDir, 0o700);
      }
      const staged = await decodeBase64P12ToTempFile(
        /** @type {string} */ (options.certBase64),
        stagedTempDir,
      );
      resolvedCertPath = staged.certPath;
      tempCertCleanup = staged.cleanup;
    }

    // Prepare output parent directory and remove any stale .zxp only after cert validation succeeds
    await mkdir(path.dirname(resolvedOutputZxp), { recursive: true });
    await rm(resolvedOutputZxp, { force: true });

    const args = [
      "-sign",
      resolvedSourceDir,
      resolvedOutputZxp,
      resolvedCertPath,
      options.certPassword,
      ...(effectiveTsaUrl ? ["-tsa", effectiveTsaUrl] : []),
    ];

    try {
      await execImpl(resolvedBinaryPath, args, { shell: false, windowsHide: true });
    } catch (err) {
      throw sanitizeProcessError(err, [
        options.certPassword,
        options.certBase64,
        stagedTempDir ? resolvedCertPath : undefined,
        stagedTempDir ?? undefined,
      ]);
    }

    let outputStat;
    try {
      outputStat = await stat(resolvedOutputZxp);
    } catch {
      throw new Error(`ZXPSignCmd completed but did not produce ${resolvedOutputZxp}`);
    }
    if (!outputStat.isFile() || outputStat.size <= 0) {
      throw new Error(`Signed ZXP output must be a non-empty file: ${resolvedOutputZxp}`);
    }

    const zxpSha256 = await computeFileSha256(resolvedOutputZxp);

    return {
      signed: true,
      mode: "signed_zxp",
      sourceDir: resolvedSourceDir,
      outputZxpPath: resolvedOutputZxp,
      zxpSha256,
      binarySha256,
      tsaUrl: effectiveTsaUrl,
      warnings: [],
    };
  } finally {
    if (tempCertCleanup) {
      await tempCertCleanup().catch(() => {});
    }
    if (stagedTempDir) {
      await rm(stagedTempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let sourceDir = "";
  let outputZxpPath = "";
  let certPath = "";
  let zxpSignCmdPath = "";
  let expectedZxpSha256 = "";
  /** @type {string | undefined} */
  let tsaUrl;
  let allowUnsignedFallback = false;
  let allowUnpinnedBinary = false;
  let json = false;
  let help = false;

  /**
   * @param {string} flag
   * @param {number} index
   */
  function requireValue(flag, index) {
    if (index + 1 >= argv.length) {
      throw new CliUsageError(`Missing value for ${flag}`);
    }
    return argv[index + 1];
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source") {
      sourceDir = requireValue("--source", i);
      i += 1;
    } else if (arg.startsWith("--source=")) {
      sourceDir = arg.slice("--source=".length);
    } else if (arg === "--out") {
      outputZxpPath = requireValue("--out", i);
      i += 1;
    } else if (arg.startsWith("--out=")) {
      outputZxpPath = arg.slice("--out=".length);
    } else if (arg === "--cert") {
      certPath = requireValue("--cert", i);
      i += 1;
    } else if (arg.startsWith("--cert=")) {
      certPath = arg.slice("--cert=".length);
    } else if (arg === "--zxp-cmd") {
      zxpSignCmdPath = requireValue("--zxp-cmd", i);
      i += 1;
    } else if (arg.startsWith("--zxp-cmd=")) {
      zxpSignCmdPath = arg.slice("--zxp-cmd=".length);
    } else if (arg === "--zxp-sha256") {
      expectedZxpSha256 = requireValue("--zxp-sha256", i);
      i += 1;
    } else if (arg.startsWith("--zxp-sha256=")) {
      expectedZxpSha256 = arg.slice("--zxp-sha256=".length);
    } else if (arg === "--tsa") {
      tsaUrl = requireValue("--tsa", i);
      i += 1;
    } else if (arg.startsWith("--tsa=")) {
      tsaUrl = arg.slice("--tsa=".length);
    } else if (arg === "--allow-unsigned-fallback") {
      allowUnsignedFallback = true;
    } else if (arg === "--allow-unpinned-binary") {
      allowUnpinnedBinary = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new CliUsageError(`Unknown option or unexpected argument: ${arg}`);
    }
  }

  if (help) {
    return {
      help: true,
      sourceDir,
      outputZxpPath,
      certPath,
      zxpSignCmdPath,
      expectedZxpSha256,
      tsaUrl,
      allowUnsignedFallback,
      allowUnpinnedBinary,
      json,
    };
  }

  if (!sourceDir.trim() || !outputZxpPath.trim()) {
    throw new CliUsageError("Both --source <cep-dir> and --out <bundle.zxp> are required");
  }

  return {
    help: false,
    sourceDir,
    outputZxpPath,
    certPath,
    zxpSignCmdPath,
    expectedZxpSha256,
    tsaUrl,
    allowUnsignedFallback,
    allowUnpinnedBinary,
    json,
  };
}

const USAGE_TEXT = [
  "Usage: node scripts/sign-cep.mjs --source <cep-dir> --out <bundle.zxp> [options]",
  "",
  "Options:",
  "  --source <dir>             CEP bundle directory containing CSXS/manifest.xml",
  "  --out <file.zxp>           Destination signed .zxp archive path",
  "  --cert <file.p12>          Local PKCS#12 certificate (overrides PULSE_CEP_CERT_P12_BASE64)",
  "  --zxp-cmd <path>           Path to ZXPSignCmd binary (default: PULSE_ZXPSIGNCMD_PATH)",
  "  --zxp-sha256 <hex>         Expected 64-char SHA-256 of ZXPSignCmd (default: PULSE_ZXPSIGNCMD_SHA256)",
  `  --tsa <url>                RFC-3161 TSA URL (default: PULSE_CEP_TSA_URL or ${DEFAULT_TSA_URL}; pass "" to omit)`,
  "  --allow-unsigned-fallback  Return unsigned_dev_fallback instead of failing when secrets/binary are absent",
  "  --allow-unpinned-binary    Explicit opt-out from pinned ZXPSignCmd SHA-256 verification",
  "  --json                     Emit machine-readable JSON output",
  "  -h, --help                 Show this help message",
].join("\n");

/**
 * CLI entrypoint.
 * Returns exit code `0` (success), `1` (signing/verification error), or `2` (invalid CLI args).
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const envCertBase64 = process.env[ENV_CERT_P12_BASE64];
  const envCertPassword = process.env[ENV_CERT_PASSWORD];
  const envZxpCmd = process.env[ENV_ZXPSIGNCMD_PATH];
  const envZxpSha256 = process.env[ENV_ZXPSIGNCMD_SHA256];
  const envTsaUrl = process.env[ENV_TSA_URL];

  const secretsToRedact = [envCertPassword, envCertBase64];
  let json = argv.includes("--json");

  try {
    const parsed = parseCliArgs(argv);
    json = parsed.json;

    if (parsed.help) {
      process.stdout.write(`${USAGE_TEXT}\n`);
      return 0;
    }

    const trimmedEnvTsa =
      typeof envTsaUrl === "string" && envTsaUrl.trim().length > 0 ? envTsaUrl.trim() : undefined;
    const effectiveTsaUrl = parsed.tsaUrl !== undefined ? parsed.tsaUrl : trimmedEnvTsa;

    const result = await signCepBundle({
      sourceDir: parsed.sourceDir,
      outputZxpPath: parsed.outputZxpPath,
      certPath: parsed.certPath || undefined,
      certBase64: parsed.certPath ? undefined : envCertBase64,
      certPassword: envCertPassword,
      zxpSignCmdPath: parsed.zxpSignCmdPath || envZxpCmd,
      expectedZxpSha256: parsed.expectedZxpSha256 || envZxpSha256,
      allowUnpinnedBinary: parsed.allowUnpinnedBinary,
      tsaUrl: effectiveTsaUrl,
      allowUnsignedFallback: parsed.allowUnsignedFallback,
    });

    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.signed) {
      process.stdout.write(
        `Signed CEP bundle ${result.sourceDir} -> ${result.outputZxpPath} (sha256=${result.zxpSha256})\n`,
      );
    } else {
      process.stdout.write(
        `Unsigned dev fallback for ${result.sourceDir}: ${result.warnings.join(" ")}\n`,
      );
    }

    return 0;
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const safeMessage = redactSecret(rawMessage, secretsToRedact);
    const exitCode = err instanceof CliUsageError ? 2 : 1;

    if (json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: safeMessage })}\n`);
    } else {
      process.stderr.write(`Error: ${safeMessage}\n`);
    }
    return exitCode;
  }
}

function isMainModule() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) {
    return false;
  }
  const entryPath = path.resolve(process.argv[1]);
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === selfPath.toLowerCase();
  }
  return entryPath === selfPath;
}

if (isMainModule()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const safe = redactSecret(err instanceof Error ? err.message : String(err), [
        process.env[ENV_CERT_PASSWORD],
        process.env[ENV_CERT_P12_BASE64],
      ]);
      process.stderr.write(`Error: ${safe}\n`);
      process.exitCode = 1;
    },
  );
}
