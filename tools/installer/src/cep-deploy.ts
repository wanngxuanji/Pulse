import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import { isInsideDirectory, normalizeForComparison } from "@pulse/skill-manager";
import { readInstalledCepHashStore, writeInstalledCepHashStore } from "./cep-hash-store.js";
import {
  computeBundleContentHash,
  parseCepManifestVersion,
  verifyCepSignature,
} from "./cep-signature.js";
import { CEP_BUNDLE_IDS, CEP_HOST_JSX_FILES } from "./paths.js";

export const CSXS_VERSIONS = [9, 10, 11, 12, 13, 14, 15] as const;

export const CSXS_REGISTRY_KEYS: readonly string[] = CSXS_VERSIONS.map(
  (version) => `HKCU\\Software\\Adobe\\CSXS.${version}`,
);

export const CSXS_MACOS_DOMAINS: readonly string[] = CSXS_VERSIONS.map(
  (version) => `com.adobe.CSXS.${version}`,
);

export interface ExecFileOptions {
  windowsHide?: boolean;
  timeout?: number;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

/** Spawns a subprocess with `execFile` and `shell: false` (never shell string interpolation). */
export const defaultExecFile: ExecFileFn = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        windowsHide: options.windowsHide ?? true,
        timeout: options.timeout ?? 15_000,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err !== null) {
          reject(err);
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });

export interface CepBundleValidationResult {
  valid: boolean;
  missingFiles: string[];
  requiredFiles: string[];
}

export interface DeployCepExtensionOptions {
  app: PulseAppId;
  sourceDir: string;
  extensionsDir: string;
  hashFilePath?: string;
  allowDowngrade?: boolean;
  symlink?: boolean;
  dryRun?: boolean;
  stopHtmlEngine?: boolean;
  execFileImpl?: ExecFileFn;
  platform?: NodeJS.Platform;
}

export interface StopCepHtmlEngineOptions {
  execFileImpl?: ExecFileFn;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}

export interface StopCepHtmlEngineResult {
  attempted: boolean;
  stopped: boolean;
  skippedReason?: string;
}

export interface DeployCepExtensionResult {
  app: PulseAppId;
  bundleId: string;
  sourceDir: string;
  destDir: string;
  mode: "copy" | "symlink";
  dryRun: boolean;
  version?: string | null;
  contentSha256?: string;
  signed?: boolean;
}

export interface EnableCsxsDebugModeOptions {
  execFileImpl?: ExecFileFn;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}

export interface EnableCsxsDebugModeResult {
  applied: boolean;
  dryRun: boolean;
  keys: string[];
  skippedReason?: string;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function tryCompareSemver(a: string, b: string): number | null {
  const parse = (raw: string): [number, number, number] | null => {
    const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.\d+)?(?:[-+].*)?$/i.exec(raw.trim());
    if (!match) {
      return null;
    }
    return [
      Number.parseInt(match[1] ?? "0", 10),
      Number.parseInt(match[2] ?? "0", 10),
      Number.parseInt(match[3] ?? "0", 10),
    ];
  };

  const partsA = parse(a);
  const partsB = parse(b);
  if (!partsA || !partsB) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    if (partsA[i]! !== partsB[i]!) {
      return partsA[i]! < partsB[i]! ? -1 : 1;
    }
  }
  return 0;
}

/** Validates that a CEP extension directory contains manifest.xml, panel-runtime.cjs, and host .jsx. */
export async function inspectCepBundle(
  app: PulseAppId,
  bundleDir: string,
): Promise<CepBundleValidationResult> {
  const parsedApp = PulseAppIdSchema.safeParse(app);
  if (!parsedApp.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Unsupported Pulse app '${String(app)}'`);
  }

  const resolvedDir = path.resolve(bundleDir);
  const requiredRelFiles = [
    path.join("CSXS", "manifest.xml"),
    "panel-runtime.cjs",
    CEP_HOST_JSX_FILES[parsedApp.data],
  ];
  const requiredFiles = requiredRelFiles.map((rel) => path.join(resolvedDir, rel));
  const missingFiles: string[] = [];

  for (let i = 0; i < requiredFiles.length; i += 1) {
    const absPath = requiredFiles[i]!;
    const relPath = requiredRelFiles[i]!;
    try {
      const info = await fs.stat(absPath);
      if (!info.isFile()) {
        missingFiles.push(relPath);
      }
    } catch {
      missingFiles.push(relPath);
    }
  }

  return {
    valid: missingFiles.length === 0,
    missingFiles,
    requiredFiles,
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

async function isSameTargetSymlink(destDir: string, sourceDir: string): Promise<boolean> {
  let info;
  try {
    info = await fs.lstat(destDir);
  } catch {
    return false;
  }
  if (!info.isSymbolicLink()) {
    return false;
  }
  try {
    const [realDest, realSource] = await Promise.all([
      fs.realpath(destDir),
      fs.realpath(sourceDir),
    ]);
    return normalizeForComparison(realDest) === normalizeForComparison(realSource);
  } catch {
    try {
      const rawLink = await fs.readlink(destDir);
      const resolvedLink = path.resolve(path.dirname(destDir), rawLink);
      return normalizeForComparison(resolvedLink) === normalizeForComparison(sourceDir);
    } catch {
      return false;
    }
  }
}

async function copyAndPruneInPlace(srcDir: string, destDir: string): Promise<void> {
  const sourceEntries = await fs.readdir(srcDir, { withFileTypes: true });
  const sourceNames = new Set(sourceEntries.map((entry) => entry.name));
  const destEntries = await fs.readdir(destDir, { withFileTypes: true });

  for (const destEntry of destEntries) {
    if (!sourceNames.has(destEntry.name)) {
      await fs.rm(path.join(destDir, destEntry.name), { recursive: true, force: true });
    }
  }

  for (const srcEntry of sourceEntries) {
    const srcPath = path.join(srcDir, srcEntry.name);
    const dstPath = path.join(destDir, srcEntry.name);

    let dstLstat = null;
    try {
      dstLstat = await fs.lstat(dstPath);
    } catch (err) {
      if (getErrorCode(err) !== "ENOENT") {
        throw err;
      }
    }

    if (srcEntry.isDirectory()) {
      if (dstLstat !== null && (dstLstat.isSymbolicLink() || !dstLstat.isDirectory())) {
        await removeExistingDeployTarget(dstPath);
      }
      await fs.mkdir(dstPath, { recursive: true });
      await copyAndPruneInPlace(srcPath, dstPath);
    } else if (srcEntry.isSymbolicLink()) {
      if (dstLstat !== null) {
        await removeExistingDeployTarget(dstPath);
      }
      const target = await fs.readlink(srcPath);
      await fs.symlink(target, dstPath);
    } else {
      if (dstLstat !== null && (dstLstat.isSymbolicLink() || dstLstat.isDirectory())) {
        await removeExistingDeployTarget(dstPath);
      }
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

/**
 * Stops `CEPHtmlEngine` using an exact process-name match with `shell: false`.
 * Non-fatal when the process is not currently running.
 */
export async function stopCepHtmlEngine(
  options: StopCepHtmlEngineOptions = {},
): Promise<StopCepHtmlEngineResult> {
  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true;

  if (dryRun) {
    return {
      attempted: false,
      stopped: false,
      skippedReason: "Skipped during dry-run",
    };
  }

  const execImpl = options.execFileImpl ?? defaultExecFile;
  if (platform === "win32") {
    try {
      await execImpl("taskkill.exe", ["/IM", "CEPHtmlEngine.exe", "/F"], {
        windowsHide: true,
        timeout: 10_000,
      });
      return { attempted: true, stopped: true };
    } catch {
      return { attempted: true, stopped: false };
    }
  }

  if (platform === "darwin") {
    try {
      await execImpl("pkill", ["-x", "CEPHtmlEngine"], {
        windowsHide: true,
        timeout: 10_000,
      });
      return { attempted: true, stopped: true };
    } catch {
      return { attempted: true, stopped: false };
    }
  }

  return {
    attempted: false,
    stopped: false,
    skippedReason: `CEPHtmlEngine stop only applies to Windows and macOS (current platform: ${platform})`,
  };
}

/**
 * Validates and deploys a built Pulse CEP extension bundle into the Adobe CEP extensions folder.
 * Refreshes copy deploys cleanly in place without creating `.bak`, `.tmp`, or marker files inside
 * `CEP/extensions/`, and preserves existing symlinks pointing to the same `sourceDir`.
 */
export async function deployCepExtension(
  options: DeployCepExtensionOptions,
): Promise<DeployCepExtensionResult> {
  const parsedApp = PulseAppIdSchema.safeParse(options.app);
  if (!parsedApp.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Unsupported Pulse app '${String(options.app)}'`);
  }

  const app = parsedApp.data;
  const sourceDir = path.resolve(options.sourceDir);
  const extensionsDir = path.resolve(options.extensionsDir);
  const bundleId = CEP_BUNDLE_IDS[app];
  const destDir = path.resolve(extensionsDir, bundleId);
  const mode = options.symlink === true ? "symlink" : "copy";
  const dryRun = options.dryRun === true;
  const platform = options.platform ?? process.platform;

  if (!isInsideDirectory(destDir, extensionsDir)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `CEP deploy target '${destDir}' escapes extensions directory '${extensionsDir}'`,
    );
  }

  const inspection = await inspectCepBundle(app, sourceDir);
  if (!inspection.valid) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `CEP bundle for '${app}' at '${sourceDir}' is incomplete (missing: ${inspection.missingFiles.join(", ")}). Run 'pnpm build' first.`,
    );
  }

  if (
    normalizeForComparison(sourceDir) === normalizeForComparison(destDir) ||
    isInsideDirectory(sourceDir, destDir) ||
    isInsideDirectory(destDir, sourceDir)
  ) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `CEP sourceDir ('${sourceDir}') and destDir ('${destDir}') cannot be the same or overlap`,
    );
  }

  const resolvedHashFilePath =
    options.hashFilePath !== undefined ? path.resolve(options.hashFilePath) : undefined;
  if (
    resolvedHashFilePath !== undefined &&
    (normalizeForComparison(resolvedHashFilePath) === normalizeForComparison(extensionsDir) ||
      isInsideDirectory(resolvedHashFilePath, extensionsDir))
  ) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to store CEP hash marker inside CEP/extensions/ ('${resolvedHashFilePath}')`,
    );
  }

  const manifestXml = await fs.readFile(path.join(sourceDir, "CSXS", "manifest.xml"), "utf8");
  const incomingVersion = parseCepManifestVersion(manifestXml);

  if (resolvedHashFilePath !== undefined) {
    const existingStore = await readInstalledCepHashStore(resolvedHashFilePath);
    const installedRecord = existingStore.apps[app];
    if (
      installedRecord?.version !== undefined &&
      installedRecord.version !== null &&
      incomingVersion !== null
    ) {
      const cmp = tryCompareSemver(incomingVersion, installedRecord.version);
      if (cmp !== null && cmp < 0 && options.allowDowngrade !== true) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Refusing to downgrade CEP bundle '${bundleId}' from v${installedRecord.version} to v${incomingVersion}. Pass allowDowngrade (or --allow-downgrade) to override.`,
        );
      }
    }
  }

  let contentSha256: string | undefined;
  let signed: boolean | undefined;

  if (!dryRun) {
    if (options.stopHtmlEngine === true) {
      await stopCepHtmlEngine({
        execFileImpl: options.execFileImpl,
        platform,
      });
    }

    await fs.mkdir(extensionsDir, { recursive: true });

    if (mode === "symlink") {
      if (!(await isSameTargetSymlink(destDir, sourceDir))) {
        await removeExistingDeployTarget(destDir);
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
      }
    } else {
      let existingDest = null;
      try {
        existingDest = await fs.lstat(destDir);
      } catch (err) {
        if (getErrorCode(err) !== "ENOENT") {
          throw err;
        }
      }

      if (existingDest === null) {
        await fs.cp(sourceDir, destDir, { recursive: true });
      } else if (existingDest.isSymbolicLink() || !existingDest.isDirectory()) {
        await removeExistingDeployTarget(destDir);
        await fs.cp(sourceDir, destDir, { recursive: true });
      } else {
        await copyAndPruneInPlace(sourceDir, destDir);
      }
    }

    if (resolvedHashFilePath !== undefined) {
      contentSha256 = await computeBundleContentHash(destDir);
      const sigResult = await verifyCepSignature(destDir);
      signed = sigResult.valid;

      const store = await readInstalledCepHashStore(resolvedHashFilePath);
      store.apps[app] = {
        bundleId,
        version: incomingVersion,
        contentSha256,
        signed,
        installedAt: new Date().toISOString(),
        mode,
      };
      await writeInstalledCepHashStore(resolvedHashFilePath, store);
    }
  }

  return {
    app,
    bundleId,
    sourceDir,
    destDir,
    mode,
    dryRun,
    version: incomingVersion,
    ...(contentSha256 !== undefined ? { contentSha256 } : {}),
    ...(signed !== undefined ? { signed } : {}),
  };
}

/**
 * Enables Adobe CEP `PlayerDebugMode = "1"` (`REG_SZ`) under
 * `HKCU\Software\Adobe\CSXS.9` through `CSXS.15` using `reg.exe` with `shell: false`.
 */
export async function enableWindowsCsxsDebugMode(
  options: EnableCsxsDebugModeOptions = {},
): Promise<EnableCsxsDebugModeResult> {
  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true;

  if (platform !== "win32") {
    return {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: `CSXS registry debug mode only applies to Windows (current platform: ${platform})`,
    };
  }

  if (dryRun) {
    return {
      applied: false,
      dryRun: true,
      keys: [...CSXS_REGISTRY_KEYS],
    };
  }

  const execImpl = options.execFileImpl ?? defaultExecFile;
  for (const key of CSXS_REGISTRY_KEYS) {
    await execImpl(
      "reg.exe",
      ["add", key, "/v", "PlayerDebugMode", "/t", "REG_SZ", "/d", "1", "/f"],
      { windowsHide: true },
    );
  }

  return {
    applied: true,
    dryRun: false,
    keys: [...CSXS_REGISTRY_KEYS],
  };
}

/**
 * Enables Adobe CEP `PlayerDebugMode = "1"` (`-string "1"`) on macOS for
 * `com.adobe.CSXS.9` through `com.adobe.CSXS.15` using `defaults write` with `shell: false`.
 */
export async function enableMacOsCsxsDebugMode(
  options: EnableCsxsDebugModeOptions = {},
): Promise<EnableCsxsDebugModeResult> {
  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true;

  if (platform !== "darwin") {
    return {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: `CSXS defaults debug mode only applies to macOS (current platform: ${platform})`,
    };
  }

  if (dryRun) {
    return {
      applied: false,
      dryRun: true,
      keys: [...CSXS_MACOS_DOMAINS],
    };
  }

  const execImpl = options.execFileImpl ?? defaultExecFile;
  for (const domain of CSXS_MACOS_DOMAINS) {
    await execImpl("defaults", ["write", domain, "PlayerDebugMode", "-string", "1"], {
      windowsHide: true,
    });
  }

  return {
    applied: true,
    dryRun: false,
    keys: [...CSXS_MACOS_DOMAINS],
  };
}

/**
 * Enables Adobe CEP `PlayerDebugMode = "1"` on the target platform across `CSXS.9-15`.
 */
export async function enableCsxsDebugMode(
  options: EnableCsxsDebugModeOptions = {},
): Promise<EnableCsxsDebugModeResult> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return enableWindowsCsxsDebugMode(options);
  }
  if (platform === "darwin") {
    return enableMacOsCsxsDebugMode(options);
  }
  return {
    applied: false,
    dryRun: options.dryRun === true,
    keys: [],
    skippedReason: `CSXS PlayerDebugMode only applies to Windows and macOS (current platform: ${platform})`,
  };
}
