import fs from "node:fs/promises";
import path from "node:path";
import { PulseError } from "@pulse/protocol";
import { isInsideDirectory, normalizeForComparison } from "@pulse/skill-manager";
import { defaultExecFile, type ExecFileFn } from "./cep-deploy.js";
import { UXP_BUNDLE_ID } from "./paths.js";

export const MIN_PREMIERE_UXP_VERSION = "25.6.0";
export const MIN_UDT_VERSION = "2.2.1";
export const UXP_REQUIRED_FILES = ["manifest.json", "index.html", "panel.css", "panel.js"] as const;

export const DEFAULT_UPIA_SEARCH_PATHS: Readonly<{
  win32: readonly string[];
  darwin: readonly string[];
}> = {
  win32: [
    "%ProgramFiles%\\Common Files\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
    "%ProgramFiles(x86)%\\Common Files\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
  ],
  darwin: [
    "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent",
  ],
};

export interface UxpManifestSummary {
  manifestVersion: number;
  id: string;
  name: string;
  version: string;
  hostApp: string;
  minVersion?: string;
}

export interface InspectUxpBundleResult {
  valid: boolean;
  bundleDir: string;
  missingFiles: string[];
  requiredFiles: string[];
  manifest: UxpManifestSummary | null;
  error?: string;
}

export interface DeployUxpBundleOptions {
  sourceDir: string;
  uxpStagingDir: string;
  symlink?: boolean;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}

export interface DeployUxpBundleResult {
  bundleId: string;
  sourceDir: string;
  destDir: string;
  mode: "copy" | "symlink";
  dryRun: boolean;
  manifest: UxpManifestSummary;
}

export interface DetectPremiereVersionOptions {
  platform?: NodeJS.Platform;
  execFileImpl?: ExecFileFn;
}

export interface DetectUxpDeveloperToolOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  searchPaths?: string[];
}

export interface DetectUxpDeveloperToolResult {
  found: boolean;
  path: string | null;
}

export interface DetectUpiaBinaryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  searchPaths?: string[];
}

export interface DetectUpiaBinaryResult {
  found: boolean;
  path: string | null;
}

export interface InstallUxpCcxWithUpiaOptions {
  ccxPath: string;
  upiaPath?: string;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  searchPaths?: string[];
  execFileImpl?: ExecFileFn;
}

export interface InstallUxpCcxWithUpiaResult {
  installed: boolean;
  dryRun: boolean;
  ccxPath: string;
  upiaPath: string;
  args: string[];
  stdout: string;
  stderr: string;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function parseSemverParts(raw: string): [number, number, number] {
  const trimmed = raw.trim();
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.\d+)?(?:[-+].*)?$/i.exec(trimmed);
  if (!match) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid semantic version string '${raw}'`);
  }
  const major = Number.parseInt(match[1] ?? "0", 10);
  const minor = Number.parseInt(match[2] ?? "0", 10);
  const patch = Number.parseInt(match[3] ?? "0", 10);
  return [major, minor, patch];
}

/**
 * Safely compares numeric `major.minor.patch` versions, ignoring any optional 4th
 * Windows/Adobe build segment (e.g., `25.0.0.61` compares as `25.0.0` vs `25.6.0`).
 */
export function compareSemver(a: string, b: string): number {
  const [aMaj, aMin, aPatch] = parseSemverParts(a);
  const [bMaj, bMin, bPatch] = parseSemverParts(b);

  if (aMaj !== bMaj) {
    return aMaj < bMaj ? -1 : 1;
  }
  if (aMin !== bMin) {
    return aMin < bMin ? -1 : 1;
  }
  if (aPatch !== bPatch) {
    return aPatch < bPatch ? -1 : 1;
  }
  return 0;
}

function parseUxpManifest(rawText: string): {
  manifest: UxpManifestSummary | null;
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { manifest: null, error: "manifest.json is not valid JSON" };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { manifest: null, error: "manifest.json root must be a JSON object" };
  }

  const record = parsed as Record<string, unknown>;
  if (record.manifestVersion !== 5) {
    return {
      manifest: null,
      error: `manifest.json must have manifestVersion 5 (found: ${String(record.manifestVersion)})`,
    };
  }
  if (record.id !== UXP_BUNDLE_ID) {
    return {
      manifest: null,
      error: `manifest.json id must be '${UXP_BUNDLE_ID}' (found: ${String(record.id)})`,
    };
  }

  const hostRaw = record.host;
  const hostObj =
    Array.isArray(hostRaw) && hostRaw.length > 0
      ? hostRaw.find(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            (entry as Record<string, unknown>).app === "premierepro",
        )
      : hostRaw;

  if (typeof hostObj !== "object" || hostObj === null || Array.isArray(hostObj)) {
    return { manifest: null, error: "manifest.json host must specify app 'premierepro'" };
  }
  const hostRecord = hostObj as Record<string, unknown>;
  if (hostRecord.app !== "premierepro") {
    return {
      manifest: null,
      error: `manifest.json host.app must be 'premierepro' (found: ${String(hostRecord.app)})`,
    };
  }

  const version = typeof record.version === "string" ? record.version.trim() : "";
  if (version.length === 0) {
    return { manifest: null, error: "manifest.json version must be a non-empty string" };
  }

  const name =
    typeof record.name === "string" && record.name.trim().length > 0
      ? record.name.trim()
      : UXP_BUNDLE_ID;
  const minVersion =
    typeof hostRecord.minVersion === "string" && hostRecord.minVersion.trim().length > 0
      ? hostRecord.minVersion.trim()
      : undefined;

  return {
    manifest: {
      manifestVersion: 5,
      id: UXP_BUNDLE_ID,
      name,
      version,
      hostApp: "premierepro",
      ...(minVersion !== undefined ? { minVersion } : {}),
    },
  };
}

async function validateUxpBundleDir(bundleDir: string): Promise<InspectUxpBundleResult> {
  const resolvedDir = path.resolve(bundleDir);
  const requiredFiles = UXP_REQUIRED_FILES.map((rel) => path.join(resolvedDir, rel));
  const missingFiles: string[] = [];

  for (let i = 0; i < requiredFiles.length; i += 1) {
    const absPath = requiredFiles[i]!;
    const relPath = UXP_REQUIRED_FILES[i]!;
    try {
      const info = await fs.stat(absPath);
      if (!info.isFile()) {
        missingFiles.push(relPath);
      }
    } catch {
      missingFiles.push(relPath);
    }
  }

  if (missingFiles.length > 0) {
    return {
      valid: false,
      bundleDir: resolvedDir,
      missingFiles,
      requiredFiles,
      manifest: null,
      error: `Missing required UXP bundle files: ${missingFiles.join(", ")}`,
    };
  }

  let manifestText: string;
  try {
    manifestText = await fs.readFile(path.join(resolvedDir, "manifest.json"), "utf8");
  } catch {
    return {
      valid: false,
      bundleDir: resolvedDir,
      missingFiles: ["manifest.json"],
      requiredFiles,
      manifest: null,
      error: "Unable to read manifest.json",
    };
  }

  const parsed = parseUxpManifest(manifestText);
  if (parsed.manifest === null) {
    return {
      valid: false,
      bundleDir: resolvedDir,
      missingFiles: [],
      requiredFiles,
      manifest: null,
      error: parsed.error ?? "Invalid UXP manifest.json",
    };
  }

  return {
    valid: true,
    bundleDir: resolvedDir,
    missingFiles: [],
    requiredFiles,
    manifest: parsed.manifest,
  };
}

async function removeExistingDeployTarget(destDir: string): Promise<void> {
  let info;
  try {
    info = await fs.lstat(destDir);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return;
    }
    throw err;
  }

  if (info.isSymbolicLink()) {
    try {
      await fs.unlink(destDir);
    } catch {
      await fs.rmdir(destDir);
    }
    return;
  }

  await fs.rm(destDir, { recursive: true, force: true });
}

/** Inspects a staged UXP bundle under `<uxpStagingDir>/com.pulse.premiere.uxp`. */
export async function inspectUxpBundle(uxpStagingDir: string): Promise<InspectUxpBundleResult> {
  const bundleDir = path.resolve(uxpStagingDir, UXP_BUNDLE_ID);
  return validateUxpBundleDir(bundleDir);
}

function pathsOverlap(a: string, b: string): boolean {
  return (
    normalizeForComparison(a) === normalizeForComparison(b) ||
    isInsideDirectory(a, b) ||
    isInsideDirectory(b, a)
  );
}

/**
 * Validates a built Premiere Pro UXP bundle (`manifest.json`, `index.html`, `panel.css`, `panel.js`)
 * and stages it cleanly into `<uxpStagingDir>/com.pulse.premiere.uxp`.
 */
export async function deployUxpBundle(
  options: DeployUxpBundleOptions,
): Promise<DeployUxpBundleResult> {
  const sourceDir = path.resolve(options.sourceDir);
  const uxpStagingDir = path.resolve(options.uxpStagingDir);
  const destDir = path.resolve(uxpStagingDir, UXP_BUNDLE_ID);
  const mode = options.symlink === true ? "symlink" : "copy";
  const dryRun = options.dryRun === true;
  const platform = options.platform ?? process.platform;

  if (!isInsideDirectory(destDir, uxpStagingDir)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `UXP staging target '${destDir}' escapes staging directory '${uxpStagingDir}'`,
    );
  }

  let realStagingDir: string | null = null;
  try {
    const stagingInfo = await fs.lstat(uxpStagingDir);
    if (stagingInfo.isSymbolicLink() || !stagingInfo.isDirectory()) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `UXP staging directory '${uxpStagingDir}' must be a real non-symlink directory`,
      );
    }
    realStagingDir = await fs.realpath(uxpStagingDir);
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }

  const inspection = await validateUxpBundleDir(sourceDir);
  if (!inspection.valid || inspection.manifest === null) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `UXP bundle at '${sourceDir}' is invalid (${inspection.error ?? "incomplete bundle"}). Run 'pnpm build' first.`,
    );
  }

  if (pathsOverlap(sourceDir, destDir)) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `UXP sourceDir ('${sourceDir}') and destDir ('${destDir}') must not overlap`,
    );
  }

  const realSourceDir = await fs.realpath(sourceDir);
  if (realStagingDir !== null) {
    const realDestViaStaging = path.resolve(realStagingDir, UXP_BUNDLE_ID);
    if (pathsOverlap(realSourceDir, realDestViaStaging)) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `UXP sourceDir ('${sourceDir}') and destDir ('${destDir}') must not overlap`,
      );
    }
  }

  try {
    const destInfo = await fs.lstat(destDir);
    if (!destInfo.isSymbolicLink()) {
      const realDestDir = await fs.realpath(destDir);
      if (pathsOverlap(realSourceDir, realDestDir)) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `UXP sourceDir ('${sourceDir}') and destDir ('${destDir}') must not overlap`,
        );
      }
    }
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }

  if (!dryRun) {
    await fs.mkdir(uxpStagingDir, { recursive: true });
    await removeExistingDeployTarget(destDir);

    if (mode === "symlink") {
      if (platform === "win32") {
        try {
          await fs.symlink(sourceDir, destDir, "dir");
        } catch (err) {
          if (getErrorCode(err) === "EPERM") {
            await fs.symlink(sourceDir, destDir, "junction");
          } else {
            throw err;
          }
        }
      } else {
        await fs.symlink(sourceDir, destDir, "dir");
      }
    } else {
      await fs.cp(sourceDir, destDir, { recursive: true });
    }
  }

  return {
    bundleId: UXP_BUNDLE_ID,
    sourceDir,
    destDir,
    mode,
    dryRun,
    manifest: inspection.manifest,
  };
}

function normalizeDetectedVersion(raw: string): string | null {
  const cleaned = raw.trim();
  const match = /\b(\d+\.\d+(?:\.\d+)?(?:\.\d+)?)\b/.exec(cleaned);
  return match?.[1] ?? null;
}

/**
 * Safely detects the installed Adobe Premiere Pro version from its Windows `.exe`
 * (`VersionInfo.ProductVersion` via `powershell.exe`, `shell: false`) or macOS `.app`
 * (`Contents/Info.plist` `CFBundleShortVersionString`). Returns `null` on errors or unsupported OS.
 */
export async function detectPremiereVersion(
  premiereBinaryOrBundlePath: string,
  options: DetectPremiereVersionOptions = {},
): Promise<string | null> {
  if (
    typeof premiereBinaryOrBundlePath !== "string" ||
    premiereBinaryOrBundlePath.trim().length === 0 ||
    premiereBinaryOrBundlePath.includes("\u0000") ||
    premiereBinaryOrBundlePath.includes("\r") ||
    premiereBinaryOrBundlePath.includes("\n")
  ) {
    return null;
  }

  const platform = options.platform ?? process.platform;
  const execImpl = options.execFileImpl ?? defaultExecFile;

  if (platform === "win32") {
    try {
      const encodedPath = Buffer.from(premiereBinaryOrBundlePath, "utf8").toString("base64");
      const script = `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedPath}')); (Get-Item -LiteralPath $p).VersionInfo.ProductVersion`;
      const { stdout } = await execImpl(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 10_000 },
      );
      return normalizeDetectedVersion(stdout);
    } catch {
      return null;
    }
  }

  if (platform === "darwin") {
    const plistPath = path.resolve(
      premiereBinaryOrBundlePath.endsWith("Info.plist")
        ? premiereBinaryOrBundlePath
        : path.join(premiereBinaryOrBundlePath, "Contents", "Info.plist"),
    );

    try {
      const rawPlist = await fs.readFile(plistPath, "utf8");
      const xmlMatch =
        /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(
          rawPlist,
        );
      if (xmlMatch?.[1]) {
        const parsed = normalizeDetectedVersion(xmlMatch[1]);
        if (parsed !== null) {
          return parsed;
        }
      }
    } catch {
      // Fall through to plutil fallback for binary plists or unreadable XML.
    }

    try {
      const { stdout } = await execImpl(
        "plutil",
        ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plistPath],
        { windowsHide: true, timeout: 10_000 },
      );
      return normalizeDetectedVersion(stdout);
    } catch {
      return null;
    }
  }

  return null;
}

function getDefaultUdtPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA?.trim();
    const candidates = [
      path.join(programFiles, "Adobe", "Adobe UXP Developer Tool", "Adobe UXP Developer Tool.exe"),
      path.join(
        programFilesX86,
        "Adobe",
        "Adobe UXP Developer Tool",
        "Adobe UXP Developer Tool.exe",
      ),
      path.join(
        programFiles,
        "Common Files",
        "Adobe",
        "UXP Developer Tool",
        "Adobe UXP Developer Tool.exe",
      ),
    ];
    if (localAppData && localAppData.length > 0) {
      candidates.push(
        path.join(
          localAppData,
          "Programs",
          "Adobe UXP Developer Tool",
          "Adobe UXP Developer Tool.exe",
        ),
      );
    }
    return candidates;
  }

  if (platform === "darwin") {
    return [
      "/Applications/Adobe UXP Developer Tool/Adobe UXP Developer Tool.app",
      "/Applications/Adobe UXP Developer Tool.app",
    ];
  }

  return [];
}

/** Detects whether Adobe UXP Developer Tool (UDT) is installed in standard paths. */
export async function detectUxpDeveloperTool(
  options: DetectUxpDeveloperToolOptions = {},
): Promise<DetectUxpDeveloperToolResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const candidates = options.searchPaths ?? getDefaultUdtPaths(platform, env);

  for (const candidate of candidates) {
    if (!candidate || candidate.trim().length === 0) {
      continue;
    }
    try {
      await fs.stat(candidate);
      return { found: true, path: candidate };
    } catch {
      // Try next candidate path.
    }
  }

  return { found: false, path: null };
}

function getDefaultUpiaPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
    const candidates = [
      path.win32.join(
        programFiles,
        "Common Files",
        "Adobe",
        "Adobe Desktop Common",
        "RemoteComponents",
        "UPI",
        "UnifiedPluginInstallerAgent",
        "UnifiedPluginInstallerAgent.exe",
      ),
      path.win32.join(
        programFilesX86,
        "Common Files",
        "Adobe",
        "Adobe Desktop Common",
        "RemoteComponents",
        "UPI",
        "UnifiedPluginInstallerAgent",
        "UnifiedPluginInstallerAgent.exe",
      ),
    ];
    return [...new Set(candidates)];
  }

  if (platform === "darwin") {
    return [...DEFAULT_UPIA_SEARCH_PATHS.darwin];
  }

  return [];
}

/**
 * Detects Adobe UnifiedPluginInstallerAgent (UPIA) in canonical Windows/macOS paths
 * or explicit caller-provided searchPaths.
 */
export async function detectUpiaBinary(
  options: DetectUpiaBinaryOptions = {},
): Promise<DetectUpiaBinaryResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const candidates = options.searchPaths ?? getDefaultUpiaPaths(platform, env);

  for (const candidate of candidates) {
    if (
      typeof candidate !== "string" ||
      candidate.trim().length === 0 ||
      candidate.includes("\u0000")
    ) {
      continue;
    }
    try {
      const info = await fs.stat(candidate);
      if (info.isFile()) {
        return { found: true, path: candidate };
      }
    } catch {
      // Try next candidate path.
    }
  }

  return { found: false, path: null };
}

/**
 * Installs a `.ccx` Adobe UXP plugin using Adobe's UnifiedPluginInstallerAgent (UPIA)
 * with zero UDT dependency. Always passes space-separated `["--install", resolvedCcxPath]`
 * via `execFile` (`shell: false`).
 */
export async function installUxpCcxWithUpia(
  options: InstallUxpCcxWithUpiaOptions,
): Promise<InstallUxpCcxWithUpiaResult> {
  const rawCcxPath = options.ccxPath;
  if (
    typeof rawCcxPath !== "string" ||
    rawCcxPath.trim().length === 0 ||
    rawCcxPath.includes("\u0000")
  ) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "ccxPath must be a non-empty file path without NUL bytes",
    );
  }
  if (!/\.ccx$/i.test(rawCcxPath.trim())) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `ccxPath '${rawCcxPath}' must point to a '.ccx' UXP package`,
    );
  }

  const resolvedCcxPath = path.resolve(rawCcxPath.trim());
  let ccxStat;
  try {
    ccxStat = await fs.lstat(resolvedCcxPath);
  } catch {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `UXP .ccx package not found at '${resolvedCcxPath}'`,
    );
  }

  if (ccxStat.isSymbolicLink()) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to install symlinked .ccx package: '${resolvedCcxPath}'`,
    );
  }
  if (!ccxStat.isFile()) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `UXP .ccx path must be a regular file: '${resolvedCcxPath}'`,
    );
  }

  let resolvedUpiaPath: string;
  if (options.upiaPath !== undefined) {
    if (
      typeof options.upiaPath !== "string" ||
      options.upiaPath.trim().length === 0 ||
      options.upiaPath.includes("\u0000")
    ) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "upiaPath must be a non-empty file path without NUL bytes",
      );
    }
    const candidateUpia = path.resolve(options.upiaPath.trim());
    try {
      const upiaStat = await fs.stat(candidateUpia);
      if (!upiaStat.isFile()) {
        throw new Error("not a file");
      }
      resolvedUpiaPath = candidateUpia;
    } catch {
      throw new PulseError(
        "ERR_DEPENDENCY_MISSING",
        `Adobe UnifiedPluginInstallerAgent (UPIA) was not found at '${candidateUpia}'. Install or update Adobe Creative Cloud Desktop and retry.`,
      );
    }
  } else {
    const detected = await detectUpiaBinary({
      platform: options.platform,
      env: options.env,
      searchPaths: options.searchPaths,
    });
    if (!detected.found || detected.path === null) {
      throw new PulseError(
        "ERR_DEPENDENCY_MISSING",
        "Adobe UnifiedPluginInstallerAgent (UPIA) was not found. Install or update Adobe Creative Cloud Desktop (which bundles UPIA) and retry.",
      );
    }
    resolvedUpiaPath = path.resolve(detected.path);
  }

  const dryRun = options.dryRun === true;
  const args = ["--install", resolvedCcxPath];

  if (dryRun) {
    return {
      installed: false,
      dryRun: true,
      ccxPath: resolvedCcxPath,
      upiaPath: resolvedUpiaPath,
      args,
      stdout: "",
      stderr: "",
    };
  }

  const execImpl = options.execFileImpl ?? defaultExecFile;
  try {
    const { stdout, stderr } = await execImpl(resolvedUpiaPath, args, {
      windowsHide: true,
      timeout: 60_000,
    });
    return {
      installed: true,
      dryRun: false,
      ccxPath: resolvedCcxPath,
      upiaPath: resolvedUpiaPath,
      args,
      stdout,
      stderr,
    };
  } catch (err) {
    if (err instanceof PulseError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new PulseError(
      "ERR_HOST_EXECUTION",
      `UnifiedPluginInstallerAgent failed while installing '${resolvedCcxPath}': ${message}`,
    );
  }
}
