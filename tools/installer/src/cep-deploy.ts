import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import { isInsideDirectory, normalizeForComparison } from "@pulse/skill-manager";
import { CEP_BUNDLE_IDS, CEP_HOST_JSX_FILES } from "./paths.js";

export const CSXS_REGISTRY_KEYS = [
  "HKCU\\Software\\Adobe\\CSXS.11",
  "HKCU\\Software\\Adobe\\CSXS.12",
] as const;

export const CSXS_MACOS_DOMAINS = ["com.adobe.CSXS.11", "com.adobe.CSXS.12"] as const;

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
  symlink?: boolean;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
}

export interface DeployCepExtensionResult {
  app: PulseAppId;
  bundleId: string;
  sourceDir: string;
  destDir: string;
  mode: "copy" | "symlink";
  dryRun: boolean;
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

/** Validates and deploys a built Pulse CEP extension bundle into the Adobe CEP extensions folder. */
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

  if (normalizeForComparison(sourceDir) === normalizeForComparison(destDir)) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `CEP sourceDir and destDir cannot be the same directory ('${destDir}')`,
    );
  }

  if (!dryRun) {
    await fs.mkdir(extensionsDir, { recursive: true });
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
    app,
    bundleId,
    sourceDir,
    destDir,
    mode,
    dryRun,
  };
}

/**
 * Enables Adobe CEP `PlayerDebugMode = "1"` under `HKCU\Software\Adobe\CSXS.11`
 * and `CSXS.12` using `reg.exe` with `shell: false`.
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
 * Enables Adobe CEP `PlayerDebugMode = "1"` on macOS for `com.adobe.CSXS.11`
 * and `com.adobe.CSXS.12` using `defaults write` with `shell: false`.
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
    await execImpl("defaults", ["write", domain, "PlayerDebugMode", "1"], {
      windowsHide: true,
    });
  }

  return {
    applied: true,
    dryRun: false,
    keys: [...CSXS_MACOS_DOMAINS],
  };
}
