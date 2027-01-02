#!/usr/bin/env node
/**
 * Isolated Consumer Smoke Test for Pulse MCP Packages & Live Stdio Servers.
 *
 * Pure Node.js ESM (`>= 20`) using only Node built-ins + the workspace's
 * already-installed `@modelcontextprotocol/sdk` (`Client` + `StdioClientTransport`).
 *
 * Verifies:
 *   1. `pnpm pack` / `npm pack` tarball generation and pure-Node 512-byte POSIX
 *      tarball hygiene inspection for `@pulse/ae-mcp`, `@pulse/premiere-mcp`,
 *      and `@pulse/cli` (non-empty, required `package/dist/cli.js` and
 *      `package/package.json`, zero forbidden internal/secret files).
 *   2. Live `StdioClientTransport` MCP `initialize` + `tools/list` handshakes
 *      against built `@pulse/ae-mcp` (exact 28 tools) and `@pulse/premiere-mcp`
 *      (exact 33 tools) using an isolated nonexistent discovery file so live
 *      ports `19421`/`19422` and real user endpoints are never touched.
 *
 * Usage:
 *   node scripts/smoke-consumer.mjs [--skip-pack] [--timeout-ms <ms>] [--json]
 *
 * Exit codes:
 *   0 - all consumer smoke checks passed
 *   1 - smoke test failure
 *   2 - invalid CLI arguments
 */

import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { verifyZipArchive } from "./build-uxp-ccx.mjs";
import { packageMcpBundle } from "./package-release-artifacts.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TIMEOUT_MS = 20_000;

export const EXPECTED_AE_TOOL_COUNT = 28;
export const EXPECTED_PREMIERE_TOOL_COUNT = 33;

export const REQUIRED_AE_TOOLS = Object.freeze([
  "ae_health_check",
  "ae_layout",
  "ae_shape_ops",
  "ae_scene_3d",
  "ae_list_fonts",
  "ae_sample_comp",
  "ae_capture_clip",
  "ae_essential_graphics",
]);

export const REQUIRED_PREMIERE_TOOLS = Object.freeze([
  "premiere_health_check",
  "premiere_duck_music",
  "premiere_capture_clip",
  "premiere_batch_execute",
]);

export const DEFAULT_REQUIRED_TAR_ENTRIES = Object.freeze([
  "package/package.json",
  "package/dist/cli.js",
]);

const FORBIDDEN_TAR_PATTERNS = [
  /(?:^|\/)research(?:\/|$)/i,
  /(?:^|\/)\.superpowers(?:\/|$)/i,
  /(?:^|\/)docs\/superpowers(?:\/|$)/i,
  /\.p12$/i,
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /\.dpapi$/i,
];

const USAGE_TEXT = [
  "Usage: node scripts/smoke-consumer.mjs [--skip-pack] [--mcpb-dir <dir>] [--timeout-ms <ms>] [--json]",
  "",
  "Options:",
  "  --skip-pack          Skip pnpm/npm pack tarball checks; run MCP stdio + .mcpb handshakes only",
  "  --mcpb-dir <dir>     Directory containing built pulse-ae-mcp-v*.mcpb & pulse-premiere-mcp-v*.mcpb",
  "  --timeout-ms <ms>    Per-server MCP handshake timeout in milliseconds (default: 20000)",
  "  --repo-root <dir>    Pulse monorepo root (default: auto-detected)",
  "  --json               Emit machine-readable JSON output",
  "  -h, --help           Show this help message",
].join("\n");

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
 * Normalizes a tar entry name to POSIX slashes without leading `./`.
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeTarName(raw) {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Reads a NUL-terminated UTF-8 string slice from a 512-byte tar header block.
 *
 * @param {Buffer} block
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
function readTarString(block, start, length) {
  const slice = block.subarray(start, start + length);
  const nulIndex = slice.indexOf(0);
  const end = nulIndex >= 0 ? nulIndex : slice.length;
  return slice.subarray(0, end).toString("utf8");
}

/**
 * Parses a POSIX tar octal (or base-256) numeric field.
 *
 * @param {Buffer} block
 * @param {number} start
 * @param {number} length
 * @returns {number}
 */
function readTarOctal(block, start, length) {
  const first = block[start] ?? 0;
  if ((first & 0x80) !== 0) {
    // GNU/POSIX base-256 big-endian integer
    let value = 0;
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + (block[start + i] ?? 0);
    }
    return value;
  }

  const raw = readTarString(block, start, length).trim();
  if (raw.length === 0) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar numeric field: '${raw}'`);
  }
  return parsed;
}

/**
 * Checks whether a 512-byte tar block is all zeroes (end-of-archive marker).
 *
 * @param {Buffer} block
 * @returns {boolean}
 */
function isZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

/**
 * Parses a PAX extended header (`<len> <key>=<value>\n`) for `path` overrides
 * using byte offsets per POSIX.1-2001 (where `<len>` is measured in octets).
 *
 * @param {Buffer} payload
 * @returns {string | null}
 */
function parsePaxPath(payload) {
  let offset = 0;
  while (offset < payload.length) {
    const spaceIdx = payload.indexOf(0x20, offset);
    if (spaceIdx < 0) {
      break;
    }
    const lenText = payload.subarray(offset, spaceIdx).toString("ascii");
    if (!/^\d+$/.test(lenText)) {
      break;
    }
    const recordLen = Number.parseInt(lenText, 10);
    if (!Number.isFinite(recordLen) || recordLen <= spaceIdx - offset + 1) {
      break;
    }
    const recordEnd = offset + recordLen;
    if (recordEnd > payload.length) {
      break;
    }
    const record = payload.subarray(spaceIdx + 1, recordEnd).toString("utf8");
    if (record.startsWith("path=")) {
      return record.slice("path=".length).replace(/\n$/, "");
    }
    offset = recordEnd;
  }
  return null;
}

/**
 * Pure-Node 512-byte POSIX/USTAR/PAX/GNU-LongName tar header scanner.
 *
 * @param {Buffer | Uint8Array} tarBuffer
 * @returns {string[]}
 */
export function parseTarEntryNames(tarBuffer) {
  const buf = Buffer.isBuffer(tarBuffer)
    ? tarBuffer
    : Buffer.from(tarBuffer.buffer, tarBuffer.byteOffset, tarBuffer.byteLength);

  /** @type {string[]} */
  const entries = [];
  /** @type {string | null} */
  let nextLongName = null;
  /** @type {string | null} */
  let nextPaxPath = null;
  let offset = 0;

  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    offset += 512;

    if (isZeroBlock(header)) {
      break;
    }

    const size = readTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const nameField = readTarString(header, 0, 100);
    const prefixField = readTarString(header, 345, 155);
    const dataEnd = offset + size;

    if (dataEnd > buf.length) {
      throw new Error(`Truncated tar entry '${nameField}' (size=${size})`);
    }

    const payload = buf.subarray(offset, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    if (typeFlag === "L") {
      nextLongName = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeFlag === "x") {
      nextPaxPath = parsePaxPath(payload);
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }

    let fullName = nextPaxPath ?? nextLongName;
    if (fullName === null) {
      fullName = prefixField.length > 0 ? `${prefixField}/${nameField}` : nameField;
    }
    nextLongName = null;
    nextPaxPath = null;

    const normalized = normalizeTarName(fullName);
    if (normalized.length > 0) {
      entries.push(normalized);
    }
  }

  return entries;
}

/**
 * Returns every entry name matching a forbidden internal/secret file pattern.
 *
 * @param {readonly string[]} entryNames
 * @returns {string[]}
 */
export function findForbiddenTarEntries(entryNames) {
  return entryNames.filter((name) => FORBIDDEN_TAR_PATTERNS.some((pattern) => pattern.test(name)));
}

/**
 * Inspects a `.tgz` tarball using `zlib.gunzipSync` + pure-Node 512-byte POSIX
 * tar parsing. Asserts non-empty size, required entries, and zero forbidden leaks.
 *
 * @param {string} tgzPath
 * @param {{ requiredEntries?: readonly string[] }} [options]
 */
export async function inspectPackedTarball(tgzPath, options = {}) {
  const requiredEntries = options.requiredEntries ?? DEFAULT_REQUIRED_TAR_ENTRIES;
  const resolvedPath = path.resolve(tgzPath);
  const info = await fs.stat(resolvedPath);
  if (!info.isFile() || info.size <= 0) {
    throw new Error(`Tarball is missing or empty: '${resolvedPath}'`);
  }

  const gzipBytes = await fs.readFile(resolvedPath);
  const tarBuffer = gunzipSync(gzipBytes);
  const entries = parseTarEntryNames(tarBuffer);
  const entrySet = new Set(entries);

  const missingRequired = requiredEntries.filter((req) => !entrySet.has(req));
  const forbiddenEntries = findForbiddenTarEntries(entries);
  const ok = missingRequired.length === 0 && forbiddenEntries.length === 0;

  return {
    ok,
    tgzPath: resolvedPath,
    byteLength: gzipBytes.length,
    entryCount: entries.length,
    entries,
    missingRequired,
    forbiddenEntries,
  };
}

/**
 * Resolves an executable command & prefix args to invoke `pnpm pack` or `npm pack`
 * strictly with `shell: false` (never spawning `.cmd` batch wrappers directly on Windows).
 *
 * @returns {{ command: string; prefixArgs: string[]; label: string }}
 */
function resolvePackInvocation() {
  const npmExecPath = process.env.npm_execpath?.trim();
  if (npmExecPath && /\.(?:cjs|mjs|js)$/i.test(npmExecPath) && fsSync.existsSync(npmExecPath)) {
    return {
      command: process.execPath,
      prefixArgs: [npmExecPath],
      label: path.basename(npmExecPath),
    };
  }

  if (process.platform === "win32") {
    const pathEntries = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    for (const dir of pathEntries) {
      const pnpmExe = path.join(dir, "pnpm.exe");
      if (fsSync.existsSync(pnpmExe)) {
        return { command: pnpmExe, prefixArgs: [], label: "pnpm.exe" };
      }
      for (const relScript of [
        path.join("node_modules", "pnpm", "bin", "pnpm.mjs"),
        path.join("node_modules", "pnpm", "bin", "pnpm.cjs"),
      ]) {
        const candidate = path.join(dir, relScript);
        if (fsSync.existsSync(candidate)) {
          return { command: process.execPath, prefixArgs: [candidate], label: "pnpm" };
        }
      }
    }

    const nodeDir = path.dirname(process.execPath);
    for (const relScript of [
      path.join("node_modules", "corepack", "dist", "pnpm.js"),
      path.join("node_modules", "npm", "bin", "npm-cli.js"),
    ]) {
      const candidate = path.join(nodeDir, relScript);
      if (fsSync.existsSync(candidate)) {
        return {
          command: process.execPath,
          prefixArgs: [candidate],
          label: path.basename(candidate),
        };
      }
    }

    throw new Error(
      "Unable to locate a direct JS entrypoint or executable for pnpm/npm pack on Windows without shell",
    );
  }

  // POSIX: prefer `pnpm`, fall back to `npm` if not on PATH
  const pathEntries = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const binName of ["pnpm", "npm"]) {
    for (const dir of pathEntries) {
      const candidate = path.join(dir, binName);
      if (fsSync.existsSync(candidate)) {
        return { command: candidate, prefixArgs: [], label: binName };
      }
    }
  }

  return { command: "pnpm", prefixArgs: [], label: "pnpm" };
}

/**
 * Runs `<pnpm|npm> pack --pack-destination <destDir>` in `packageDir` with `shell: false`.
 *
 * @param {string} packageDir
 * @param {string} destDir
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
async function packWorkspacePackage(packageDir, destDir, timeoutMs) {
  const invocation = resolvePackInvocation();
  const beforeFiles = new Set(await fs.readdir(destDir));

  await new Promise((resolve, reject) => {
    execFile(
      invocation.command,
      [...invocation.prefixArgs, "pack", "--pack-destination", destDir],
      {
        cwd: packageDir,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, _stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `${invocation.label} pack failed in '${packageDir}': ${error.message}${stderr ? `\n${stderr}` : ""}`,
            ),
          );
          return;
        }
        resolve(undefined);
      },
    );
  });

  const afterFiles = await fs.readdir(destDir);
  const created = afterFiles.filter((file) => !beforeFiles.has(file) && file.endsWith(".tgz"));
  if (created.length !== 1) {
    throw new Error(
      `Expected exactly 1 .tgz artifact from pack in '${packageDir}', found ${created.length}`,
    );
  }
  return path.join(destDir, created[0]);
}

/**
 * Dynamically imports `Client` and `StdioClientTransport` from the workspace's
 * already-installed `@modelcontextprotocol/sdk` package.
 *
 * @param {string} repoRoot
 * @returns {Promise<{
 *   Client: new (info: { name: string; version: string }) => {
 *     connect: (transport: unknown) => Promise<void>;
 *     listTools: () => Promise<{ tools: Array<{ name: string }> }>;
 *     close: () => Promise<void>;
 *   };
 *   StdioClientTransport: new (params: {
 *     command: string;
 *     args?: string[];
 *     cwd?: string;
 *     env?: Record<string, string>;
 *     stderr?: "pipe" | "inherit" | "ignore";
 *   }) => {
 *     pid: number | null;
 *     stderr: NodeJS.ReadableStream | null;
 *     close: () => Promise<void>;
 *   };
 * }>}
 */
async function loadMcpSdkClient(repoRoot) {
  const anchorCandidates = [
    path.join(repoRoot, "apps", "pulse-ae", "mcp-server", "package.json"),
    path.join(repoRoot, "apps", "pulse-premiere", "mcp-server", "package.json"),
    path.join(repoRoot, "package.json"),
  ];

  let clientEntryPath = null;
  let stdioEntryPath = null;

  for (const anchor of anchorCandidates) {
    if (!fsSync.existsSync(anchor)) {
      continue;
    }
    const directSdkRoot = path.join(
      path.dirname(anchor),
      "node_modules",
      "@modelcontextprotocol",
      "sdk",
    );
    const directClient = path.join(directSdkRoot, "dist", "esm", "client", "index.js");
    const directStdio = path.join(directSdkRoot, "dist", "esm", "client", "stdio.js");
    if (fsSync.existsSync(directClient) && fsSync.existsSync(directStdio)) {
      clientEntryPath = directClient;
      stdioEntryPath = directStdio;
      break;
    }

    try {
      const req = createRequire(anchor);
      const resolvedClient = req.resolve("@modelcontextprotocol/sdk/client/index.js");
      const resolvedStdio = req.resolve("@modelcontextprotocol/sdk/client/stdio.js");
      const esmClient = resolvedClient.replace(
        `${path.sep}dist${path.sep}cjs${path.sep}`,
        `${path.sep}dist${path.sep}esm${path.sep}`,
      );
      const esmStdio = resolvedStdio.replace(
        `${path.sep}dist${path.sep}cjs${path.sep}`,
        `${path.sep}dist${path.sep}esm${path.sep}`,
      );
      clientEntryPath = fsSync.existsSync(esmClient) ? esmClient : resolvedClient;
      stdioEntryPath = fsSync.existsSync(esmStdio) ? esmStdio : resolvedStdio;
      break;
    } catch {
      // Try next anchor
    }
  }

  if (clientEntryPath === null || stdioEntryPath === null) {
    throw new Error(
      "Unable to resolve @modelcontextprotocol/sdk in workspace. Run 'pnpm install' first.",
    );
  }

  const clientMod = await import(pathToFileURL(clientEntryPath).href);
  const stdioMod = await import(pathToFileURL(stdioEntryPath).href);

  if (
    typeof clientMod.Client !== "function" ||
    typeof stdioMod.StdioClientTransport !== "function"
  ) {
    throw new Error("Loaded @modelcontextprotocol/sdk is missing Client or StdioClientTransport");
  }

  return {
    Client: clientMod.Client,
    StdioClientTransport: stdioMod.StdioClientTransport,
  };
}

/**
 * Builds a clean string-only environment map for child MCP processes with isolated
 * discovery file and client ID so live hosts/ports `19421`/`19422` are never touched.
 *
 * @param {string} isolatedDiscoveryFile
 * @returns {Record<string, string>}
 */
function buildIsolatedServerEnv(isolatedDiscoveryFile) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  env.PULSE_CLIENT_ID = "smoke-consumer-test";
  env.PULSE_DISCOVERY_FILE = isolatedDiscoveryFile;
  return env;
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/**
 * Pure-Node ZIP extraction helper for verified `.mcpb` archives.
 * Validates archive integrity via `verifyZipArchive` before writing files.
 *
 * @param {Buffer} zipBuffer
 * @param {string} destDir
 * @returns {Promise<string[]>}
 */
async function extractVerifiedZip(zipBuffer, destDir) {
  verifyZipArchive(zipBuffer);

  const resolvedDest = path.resolve(destDir);
  const normDest = process.platform === "win32" ? resolvedDest.toLowerCase() : resolvedDest;

  // Locate End of Central Directory record
  const minEocdOffset = Math.max(0, zipBuffer.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let offset = zipBuffer.length - 22; offset >= minEocdOffset; offset -= 1) {
    if (zipBuffer.readUInt32LE(offset) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === zipBuffer.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: EOCD record not found");
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  /** @type {string[]} */
  const extracted = [];

  for (let i = 0; i < totalEntries; i += 1) {
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const lfhOffset = zipBuffer.readUInt32LE(cursor + 42);
    const entryName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    const lfhNameLen = zipBuffer.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed);

    const outPath = path.resolve(resolvedDest, ...entryName.split("/"));
    const normOut = process.platform === "win32" ? outPath.toLowerCase() : outPath;
    const rel = path.relative(normDest, normOut);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Unsafe ZIP entry escapes extraction root: '${entryName}'`);
    }

    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, data);
    extracted.push(entryName);

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return extracted;
}

/**
 * Spawns one built MCP server via `StdioClientTransport`, performs `initialize` +
 * `tools/list`, asserts expected tool count and required tools, and guarantees clean
 * child teardown in `finally`.
 *
 * @param {{
 *   server: "ae" | "premiere";
 *   cliPath: string;
 *   cwd?: string;
 *   expectedToolCount: number;
 *   requiredTools: readonly string[];
 *   isolatedDiscoveryFile: string;
 *   timeoutMs: number;
 *   sdk: Awaited<ReturnType<typeof loadMcpSdkClient>>;
 * }} options
 */
async function smokeMcpServer(options) {
  const {
    server,
    cliPath,
    cwd,
    expectedToolCount,
    requiredTools,
    isolatedDiscoveryFile,
    timeoutMs,
    sdk,
  } = options;

  const cliStat = await fs.stat(cliPath).catch(() => null);
  if (!cliStat || !cliStat.isFile()) {
    throw new Error(
      `Built MCP server entrypoint not found at '${cliPath}'. Run 'pnpm build' first.`,
    );
  }

  const transport = new sdk.StdioClientTransport({
    command: process.execPath,
    args: [
      cliPath,
      "--client-id",
      "smoke-consumer-test",
      "--discovery-file",
      isolatedDiscoveryFile,
    ],
    ...(cwd !== undefined ? { cwd } : {}),
    env: buildIsolatedServerEnv(isolatedDiscoveryFile),
    stderr: "pipe",
  });

  let stderrOutput = "";
  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      stderrOutput += String(chunk);
    });
  }

  const client = new sdk.Client({
    name: "pulse-consumer-smoke",
    version: "1.5.0",
  });

  try {
    await withTimeout(client.connect(transport), timeoutMs, `${server} MCP initialize`);
    const listed = await withTimeout(client.listTools(), timeoutMs, `${server} MCP tools/list`);

    const toolNames = listed.tools.map((tool) => tool.name).sort();
    const toolSet = new Set(toolNames);
    const missingTools = requiredTools.filter((name) => !toolSet.has(name));

    if (toolNames.length !== expectedToolCount) {
      throw new Error(
        `@pulse/${server}-mcp returned ${toolNames.length} tools (expected ${expectedToolCount})${stderrOutput ? `\nstderr: ${stderrOutput}` : ""}`,
      );
    }
    if (missingTools.length > 0) {
      throw new Error(`@pulse/${server}-mcp is missing required tools: ${missingTools.join(", ")}`);
    }

    return {
      server,
      toolCount: toolNames.length,
      expectedToolCount,
      requiredToolsPresent: true,
      missingTools,
      toolNames,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      stderrOutput.trim().length > 0 && !message.includes(stderrOutput.trim())
        ? `${message} (stderr: ${stderrOutput.trim()})`
        : message,
    );
  } finally {
    const childPid = transport.pid;
    await Promise.allSettled([client.close(), transport.close()]);
    if (typeof childPid === "number" && childPid > 0) {
      try {
        process.kill(childPid, 0);
        // Still alive after graceful close; force terminate to avoid stray processes
        process.kill(childPid, "SIGKILL");
      } catch {
        // Already exited cleanly (ESRCH / EPERM)
      }
    }
  }
}

/**
 * Extracts a standalone `.mcpb` bundle into an isolated temp directory outside
 * the workspace (`os.tmpdir()/pulse-mcpb-smoke-...`, with zero parent `node_modules/`),
 * validates `manifest.json`, and runs a live `StdioClientTransport` `initialize` +
 * `tools/list` handshake against the extracted `server/cli.cjs`.
 *
 * @param {{
 *   server: "ae" | "premiere";
 *   mcpbPath: string;
 *   expectedToolCount: number;
 *   requiredTools: readonly string[];
 *   isolatedDiscoveryFile?: string;
 *   timeoutMs?: number;
 *   repoRoot?: string;
 *   sdk?: Awaited<ReturnType<typeof loadMcpSdkClient>>;
 * }} options
 */
export async function smokeStandaloneMcpbBundle(options) {
  const {
    server,
    mcpbPath,
    expectedToolCount,
    requiredTools,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    repoRoot = DEFAULT_REPO_ROOT,
  } = options;

  const resolvedMcpbPath = path.resolve(mcpbPath);
  const zipBytes = await fs.readFile(resolvedMcpbPath);
  const extractDir = await fs.mkdtemp(path.join(os.tmpdir(), `pulse-mcpb-smoke-${server}-`));
  const discoveryFile =
    options.isolatedDiscoveryFile ?? path.join(extractDir, "isolated-endpoints.json");

  let result;
  try {
    await extractVerifiedZip(zipBytes, extractDir);

    const manifestPath = path.join(extractDir, "manifest.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const entryPoint = manifest?.server?.entry_point;
    const mcpArgs = manifest?.server?.mcp_config?.args;

    if (entryPoint !== "server/cli.cjs") {
      throw new Error(
        `Invalid .mcpb manifest (${resolvedMcpbPath}): expected server.entry_point 'server/cli.cjs', got '${String(entryPoint)}'`,
      );
    }
    if (!Array.isArray(mcpArgs) || mcpArgs[0] !== "${__dirname}/server/cli.cjs") {
      throw new Error(
        `Invalid .mcpb manifest (${resolvedMcpbPath}): expected server.mcp_config.args ['\${__dirname}/server/cli.cjs']`,
      );
    }

    const cliPath = path.resolve(mcpArgs[0].replace("${__dirname}", extractDir));
    const sdk = options.sdk ?? (await loadMcpSdkClient(repoRoot));

    result = await smokeMcpServer({
      server,
      cliPath,
      cwd: extractDir,
      expectedToolCount,
      requiredTools,
      isolatedDiscoveryFile: discoveryFile,
      timeoutMs,
      sdk,
    });
  } finally {
    await fs.rm(extractDir, { recursive: true, force: true });
  }

  return {
    ...result,
    mcpbPath: resolvedMcpbPath,
    entryPoint: "server/cli.cjs",
    extractDirCleaned: !fsSync.existsSync(extractDir),
  };
}

/**
 * Resolves a single matching `.mcpb` filename inside `dirPath`.
 *
 * @param {string} dirPath
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function findMcpbInDir(dirPath, prefix) {
  const entries = await fs.readdir(dirPath);
  const matches = entries
    .filter((name) => name.startsWith(prefix) && name.endsWith(".mcpb"))
    .sort();
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 '${prefix}*.mcpb' archive in '${dirPath}', found ${matches.length}`,
    );
  }
  return path.join(dirPath, matches[0]);
}

/**
 * Runs the full isolated consumer smoke test (tarball pack + hygiene check + live
 * `StdioClientTransport` MCP handshakes against both workspace dist servers and
 * extracted standalone `.mcpb` bundles in an isolated `os.tmpdir()` directory).
 *
 * @param {{
 *   repoRoot?: string;
 *   skipPack?: boolean;
 *   mcpbDir?: string;
 *   timeoutMs?: number;
 * }} [options]
 */
export async function runConsumerSmokeTest(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const skipPack = Boolean(options.skipPack);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid timeoutMs: ${String(timeoutMs)}`);
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-smoke-consumer-"));
  const isolatedDiscoveryFile = path.join(tempDir, "isolated-endpoints.json");

  /** @type {Array<Awaited<ReturnType<typeof inspectPackedTarball>>>} */
  const packedTarballs = [];
  let aeResult;
  let premiereResult;
  let aeMcpbResult;
  let premiereMcpbResult;

  try {
    if (!skipPack) {
      const packTargets = [
        path.join(repoRoot, "apps", "pulse-ae", "mcp-server"),
        path.join(repoRoot, "apps", "pulse-premiere", "mcp-server"),
        path.join(repoRoot, "tools", "installer"),
      ];

      for (const pkgDir of packTargets) {
        const tgzPath = await packWorkspacePackage(pkgDir, tempDir, timeoutMs);
        const inspection = await inspectPackedTarball(tgzPath);
        packedTarballs.push(inspection);
        if (!inspection.ok) {
          const problems = [];
          if (inspection.missingRequired.length > 0) {
            problems.push(`missing required: ${inspection.missingRequired.join(", ")}`);
          }
          if (inspection.forbiddenEntries.length > 0) {
            problems.push(`forbidden entries: ${inspection.forbiddenEntries.join(", ")}`);
          }
          throw new Error(`Tarball hygiene check failed for '${tgzPath}': ${problems.join("; ")}`);
        }
      }
    }

    const sdk = await loadMcpSdkClient(repoRoot);

    aeResult = await smokeMcpServer({
      server: "ae",
      cliPath: path.join(repoRoot, "apps", "pulse-ae", "mcp-server", "dist", "cli.js"),
      expectedToolCount: EXPECTED_AE_TOOL_COUNT,
      requiredTools: REQUIRED_AE_TOOLS,
      isolatedDiscoveryFile,
      timeoutMs,
      sdk,
    });

    premiereResult = await smokeMcpServer({
      server: "premiere",
      cliPath: path.join(repoRoot, "apps", "pulse-premiere", "mcp-server", "dist", "cli.js"),
      expectedToolCount: EXPECTED_PREMIERE_TOOL_COUNT,
      requiredTools: REQUIRED_PREMIERE_TOOLS,
      isolatedDiscoveryFile,
      timeoutMs,
      sdk,
    });

    // Verify standalone .mcpb bundles extracted outside the repo (zero parent node_modules)
    let aeMcpbPath;
    let premiereMcpbPath;
    if (options.mcpbDir !== undefined) {
      const resolvedMcpbDir = path.resolve(options.mcpbDir);
      aeMcpbPath = await findMcpbInDir(resolvedMcpbDir, "pulse-ae-mcp-v");
      premiereMcpbPath = await findMcpbInDir(resolvedMcpbDir, "pulse-premiere-mcp-v");
    } else {
      const mcpbTempDir = path.join(tempDir, "mcpb-bundles");
      await fs.mkdir(mcpbTempDir, { recursive: true });
      aeMcpbPath = path.join(mcpbTempDir, "pulse-ae-mcp-smoke.mcpb");
      premiereMcpbPath = path.join(mcpbTempDir, "pulse-premiere-mcp-smoke.mcpb");

      await packageMcpBundle({
        name: "pulse-ae-mcp",
        displayName: "Pulse — After Effects MCP",
        description: "Local stdio MCP server for Adobe After Effects motion graphics (28 tools).",
        version: "0.0.0-smoke",
        distDir: path.join(repoRoot, "apps", "pulse-ae", "mcp-server", "dist"),
        licenseBytes: null,
        outputPath: aeMcpbPath,
        repoRoot,
      });

      await packageMcpBundle({
        name: "pulse-premiere-mcp",
        displayName: "Pulse — Premiere Pro MCP",
        description:
          "Local stdio MCP server for Adobe Premiere Pro and FFmpeg/SFX media tooling (33 tools).",
        version: "0.0.0-smoke",
        distDir: path.join(repoRoot, "apps", "pulse-premiere", "mcp-server", "dist"),
        licenseBytes: null,
        outputPath: premiereMcpbPath,
        repoRoot,
      });
    }

    aeMcpbResult = await smokeStandaloneMcpbBundle({
      server: "ae",
      mcpbPath: aeMcpbPath,
      expectedToolCount: EXPECTED_AE_TOOL_COUNT,
      requiredTools: REQUIRED_AE_TOOLS,
      isolatedDiscoveryFile,
      timeoutMs,
      repoRoot,
      sdk,
    });

    premiereMcpbResult = await smokeStandaloneMcpbBundle({
      server: "premiere",
      mcpbPath: premiereMcpbPath,
      expectedToolCount: EXPECTED_PREMIERE_TOOL_COUNT,
      requiredTools: REQUIRED_PREMIERE_TOOLS,
      isolatedDiscoveryFile,
      timeoutMs,
      repoRoot,
      sdk,
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }

  const tempDirCleaned = !fsSync.existsSync(tempDir);

  return {
    ok: true,
    skipPack,
    packedTarballs,
    mcpServers: {
      ae: aeResult,
      premiere: premiereResult,
    },
    mcpbBundles: {
      ae: aeMcpbResult,
      premiere: premiereMcpbResult,
    },
    tempDirCleaned,
  };
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let skipPack = false;
  let json = false;
  let help = false;
  /** @type {number | undefined} */
  let timeoutMs;
  /** @type {string | undefined} */
  let repoRoot;
  /** @type {string | undefined} */
  let mcpbDir;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--skip-pack") {
      skipPack = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--mcpb-dir" || arg.startsWith("--mcpb-dir=")) {
      const raw = arg === "--mcpb-dir" ? argv[i + 1] : arg.slice("--mcpb-dir=".length);
      if (raw === undefined || raw.length === 0) {
        throw new CliUsageError("Missing value for --mcpb-dir");
      }
      if (arg === "--mcpb-dir") {
        i += 1;
      }
      mcpbDir = raw;
    } else if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
      const raw = arg === "--timeout-ms" ? argv[i + 1] : arg.slice("--timeout-ms=".length);
      if (raw === undefined || raw.length === 0) {
        throw new CliUsageError("Missing value for --timeout-ms");
      }
      if (arg === "--timeout-ms") {
        i += 1;
      }
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new CliUsageError(`Invalid --timeout-ms value: '${raw}'`);
      }
      timeoutMs = parsed;
    } else if (arg === "--repo-root" || arg.startsWith("--repo-root=")) {
      const raw = arg === "--repo-root" ? argv[i + 1] : arg.slice("--repo-root=".length);
      if (raw === undefined || raw.length === 0) {
        throw new CliUsageError("Missing value for --repo-root");
      }
      if (arg === "--repo-root") {
        i += 1;
      }
      repoRoot = raw;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option: ${arg}`);
    } else {
      throw new CliUsageError(`Unexpected positional argument: ${arg}`);
    }
  }

  return { skipPack, json, help, timeoutMs, repoRoot, mcpbDir };
}

/**
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2)) {
  const wantsJson = argv.includes("--json");

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n${USAGE_TEXT}\n`);
    }
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(`${USAGE_TEXT}\n`);
    return 0;
  }

  try {
    const result = await runConsumerSmokeTest({
      skipPack: parsed.skipPack,
      ...(parsed.mcpbDir !== undefined ? { mcpbDir: parsed.mcpbDir } : {}),
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(parsed.repoRoot !== undefined ? { repoRoot: parsed.repoRoot } : {}),
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Consumer smoke test PASSED (tarballs=${result.packedTarballs.length}, ae=${result.mcpServers.ae.toolCount} tools, premiere=${result.mcpServers.premiere.toolCount} tools, mcpb-ae=${result.mcpbBundles.ae.toolCount} tools, mcpb-premiere=${result.mcpbBundles.premiere.toolCount} tools)\n`,
      );
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Consumer smoke test FAILED: ${message}\n`);
    }
    return 1;
  }
}

function isDirectExecution() {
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

if (isDirectExecution()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
