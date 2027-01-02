#!/usr/bin/env node
/**
 * Deterministic Release Artifact Packer for Pulse.
 *
 * Pure Node.js ESM (`>= 20`) with zero external dependencies. Reuses
 * `createDeterministicZip`, `verifyZipArchive`, and `buildUxpCcx` from
 * `scripts/build-uxp-ccx.mjs` (zero ZIP duplication).
 *
 * Produces deterministic, verified release artifacts in `--out-dir`:
 *   - `pulse-premiere-cep-v<version>.zip` (preserves `META-INF/signatures.xml` when signed)
 *   - `pulse-ae-cep-v<version>.zip` (preserves `META-INF/signatures.xml` when signed)
 *   - `pulse-premiere-uxp-v<version>.ccx` (via `buildUxpCcx`)
 *   - `pulse-premiere-mcp-v<version>.mcpb` & `pulse-ae-mcp-v<version>.mcpb`
 *   - Optional `pulse-premiere-cep-v<version>.zxp` & `pulse-ae-cep-v<version>.zxp`
 *   - `SHA256SUMS.txt` (lexicographically sorted `<64-hex>  <filename>\n`)
 *
 * Usage:
 *   node scripts/package-release-artifacts.mjs --out-dir <dir> [--version <v>] [--json]
 *
 * Exit codes:
 *   0 - release artifacts built and verified
 *   1 - validation, build, or verification error
 *   2 - invalid CLI arguments
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildUxpCcx, createDeterministicZip, verifyZipArchive } from "./build-uxp-ccx.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const FORBIDDEN_ARTIFACT_FILE_PATTERNS = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /\.p12$/i,
  /\.dpapi$/i,
  /(?:^|\/)research(?:\/|$)/i,
  /(?:^|\/)\.superpowers(?:\/|$)/i,
  /(?:^|\/)docs\/superpowers(?:\/|$)/i,
];

/** @type {import("esbuild") | null} */
let cachedEsbuild = null;

/**
 * Resolves `esbuild` from already-installed workspace devDependencies (zero native
 * runtime addons in produced bundles; used strictly at packaging time).
 *
 * @param {string} [repoRoot]
 */
function loadEsbuild(repoRoot = DEFAULT_REPO_ROOT) {
  if (cachedEsbuild !== null) {
    return cachedEsbuild;
  }

  const roots = [repoRoot];
  if (path.resolve(repoRoot) !== DEFAULT_REPO_ROOT) {
    roots.push(DEFAULT_REPO_ROOT);
  }

  const anchorCandidates = [];
  for (const root of roots) {
    anchorCandidates.push(
      path.join(root, "apps", "pulse-premiere", "uxp-plugin", "package.json"),
      path.join(root, "apps", "pulse-premiere", "cep-plugin", "package.json"),
      path.join(root, "apps", "pulse-ae", "cep-plugin", "package.json"),
      path.join(root, "package.json"),
    );
  }

  for (const anchor of anchorCandidates) {
    if (!fsSync.existsSync(anchor)) {
      continue;
    }
    try {
      const req = createRequire(anchor);
      const mod = req("esbuild");
      if (mod && typeof mod.build === "function") {
        cachedEsbuild = mod;
        return cachedEsbuild;
      }
    } catch {
      // Try next anchor
    }
  }

  try {
    const req = createRequire(import.meta.url);
    const mod = req("esbuild");
    if (mod && typeof mod.build === "function") {
      cachedEsbuild = mod;
      return cachedEsbuild;
    }
  } catch {
    // Fall through to explicit error
  }

  throw new Error(
    "Unable to resolve 'esbuild' from workspace devDependencies. Run 'pnpm install' first.",
  );
}

const USAGE_TEXT = [
  "Usage: node scripts/package-release-artifacts.mjs --out-dir <dir> [--version <v>] [options]",
  "",
  "Options:",
  "  --out-dir <dir>              Destination directory for release artifacts (required)",
  "  --version <semver>           Release version without leading 'v' (default: tools/installer/package.json)",
  "  --repo-root <dir>            Pulse monorepo root (default: auto-detected)",
  "  --cep-premiere-dir <dir>     Built Premiere Pro CEP directory",
  "  --cep-ae-dir <dir>           Built After Effects CEP directory",
  "  --uxp-premiere-dir <dir>     Built Premiere Pro UXP bundle directory",
  "  --ae-mcp-dist-dir <dir>      Compiled @pulse/ae-mcp dist directory",
  "  --premiere-mcp-dist-dir <d>  Compiled @pulse/premiere-mcp dist directory",
  "  --signed-premiere-zxp <path> Optional pre-signed Premiere Pro .zxp archive to include",
  "  --signed-ae-zxp <path>       Optional pre-signed After Effects .zxp archive to include",
  "  --json                       Emit machine-readable JSON output",
  "  -h, --help                   Show this help message",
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
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {unknown} err
 * @returns {string | undefined}
 */
function getErrorCode(err) {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = /** @type {{ code?: unknown }} */ (err).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * @param {Buffer | Uint8Array} data
 * @returns {string}
 */
function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function assertSafePathString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new Error(`Invalid ${label}: must be a non-empty path without NUL bytes`);
  }
  return path.resolve(value.trim());
}

/**
 * @param {string} candidatePath
 * @param {string} rootDir
 * @returns {boolean}
 */
function isSameOrInsideDir(candidatePath, rootDir) {
  const normCandidate =
    process.platform === "win32"
      ? path.resolve(candidatePath).toLowerCase()
      : path.resolve(candidatePath);
  const normRoot =
    process.platform === "win32" ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  if (normCandidate === normRoot) {
    return true;
  }
  const rel = path.relative(normRoot, normCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * @param {string} targetPath
 * @returns {Promise<string | null>}
 */
async function resolveNearestRealpath(targetPath) {
  let cursor = path.resolve(targetPath);
  while (true) {
    try {
      return await fs.realpath(cursor);
    } catch (err) {
      if (getErrorCode(err) !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return null;
      }
      cursor = parent;
    }
  }
}

/**
 * @param {string} version
 * @returns {string}
 */
function validateSemver(version) {
  if (typeof version !== "string") {
    throw new Error("Invalid semver version: must be a string");
  }
  const trimmed = version.trim();
  if (!SEMVER_RE.test(trimmed)) {
    throw new Error(
      `Invalid semver version '${version}': expected strict semver without leading 'v' (e.g. 1.5.0)`,
    );
  }
  return trimmed;
}

/**
 * Reads default version from `<repoRoot>/tools/installer/package.json`.
 *
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
async function readDefaultVersion(repoRoot) {
  const pkgPath = path.join(repoRoot, "tools", "installer", "package.json");
  const raw = await fs.readFile(pkgPath, "utf8");
  const parsed = /** @type {{ version?: unknown }} */ (JSON.parse(raw));
  if (typeof parsed.version !== "string") {
    throw new Error(`Missing version string in ${pkgPath}`);
  }
  return validateSemver(parsed.version);
}

/**
 * Verifies that `dirPath` is a real directory (not a symlink).
 *
 * @param {string} dirPath
 * @param {string} label
 * @returns {Promise<string>}
 */
async function assertRealDirectory(dirPath, label) {
  const resolved = assertSafePathString(dirPath, label);
  const info = await fs.lstat(resolved);
  if (info.isSymbolicLink()) {
    throw new Error(`Symlink is not permitted for ${label}: '${resolved}'`);
  }
  if (!info.isDirectory()) {
    throw new Error(`${label} is not a directory: '${resolved}'`);
  }
  return resolved;
}

/**
 * Verifies that an output file path is not an existing symlink or directory.
 *
 * @param {string} filePath
 */
async function assertSafeOutputFile(filePath) {
  try {
    const info = await fs.lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink output file: '${filePath}'`);
    }
    if (!info.isFile()) {
      throw new Error(`Refusing to overwrite non-file output path: '${filePath}'`);
    }
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }
}

/**
 * Recursively collects regular files from `rootDir` in deterministic lexicographical
 * order, failing closed on symlinks, special nodes, and forbidden secret files.
 *
 * @param {string} rootDir
 * @param {{ archivePrefix?: string; label: string }} options
 * @returns {Promise<Array<{ name: string; data: Buffer; mode: number }>>}
 */
async function collectDirectoryEntries(rootDir, options) {
  const { archivePrefix = "", label } = options;
  /** @type {Array<{ name: string; data: Buffer; mode: number }>} */
  const collected = [];

  /**
   * @param {string} currentDir
   * @param {string} relPrefix
   */
  async function walk(currentDir, relPrefix) {
    const names = await fs.readdir(currentDir);
    names.sort(compareCodeUnits);

    for (const entryName of names) {
      if (entryName.includes("\0") || entryName.includes("/") || entryName.includes("\\")) {
        throw new Error(`Unsafe filesystem entry name in ${label}: '${entryName}'`);
      }

      const absPath = path.join(currentDir, entryName);
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entryName}` : entryName;
      const entryStat = await fs.lstat(absPath);

      if (entryStat.isSymbolicLink()) {
        throw new Error(`Symlink is not permitted in ${label}: '${relPath}'`);
      }

      if (entryStat.isDirectory()) {
        await walk(absPath, relPath);
      } else if (entryStat.isFile()) {
        for (const pattern of FORBIDDEN_ARTIFACT_FILE_PATTERNS) {
          if (pattern.test(relPath)) {
            throw new Error(`Forbidden secret or internal file in ${label}: '${relPath}'`);
          }
        }
        const data = await fs.readFile(absPath);
        const archiveName = archivePrefix.length > 0 ? `${archivePrefix}/${relPath}` : relPath;
        const isExecutable =
          (process.platform !== "win32" && (entryStat.mode & 0o111) !== 0) ||
          /\.(?:sh|command)$/i.test(relPath);
        collected.push({
          name: archiveName,
          data,
          mode: isExecutable ? 0o755 : 0o644,
        });
      } else {
        throw new Error(`Unsupported special filesystem entry in ${label}: '${relPath}'`);
      }
    }
  }

  await walk(rootDir, "");
  return collected;
}

/**
 * Writes a deterministic ZIP archive and verifies written bytes + CRC-32/decompression.
 *
 * @param {string} outputPath
 * @param {Array<{ name: string; data: Buffer; mode?: number }>} entries
 * @returns {Promise<{ sha256: string; byteLength: number; entryCount: number }>}
 */
async function writeVerifiedDeterministicZip(outputPath, entries) {
  await assertSafeOutputFile(outputPath);
  const zipBuffer = createDeterministicZip(entries);
  await fs.writeFile(outputPath, zipBuffer);

  const writtenBytes = await fs.readFile(outputPath);
  if (!writtenBytes.equals(zipBuffer)) {
    throw new Error(`Post-write verification failed: written bytes differ for '${outputPath}'`);
  }
  const verified = verifyZipArchive(writtenBytes);
  return {
    sha256: sha256Hex(writtenBytes),
    byteLength: writtenBytes.length,
    entryCount: verified.entryCount,
  };
}

/**
 * Packages a CEP bundle directory into a deterministic `.zip` archive while
 * validating `CSXS/manifest.xml` and preserving `META-INF/signatures.xml` if signed.
 *
 * @param {{
 *   cepDir: string;
 *   outputPath: string;
 *   label: string;
 * }} options
 */
async function packageCepZip(options) {
  const { cepDir, outputPath, label } = options;
  const entries = await collectDirectoryEntries(cepDir, { label });
  const manifestEntry = entries.find((entry) => entry.name === "CSXS/manifest.xml");
  if (!manifestEntry || manifestEntry.data.length === 0) {
    throw new Error(`Invalid CEP bundle (${label}): missing non-empty CSXS/manifest.xml`);
  }

  const signed = entries.some(
    (entry) => entry.name === "META-INF/signatures.xml" && entry.data.length > 0,
  );
  const result = await writeVerifiedDeterministicZip(outputPath, entries);
  return {
    filename: path.basename(outputPath),
    path: outputPath,
    kind: /** @type {const} */ ("cep-zip"),
    sha256: result.sha256,
    byteLength: result.byteLength,
    entryCount: result.entryCount,
    signed,
  };
}

/**
 * Packages a compiled MCP server `dist/` directory into a deterministic, 100%
 * standalone `.mcpb` archive containing a single-file CJS Node bundle
 * (`server/cli.cjs` via esbuild, with `node:*` built-ins external and zero native
 * addons), a clean `manifest.json`, and root `LICENSE` (if present).
 *
 * @param {{
 *   name: string;
 *   displayName: string;
 *   description: string;
 *   version: string;
 *   distDir: string;
 *   licenseBytes: Buffer | null;
 *   outputPath: string;
 *   repoRoot?: string;
 * }} options
 */
export async function packageMcpBundle(options) {
  const { name, displayName, description, version, distDir, licenseBytes, outputPath, repoRoot } =
    options;
  const serverEntries = await collectDirectoryEntries(distDir, {
    archivePrefix: "server",
    label: `${name} dist`,
  });

  const cliEntry = serverEntries.find((entry) => entry.name === "server/cli.js");
  if (!cliEntry || cliEntry.data.length === 0) {
    throw new Error(`Invalid MCP server dist (${name}): missing compiled server/cli.js`);
  }

  const esbuild = loadEsbuild(repoRoot);
  const entryPoint = path.join(distDir, "cli.js");
  const buildResult = await esbuild.build({
    entryPoints: [entryPoint],
    absWorkingDir: distDir,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    write: false,
    external: ["node:*"],
    define: {
      "import.meta.url": "__pulse_import_meta_url",
    },
    banner: {
      js: 'const __pulse_import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    },
    logLevel: "silent",
  });

  const bundledFile = buildResult.outputFiles?.[0];
  if (!bundledFile || bundledFile.contents.length === 0) {
    throw new Error(`esbuild produced empty standalone bundle for MCP server (${name})`);
  }
  const bundledCliBytes = Buffer.from(bundledFile.contents);

  const manifest = {
    dxt_version: "0.1",
    manifest_version: "0.1",
    name,
    display_name: displayName,
    version,
    description,
    license: "SEE LICENSE IN LICENSE",
    server: {
      type: "node",
      entry_point: "server/cli.cjs",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/cli.cjs"],
      },
    },
  };

  /** @type {Array<{ name: string; data: Buffer; mode: number }>} */
  const bundleEntries = [
    {
      name: "manifest.json",
      data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
      mode: 0o644,
    },
    {
      name: "server/cli.cjs",
      data: bundledCliBytes,
      mode: 0o755,
    },
  ];

  if (licenseBytes !== null) {
    bundleEntries.push({
      name: "LICENSE",
      data: licenseBytes,
      mode: 0o644,
    });
  }

  const result = await writeVerifiedDeterministicZip(outputPath, bundleEntries);
  return {
    filename: path.basename(outputPath),
    path: outputPath,
    kind: /** @type {const} */ ("mcpb"),
    sha256: result.sha256,
    byteLength: result.byteLength,
    entryCount: result.entryCount,
  };
}

/**
 * Copies a pre-signed `.zxp` archive verbatim into `outputDir` without re-zipping
 * (preserving its embedded XMLDSig signature).
 *
 * @param {string} sourceZxpPath
 * @param {string} outputPath
 * @param {string} label
 */
async function copySignedZxpArtifact(sourceZxpPath, outputPath, label) {
  const resolvedSource = assertSafePathString(sourceZxpPath, label);
  const info = await fs.lstat(resolvedSource);
  if (info.isSymbolicLink()) {
    throw new Error(`Symlink is not permitted for ${label}: '${resolvedSource}'`);
  }
  if (!info.isFile()) {
    throw new Error(`${label} is not a regular file: '${resolvedSource}'`);
  }

  const bytes = await fs.readFile(resolvedSource);
  if (bytes.length < 4 || !bytes.subarray(0, 4).equals(ZIP_MAGIC)) {
    throw new Error(`Invalid signed ZXP archive (${label}): missing ZIP/ZXP header signature`);
  }

  await assertSafeOutputFile(outputPath);
  await fs.writeFile(outputPath, bytes);
  const writtenBytes = await fs.readFile(outputPath);
  if (!writtenBytes.equals(bytes)) {
    throw new Error(`Post-write verification failed for signed ZXP '${outputPath}'`);
  }

  return {
    filename: path.basename(outputPath),
    path: outputPath,
    kind: /** @type {const} */ ("cep-zxp"),
    sha256: sha256Hex(writtenBytes),
    byteLength: writtenBytes.length,
    signed: true,
  };
}

/**
 * Packages all prebuilt Pulse release artifacts and writes `SHA256SUMS.txt`.
 *
 * @param {{
 *   repoRoot?: string;
 *   outputDir: string;
 *   version?: string;
 *   cepPremiereDir?: string;
 *   cepAeDir?: string;
 *   uxpPremiereDir?: string;
 *   aeMcpDistDir?: string;
 *   premiereMcpDistDir?: string;
 *   signedZxpPaths?: { premiere?: string; ae?: string };
 * }} options
 */
export async function packageReleaseArtifacts(options) {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("packageReleaseArtifacts expects an options object");
  }

  const repoRoot = await assertRealDirectory(options.repoRoot ?? DEFAULT_REPO_ROOT, "repoRoot");
  const version =
    options.version !== undefined
      ? validateSemver(options.version)
      : await readDefaultVersion(repoRoot);

  const outputDir = assertSafePathString(options.outputDir, "outputDir");
  try {
    const outStat = await fs.lstat(outputDir);
    if (outStat.isSymbolicLink()) {
      throw new Error(`Refusing to write into symlink outputDir: '${outputDir}'`);
    }
    if (!outStat.isDirectory()) {
      throw new Error(`outputDir exists and is not a directory: '${outputDir}'`);
    }
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }

  const cepPremiereDir = await assertRealDirectory(
    options.cepPremiereDir ??
      path.join(repoRoot, "apps", "pulse-premiere", "cep-plugin", "dist", "cep"),
    "cepPremiereDir",
  );
  const cepAeDir = await assertRealDirectory(
    options.cepAeDir ?? path.join(repoRoot, "apps", "pulse-ae", "cep-plugin", "dist", "cep"),
    "cepAeDir",
  );
  const uxpPremiereDir = await assertRealDirectory(
    options.uxpPremiereDir ??
      path.join(repoRoot, "apps", "pulse-premiere", "uxp-plugin", "dist", "uxp-bundle"),
    "uxpPremiereDir",
  );
  const aeMcpDistDir = await assertRealDirectory(
    options.aeMcpDistDir ?? path.join(repoRoot, "apps", "pulse-ae", "mcp-server", "dist"),
    "aeMcpDistDir",
  );
  const premiereMcpDistDir = await assertRealDirectory(
    options.premiereMcpDistDir ??
      path.join(repoRoot, "apps", "pulse-premiere", "mcp-server", "dist"),
    "premiereMcpDistDir",
  );

  // Guard against writing outputDir inside any source input directory
  const inputDirs = [cepPremiereDir, cepAeDir, uxpPremiereDir, aeMcpDistDir, premiereMcpDistDir];
  const realOutAncestor = await resolveNearestRealpath(outputDir);
  for (const inputDir of inputDirs) {
    const realInput = await fs.realpath(inputDir);
    if (
      isSameOrInsideDir(outputDir, inputDir) ||
      (realOutAncestor !== null && isSameOrInsideDir(realOutAncestor, realInput))
    ) {
      throw new Error(
        `outputDir ('${outputDir}') must not be inside input directory ('${inputDir}')`,
      );
    }
  }

  await fs.mkdir(outputDir, { recursive: true });

  // Read root LICENSE if present as a regular non-symlink file
  let licenseBytes = null;
  const licensePath = path.join(repoRoot, "LICENSE");
  try {
    const licenseStat = await fs.lstat(licensePath);
    if (!licenseStat.isSymbolicLink() && licenseStat.isFile()) {
      licenseBytes = await fs.readFile(licensePath);
    }
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }

  const artifacts = [];

  // 1. Premiere Pro CEP .zip
  artifacts.push(
    await packageCepZip({
      cepDir: cepPremiereDir,
      outputPath: path.join(outputDir, `pulse-premiere-cep-v${version}.zip`),
      label: "cepPremiereDir",
    }),
  );

  // 2. After Effects CEP .zip
  artifacts.push(
    await packageCepZip({
      cepDir: cepAeDir,
      outputPath: path.join(outputDir, `pulse-ae-cep-v${version}.zip`),
      label: "cepAeDir",
    }),
  );

  // 3. Premiere Pro UXP .ccx (reuses buildUxpCcx from scripts/build-uxp-ccx.mjs)
  const uxpCcxPath = path.join(outputDir, `pulse-premiere-uxp-v${version}.ccx`);
  const uxpResult = await buildUxpCcx({
    sourceDir: uxpPremiereDir,
    outputCcxPath: uxpCcxPath,
  });
  artifacts.push({
    filename: path.basename(uxpResult.outputCcxPath),
    path: uxpResult.outputCcxPath,
    kind: /** @type {const} */ ("uxp-ccx"),
    sha256: uxpResult.sha256,
    byteLength: uxpResult.byteLength,
    entryCount: uxpResult.entryCount,
  });

  // 4. Premiere Pro & After Effects MCP .mcpb bundles
  artifacts.push(
    await packageMcpBundle({
      name: "pulse-premiere-mcp",
      displayName: "Pulse — Premiere Pro MCP",
      description:
        "Local stdio MCP server for Adobe Premiere Pro and FFmpeg/SFX media tooling (33 tools).",
      version,
      distDir: premiereMcpDistDir,
      licenseBytes,
      outputPath: path.join(outputDir, `pulse-premiere-mcp-v${version}.mcpb`),
      repoRoot,
    }),
  );

  artifacts.push(
    await packageMcpBundle({
      name: "pulse-ae-mcp",
      displayName: "Pulse — After Effects MCP",
      description: "Local stdio MCP server for Adobe After Effects motion graphics (28 tools).",
      version,
      distDir: aeMcpDistDir,
      licenseBytes,
      outputPath: path.join(outputDir, `pulse-ae-mcp-v${version}.mcpb`),
      repoRoot,
    }),
  );

  // 5. Optional pre-signed .zxp archives
  if (options.signedZxpPaths?.premiere) {
    artifacts.push(
      await copySignedZxpArtifact(
        options.signedZxpPaths.premiere,
        path.join(outputDir, `pulse-premiere-cep-v${version}.zxp`),
        "signedZxpPaths.premiere",
      ),
    );
  }
  if (options.signedZxpPaths?.ae) {
    artifacts.push(
      await copySignedZxpArtifact(
        options.signedZxpPaths.ae,
        path.join(outputDir, `pulse-ae-cep-v${version}.zxp`),
        "signedZxpPaths.ae",
      ),
    );
  }

  // 6. Deterministic sorted SHA256SUMS.txt
  artifacts.sort((a, b) => compareCodeUnits(a.filename, b.filename));
  const sha256SumsText = `${artifacts.map((a) => `${a.sha256}  ${a.filename}`).join("\n")}\n`;
  const sha256SumsPath = path.join(outputDir, "SHA256SUMS.txt");
  await assertSafeOutputFile(sha256SumsPath);
  await fs.writeFile(sha256SumsPath, sha256SumsText, "utf8");

  return {
    version,
    outputDir,
    sha256SumsPath,
    sha256SumsText,
    artifacts,
  };
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let outputDir = "";
  /** @type {string | undefined} */
  let version;
  /** @type {string | undefined} */
  let repoRoot;
  /** @type {string | undefined} */
  let cepPremiereDir;
  /** @type {string | undefined} */
  let cepAeDir;
  /** @type {string | undefined} */
  let uxpPremiereDir;
  /** @type {string | undefined} */
  let aeMcpDistDir;
  /** @type {string | undefined} */
  let premiereMcpDistDir;
  /** @type {string | undefined} */
  let signedPremiereZxp;
  /** @type {string | undefined} */
  let signedAeZxp;
  let json = false;
  let help = false;

  /**
   * @param {string} flag
   * @param {number} index
   * @returns {[string, number]}
   */
  function readValue(flag, index) {
    const token = argv[index] ?? "";
    if (token === flag) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`Missing value for ${flag}`);
      }
      return [next, index + 1];
    }
    const inline = token.slice(flag.length + 1);
    if (inline.length === 0) {
      throw new CliUsageError(`Missing value for ${flag}`);
    }
    return [inline, index];
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--json") {
      json = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
      const [val, nextIdx] = readValue("--out-dir", i);
      outputDir = val;
      i = nextIdx;
    } else if (arg === "--version" || arg.startsWith("--version=")) {
      const [val, nextIdx] = readValue("--version", i);
      version = val;
      i = nextIdx;
    } else if (arg === "--repo-root" || arg.startsWith("--repo-root=")) {
      const [val, nextIdx] = readValue("--repo-root", i);
      repoRoot = val;
      i = nextIdx;
    } else if (arg === "--cep-premiere-dir" || arg.startsWith("--cep-premiere-dir=")) {
      const [val, nextIdx] = readValue("--cep-premiere-dir", i);
      cepPremiereDir = val;
      i = nextIdx;
    } else if (arg === "--cep-ae-dir" || arg.startsWith("--cep-ae-dir=")) {
      const [val, nextIdx] = readValue("--cep-ae-dir", i);
      cepAeDir = val;
      i = nextIdx;
    } else if (arg === "--uxp-premiere-dir" || arg.startsWith("--uxp-premiere-dir=")) {
      const [val, nextIdx] = readValue("--uxp-premiere-dir", i);
      uxpPremiereDir = val;
      i = nextIdx;
    } else if (arg === "--ae-mcp-dist-dir" || arg.startsWith("--ae-mcp-dist-dir=")) {
      const [val, nextIdx] = readValue("--ae-mcp-dist-dir", i);
      aeMcpDistDir = val;
      i = nextIdx;
    } else if (arg === "--premiere-mcp-dist-dir" || arg.startsWith("--premiere-mcp-dist-dir=")) {
      const [val, nextIdx] = readValue("--premiere-mcp-dist-dir", i);
      premiereMcpDistDir = val;
      i = nextIdx;
    } else if (arg === "--signed-premiere-zxp" || arg.startsWith("--signed-premiere-zxp=")) {
      const [val, nextIdx] = readValue("--signed-premiere-zxp", i);
      signedPremiereZxp = val;
      i = nextIdx;
    } else if (arg === "--signed-ae-zxp" || arg.startsWith("--signed-ae-zxp=")) {
      const [val, nextIdx] = readValue("--signed-ae-zxp", i);
      signedAeZxp = val;
      i = nextIdx;
    } else if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option: ${arg}`);
    } else {
      throw new CliUsageError(`Unexpected positional argument: ${arg}`);
    }
  }

  if (!help && outputDir.trim().length === 0) {
    throw new CliUsageError("Missing required --out-dir <dir> option");
  }

  return {
    outputDir,
    version,
    repoRoot,
    cepPremiereDir,
    cepAeDir,
    uxpPremiereDir,
    aeMcpDistDir,
    premiereMcpDistDir,
    signedZxpPaths:
      signedPremiereZxp || signedAeZxp
        ? {
            ...(signedPremiereZxp ? { premiere: signedPremiereZxp } : {}),
            ...(signedAeZxp ? { ae: signedAeZxp } : {}),
          }
        : undefined,
    json,
    help,
  };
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
    const result = await packageReleaseArtifacts({
      outputDir: parsed.outputDir,
      ...(parsed.version !== undefined ? { version: parsed.version } : {}),
      ...(parsed.repoRoot !== undefined ? { repoRoot: parsed.repoRoot } : {}),
      ...(parsed.cepPremiereDir !== undefined ? { cepPremiereDir: parsed.cepPremiereDir } : {}),
      ...(parsed.cepAeDir !== undefined ? { cepAeDir: parsed.cepAeDir } : {}),
      ...(parsed.uxpPremiereDir !== undefined ? { uxpPremiereDir: parsed.uxpPremiereDir } : {}),
      ...(parsed.aeMcpDistDir !== undefined ? { aeMcpDistDir: parsed.aeMcpDistDir } : {}),
      ...(parsed.premiereMcpDistDir !== undefined
        ? { premiereMcpDistDir: parsed.premiereMcpDistDir }
        : {}),
      ...(parsed.signedZxpPaths !== undefined ? { signedZxpPaths: parsed.signedZxpPaths } : {}),
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Packaged ${result.artifacts.length} release artifacts for v${result.version} into ${result.outputDir}\n`,
      );
      for (const artifact of result.artifacts) {
        process.stdout.write(
          `  ${artifact.sha256}  ${artifact.filename} (${artifact.byteLength} bytes)\n`,
        );
      }
      process.stdout.write(`SHA256SUMS written to ${result.sha256SumsPath}\n`);
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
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
