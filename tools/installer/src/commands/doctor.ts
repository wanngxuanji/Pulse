import fs from "node:fs/promises";
import path from "node:path";
import { readUxpBridgeSession } from "@pulse/premiere-uxp-plugin";
import {
  PulseError,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type PulseAppId,
  type SkillInstallScope,
  type SkillTargetAgent,
} from "@pulse/protocol";
import {
  DEFAULT_PORTS,
  createPlatformSecretStore,
  readEndpointDiscovery,
  type SecretStore,
} from "@pulse/security";
import {
  CSXS_MACOS_DOMAINS,
  CSXS_REGISTRY_KEYS,
  defaultExecFile,
  inspectCepBundle,
  type ExecFileFn,
} from "../cep-deploy.js";
import { verifyCepSignature } from "../cep-signature.js";
import {
  CEP_BUNDLE_IDS,
  UXP_BUNDLE_ID,
  discoverAdobeInstallPaths,
  resolveMcpConfigPath,
  resolvePulsePaths,
} from "../paths.js";
import {
  MIN_PREMIERE_UXP_VERSION,
  MIN_UDT_VERSION,
  compareSemver,
  detectPremiereVersion,
  detectUxpDeveloperTool,
  inspectUxpBundle,
} from "../uxp-deploy.js";

const MIN_NODE_MAJOR = 20;
const DEFAULT_CLIENTS: SkillTargetAgent[] = ["claude", "antigravity", "codex"];
const FFMPEG_WINGET_HINT = "Install FFmpeg on Windows: winget install Gyan.FFmpeg";
const FFMPEG_BREW_HINT = "Install FFmpeg on macOS: brew install ffmpeg";

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorCheckStatus;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

const DEFAULT_MAX_CEP_LOG_FILES = 20;
const DEFAULT_MAX_CEP_LOG_BYTES = 256 * 1024;
const CEP_LOG_FILE_PATTERN = /^(?:CEP|CSXS).*\.log$/i;
const CEP_HOST_LOG_PATTERN = /^(?:CEP|CSXS)\d+-.*\.log$/i;
const SIGNATURE_FAILURE_PATTERN =
  /(?:signature verification failed|is not properly signed|invalid signature)/i;
const PULSE_EXTENSION_ID_PATTERN = /\b(com\.pulse\.(?:premiere|ae)(?:\.uxp)?)\b/i;

export interface CepSignatureFailureHit {
  logFile: string;
  lineNumber: number;
  extensionId: string | null;
  line: string;
}

export interface ScanCepSignatureFailureLogsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  logDirs?: string[];
  maxFiles?: number;
  maxBytesPerFile?: number;
}

export interface ScanCepSignatureFailureLogsResult {
  scannedDirs: string[];
  scannedFiles: string[];
  failures: CepSignatureFailureHit[];
}

export interface DoctorOptions {
  projectDir?: string;
  homeDir?: string;
  repoRoot?: string;
  scope?: SkillInstallScope;
  clients?: SkillTargetAgent[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  extensionsDir?: string;
  endpointsFile?: string;
  uxpStagingDir?: string;
  uxpSessionFile?: string;
  udtSearchPaths?: string[];
  premiereVersionOverride?: string | null;
  secretStore?: SecretStore;
  adobeSearchDirs?: {
    premiere?: string[];
    afterEffects?: string[];
  };
  cepLogDirs?: string[];
  macApplicationsDir?: string;
  execFileImpl?: ExecFileFn;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultCepLogDirs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) {
      return;
    }
    const resolved = path.resolve(trimmed);
    const key = platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(resolved);
    }
  };

  if (platform === "win32") {
    add(env.TEMP);
    add(env.TMP);
    const appData = env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
    add(path.join(appData, "Adobe", "CEP", "logs"));
  } else if (platform === "darwin") {
    add(path.join(homeDir, "Library", "Logs", "CSXS"));
  }

  return dirs;
}

async function readLogTailUtf8(filePath: string, maxBytes: number): Promise<string> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) {
      return "";
    }
    const readSize = Math.min(info.size, maxBytes);
    const offset = info.size - readSize;
    const buffer = Buffer.allocUnsafe(readSize);
    const { bytesRead } = await handle.read(buffer, 0, readSize, offset);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    return text;
  } finally {
    if (handle !== null) {
      await handle.close();
    }
  }
}

/**
 * Scans Adobe CEP log directories on Windows (`%TEMP%`, `%TMP%`, `%APPDATA%\Adobe\CEP\logs`)
 * and macOS (`~/Library/Logs/CSXS/`) for Pulse extension signature verification failures.
 */
export async function scanCepSignatureFailureLogs(
  options: ScanCepSignatureFailureLogsOptions = {},
): Promise<ScanCepSignatureFailureLogsResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir
    ? path.resolve(options.homeDir)
    : resolvePulsePaths({ platform, env }).homeDir;
  const scannedDirs = options.logDirs
    ? options.logDirs.map((dir) => path.resolve(dir))
    : resolveDefaultCepLogDirs(platform, env, homeDir);
  const maxFiles = Math.max(0, options.maxFiles ?? DEFAULT_MAX_CEP_LOG_FILES);
  const maxBytesPerFile = Math.max(1024, options.maxBytesPerFile ?? DEFAULT_MAX_CEP_LOG_BYTES);

  const candidates: Array<{ filePath: string; mtimeMs: number; isHostLog: boolean }> = [];
  for (const dir of scannedDirs) {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!CEP_LOG_FILE_PATTERN.test(entry)) {
        continue;
      }
      const filePath = path.join(dir, entry);
      try {
        const info = await fs.stat(filePath);
        if (info.isFile()) {
          candidates.push({
            filePath,
            mtimeMs: info.mtimeMs,
            isHostLog: CEP_HOST_LOG_PATTERN.test(entry),
          });
        }
      } catch {
        // Ignore unreadable or vanishing log files.
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.isHostLog !== b.isHostLog) {
      return a.isHostLog ? -1 : 1;
    }
    return b.mtimeMs - a.mtimeMs;
  });
  const selectedFiles = candidates.slice(0, maxFiles);
  const scannedFiles: string[] = [];
  const failures: CepSignatureFailureHit[] = [];

  for (const item of selectedFiles) {
    let content: string;
    try {
      content = await readLogTailUtf8(item.filePath, maxBytesPerFile);
    } catch {
      continue;
    }
    scannedFiles.push(item.filePath);

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!SIGNATURE_FAILURE_PATTERN.test(line)) {
        continue;
      }
      const pulseMatch = PULSE_EXTENSION_ID_PATTERN.exec(line);
      if (!pulseMatch?.[1]) {
        continue;
      }
      failures.push({
        logFile: item.filePath,
        lineNumber: i + 1,
        extensionId: pulseMatch[1],
        line: line.trim().slice(0, 300),
      });
    }
  }

  return { scannedDirs, scannedFiles, failures };
}

function parseNodeMajor(version: string): number | null {
  const cleaned = version.trim().replace(/^v/i, "");
  const majorStr = cleaned.split(".")[0];
  if (!majorStr || !/^\d+$/.test(majorStr)) {
    return null;
  }
  return Number.parseInt(majorStr, 10);
}

async function checkAdobeInstall(
  id: string,
  name: string,
  candidates: string[],
): Promise<DoctorCheck> {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return {
        id,
        name,
        status: "pass",
        message: `Found at ${candidate}`,
        details: { path: candidate },
      };
    }
  }
  return {
    id,
    name,
    status: "warn",
    message: `${name} was not found in standard install paths`,
    hint: `Verify ${name} is installed if you plan to automate it with Pulse.`,
    details: { searchedPaths: candidates },
  };
}

async function checkDeployedCep(app: PulseAppId, extensionsDir: string): Promise<DoctorCheck> {
  const bundleId = CEP_BUNDLE_IDS[app];
  const bundleDir = path.join(extensionsDir, bundleId);
  const id = app === "premiere" ? "cep-premiere" : "cep-ae";
  const name =
    app === "premiere" ? "CEP Extension (Premiere Pro)" : "CEP Extension (After Effects)";

  const inspection = await inspectCepBundle(app, bundleDir);
  if (inspection.valid) {
    return {
      id,
      name,
      status: "pass",
      message: `Deployed at ${bundleDir}`,
      details: { bundleId, path: bundleDir },
    };
  }

  return {
    id,
    name,
    status: "fail",
    message: `Missing or incomplete CEP bundle at ${bundleDir} (missing: ${inspection.missingFiles.join(", ")})`,
    hint: "Run 'pulse setup' after 'pnpm build' to deploy CEP extensions.",
    details: { bundleId, path: bundleDir, missingFiles: inspection.missingFiles },
  };
}

const SIGNED_BUNDLES_DEBUG_PASS_MESSAGE =
  "All deployed Pulse CEP bundles have verified signatures; PlayerDebugMode is not required";

interface DeployedCepSignatureSummary {
  deployedCount: number;
  verifiedSignedCount: number;
  allDeployedBundlesSigned: boolean;
  bundles: Record<
    string,
    {
      deployed: boolean;
      signed: boolean;
      bundleVersion: string | null;
      certificateSubject: string | null;
    }
  >;
}

async function inspectDeployedCepSignatures(
  extensionsDir: string,
): Promise<DeployedCepSignatureSummary> {
  const apps: PulseAppId[] = ["premiere", "after-effects"];
  let deployedCount = 0;
  let verifiedSignedCount = 0;
  const bundles: DeployedCepSignatureSummary["bundles"] = {};

  for (const app of apps) {
    const bundleId = CEP_BUNDLE_IDS[app];
    const bundleDir = path.join(extensionsDir, bundleId);
    const inspection = await inspectCepBundle(app, bundleDir);
    if (!inspection.valid) {
      bundles[bundleId] = {
        deployed: false,
        signed: false,
        bundleVersion: null,
        certificateSubject: null,
      };
      continue;
    }

    deployedCount += 1;
    try {
      const sig = await verifyCepSignature(bundleDir);
      if (sig.valid) {
        verifiedSignedCount += 1;
      }
      bundles[bundleId] = {
        deployed: true,
        signed: sig.valid,
        bundleVersion: sig.bundleVersion,
        certificateSubject: sig.certificateSubject,
      };
    } catch {
      bundles[bundleId] = {
        deployed: true,
        signed: false,
        bundleVersion: null,
        certificateSubject: null,
      };
    }
  }

  return {
    deployedCount,
    verifiedSignedCount,
    allDeployedBundlesSigned: deployedCount > 0 && verifiedSignedCount === deployedCount,
    bundles,
  };
}

async function checkCsxsDebugMode(
  platform: NodeJS.Platform,
  execImpl: ExecFileFn,
  signatureSummary: DeployedCepSignatureSummary,
): Promise<DoctorCheck> {
  if (platform === "darwin") {
    const domainResults: Record<string, { enabled: boolean; type?: string }> = {};
    const missingDomains: string[] = [];
    const wrongTypeDomains: Array<{ domain: string; type: string }> = [];

    for (const domain of CSXS_MACOS_DOMAINS) {
      try {
        const { stdout } = await execImpl("defaults", ["read", domain, "PlayerDebugMode"], {
          windowsHide: true,
          timeout: 10_000,
        });
        const value = stdout.trim();
        let reportedType: string | undefined;
        try {
          const typeResult = await execImpl("defaults", ["read-type", domain, "PlayerDebugMode"], {
            windowsHide: true,
            timeout: 10_000,
          });
          const rawType = typeResult.stdout.trim();
          const typeMatch = /^Type is\s+(.+)$/i.exec(rawType);
          if (typeMatch?.[1]) {
            reportedType = rawType;
            if (!/^string$/i.test(typeMatch[1].trim())) {
              wrongTypeDomains.push({ domain, type: rawType });
            }
          }
        } catch {
          // Older mocks or environments may not expose `read-type`; do not treat as fatal.
        }

        const isWrongType = wrongTypeDomains.some((item) => item.domain === domain);
        const enabled = !isWrongType && value === "1";
        domainResults[domain] = {
          enabled,
          ...(reportedType !== undefined ? { type: reportedType } : {}),
        };
        if (!enabled && !isWrongType) {
          missingDomains.push(domain);
        }
      } catch {
        domainResults[domain] = { enabled: false };
        missingDomains.push(domain);
      }
    }

    if (wrongTypeDomains.length > 0) {
      const fixCommands = wrongTypeDomains
        .map((item) => `defaults write ${item.domain} PlayerDebugMode -string 1`)
        .join(" && ");
      return {
        id: "csxs-debug-mode",
        name: "macOS CSXS PlayerDebugMode",
        status: "fail",
        message: `PlayerDebugMode has wrong plist type (must be string "1") for: ${wrongTypeDomains.map((d) => `${d.domain} (${d.type})`).join(", ")}`,
        hint: `Run 'pulse setup' or '${fixCommands}' so PlayerDebugMode is stored as a string "1".`,
        details: { domains: domainResults, wrongTypeDomains },
      };
    }

    if (missingDomains.length === 0) {
      return {
        id: "csxs-debug-mode",
        name: "macOS CSXS PlayerDebugMode",
        status: "pass",
        message: "PlayerDebugMode=1 (string) enabled for com.adobe.CSXS.9-15",
        details: { domains: domainResults, wrongTypeDomains: [] },
      };
    }

    if (signatureSummary.allDeployedBundlesSigned) {
      return {
        id: "csxs-debug-mode",
        name: "macOS CSXS PlayerDebugMode",
        status: "pass",
        message: SIGNED_BUNDLES_DEBUG_PASS_MESSAGE,
        details: {
          domains: domainResults,
          wrongTypeDomains: [],
          signedBundles: signatureSummary.bundles,
        },
      };
    }

    const fixCommands = missingDomains
      .map((domain) => `defaults write ${domain} PlayerDebugMode -string 1`)
      .join(" && ");

    return {
      id: "csxs-debug-mode",
      name: "macOS CSXS PlayerDebugMode",
      status: "warn",
      message: `PlayerDebugMode is not enabled for: ${missingDomains.join(", ")}`,
      hint: `Run 'pulse setup' or '${fixCommands}' to enable macOS CEP debug mode.`,
      details: { domains: domainResults, wrongTypeDomains: [] },
    };
  }

  if (platform !== "win32") {
    return {
      id: "csxs-debug-mode",
      name: "CSXS PlayerDebugMode",
      status: "pass",
      message: `Skipped on non-Windows/macOS platform (${platform})`,
    };
  }

  const keyResults: Record<string, { enabled: boolean; type?: string; value?: string }> = {};
  const missingKeys: string[] = [];
  const wrongTypeKeys: Array<{ key: string; type: string; value: string }> = [];

  for (const key of CSXS_REGISTRY_KEYS) {
    try {
      const { stdout } = await execImpl("reg.exe", ["query", key, "/v", "PlayerDebugMode"], {
        windowsHide: true,
        timeout: 10_000,
      });
      const match = /PlayerDebugMode\s+(REG_\w+)\s+(\S+)/i.exec(stdout);
      if (!match?.[1] || !match[2]) {
        keyResults[key] = { enabled: false };
        missingKeys.push(key);
        continue;
      }

      const regType = match[1].toUpperCase();
      const regValue = match[2];
      if (regType !== "REG_SZ") {
        keyResults[key] = { enabled: false, type: regType, value: regValue };
        wrongTypeKeys.push({ key, type: regType, value: regValue });
        continue;
      }

      const enabled = regValue === "1";
      keyResults[key] = { enabled, type: regType, value: regValue };
      if (!enabled) {
        missingKeys.push(key);
      }
    } catch {
      keyResults[key] = { enabled: false };
      missingKeys.push(key);
    }
  }

  if (wrongTypeKeys.length > 0) {
    const fixCommands = wrongTypeKeys
      .map((item) => `reg add "${item.key}" /v PlayerDebugMode /t REG_SZ /d 1 /f`)
      .join(" && ");
    return {
      id: "csxs-debug-mode",
      name: "Windows CSXS PlayerDebugMode",
      status: "fail",
      message: `PlayerDebugMode has wrong registry type (Adobe CEP requires REG_SZ "1") for: ${wrongTypeKeys.map((item) => `${item.key} (${item.type} ${item.value})`).join(", ")}`,
      hint: `Run 'pulse setup' or '${fixCommands}' to replace wrong-type entries with REG_SZ "1".`,
      details: { keys: keyResults, wrongTypeKeys },
    };
  }

  if (missingKeys.length === 0) {
    return {
      id: "csxs-debug-mode",
      name: "Windows CSXS PlayerDebugMode",
      status: "pass",
      message: "PlayerDebugMode=1 (REG_SZ) enabled for CSXS.9-15",
      details: { keys: keyResults, wrongTypeKeys: [] },
    };
  }

  if (signatureSummary.allDeployedBundlesSigned) {
    return {
      id: "csxs-debug-mode",
      name: "Windows CSXS PlayerDebugMode",
      status: "pass",
      message: SIGNED_BUNDLES_DEBUG_PASS_MESSAGE,
      details: {
        keys: keyResults,
        wrongTypeKeys: [],
        signedBundles: signatureSummary.bundles,
      },
    };
  }

  return {
    id: "csxs-debug-mode",
    name: "Windows CSXS PlayerDebugMode",
    status: "warn",
    message: `PlayerDebugMode is not enabled for: ${missingKeys.join(", ")}`,
    hint: "Run 'pulse setup' to enable HKCU\\Software\\Adobe\\CSXS.9-15 PlayerDebugMode as REG_SZ \"1\" (not needed for signed CEP bundles).",
    details: { keys: keyResults, wrongTypeKeys: [] },
  };
}

async function checkCepSignatureLogs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  logDirs?: string[],
): Promise<DoctorCheck> {
  const scan = await scanCepSignatureFailureLogs({
    platform,
    env,
    homeDir,
    logDirs,
  });

  if (scan.failures.length > 0) {
    const extensionIds = [...new Set(scan.failures.map((hit) => hit.extensionId ?? "unknown"))];
    const firstHit = scan.failures[0]!;
    const hint =
      platform === "darwin"
        ? "Verify PlayerDebugMode is set as string \"1\" (`defaults write com.adobe.CSXS.12 PlayerDebugMode -string 1`), re-run 'pulse setup', and restart Adobe."
        : "Verify PlayerDebugMode is set as REG_SZ \"1\" (not REG_DWORD), re-run 'pulse setup', and restart Adobe.";

    return {
      id: "cep-signature-logs",
      name: "CEP Signature Verification Logs",
      status: "fail",
      message: `Detected ${scan.failures.length} signature verification failure(s) for ${extensionIds.join(", ")} in ${firstHit.logFile}`,
      hint,
      details: {
        scannedDirs: scan.scannedDirs,
        scannedFilesCount: scan.scannedFiles.length,
        failureCount: scan.failures.length,
        failures: scan.failures.slice(0, 10),
      },
    };
  }

  return {
    id: "cep-signature-logs",
    name: "CEP Signature Verification Logs",
    status: "pass",
    message: `No Pulse CEP signature failures found (${scan.scannedFiles.length} log(s) scanned)`,
    details: {
      scannedDirs: scan.scannedDirs,
      scannedFilesCount: scan.scannedFiles.length,
      failureCount: 0,
    },
  };
}

async function checkBinaryTool(
  id: string,
  name: string,
  binary: string,
  execImpl: ExecFileFn,
  missingHint: string,
): Promise<DoctorCheck> {
  try {
    const { stdout } = await execImpl(binary, ["-version"], {
      windowsHide: true,
      timeout: 10_000,
    });
    const firstLine = stdout.split(/\r?\n/)[0]?.trim() || `${binary} available`;
    return {
      id,
      name,
      status: "pass",
      message: firstLine,
    };
  } catch {
    return {
      id,
      name,
      status: "fail",
      message: `${binary} was not found on PATH`,
      hint: missingHint,
    };
  }
}

async function checkFasterWhisper(
  platform: NodeJS.Platform,
  execImpl: ExecFileFn,
): Promise<DoctorCheck> {
  const pythonBinaries = platform === "win32" ? ["python", "py"] : ["python3", "python"];
  const script =
    "import faster_whisper; print(getattr(faster_whisper, '__version__', 'installed'))";

  for (const bin of pythonBinaries) {
    try {
      const { stdout } = await execImpl(bin, ["-c", script], {
        windowsHide: true,
        timeout: 10_000,
      });
      const version = stdout.trim() || "installed";
      return {
        id: "faster-whisper",
        name: "Python faster-whisper (optional)",
        status: "pass",
        message: `Available via ${bin} (${version})`,
      };
    } catch {
      // Try next Python binary candidate.
    }
  }

  return {
    id: "faster-whisper",
    name: "Python faster-whisper (optional)",
    status: "warn",
    message: "Optional faster-whisper Python package is not installed",
    hint: "Install for local speech transcription: pip install faster-whisper",
  };
}

async function checkEndpoints(endpointsFile: string): Promise<DoctorCheck> {
  const premiere = await readEndpointDiscovery(endpointsFile, "premiere");
  const ae = await readEndpointDiscovery(endpointsFile, "after-effects");

  const active: string[] = [];
  if (premiere !== null) {
    active.push(`premiere=${premiere.host}:${premiere.port} (pid ${premiere.pid})`);
  }
  if (ae !== null) {
    active.push(`after-effects=${ae.host}:${ae.port} (pid ${ae.pid})`);
  }

  if (active.length > 0) {
    return {
      id: "endpoints",
      name: "Live CEP Endpoints",
      status: "pass",
      message: active.join(", "),
      details: { endpointsFile, premiere, "after-effects": ae },
    };
  }

  return {
    id: "endpoints",
    name: "Live CEP Endpoints",
    status: "warn",
    message: `No live endpoints recorded in ${endpointsFile} (default ports: premiere=${DEFAULT_PORTS.premiere}, after-effects=${DEFAULT_PORTS["after-effects"]})`,
    hint: "Open the Pulse CEP panel inside Premiere Pro or After Effects to start the loopback server.",
    details: { endpointsFile, premiere: null, "after-effects": null },
  };
}

async function checkPairedClients(
  secretStore: SecretStore | null,
  unavailableReason: string | null,
): Promise<DoctorCheck> {
  if (secretStore === null) {
    return {
      id: "paired-clients",
      name: "Paired Client Credentials",
      status: "warn",
      message: unavailableReason ?? "No native OS secret store is available on this platform",
      hint: "Pulse native secret storage supports Windows (DPAPI) and macOS (Keychain).",
    };
  }

  // Security invariant: ONLY call listAgentIds (slot names), NEVER getAgentSecret.
  let premiereIds: string[] = [];
  let aeIds: string[] = [];
  try {
    premiereIds = await secretStore.listAgentIds("premiere");
    aeIds = await secretStore.listAgentIds("after-effects");
  } catch (err) {
    return {
      id: "paired-clients",
      name: "Paired Client Credentials",
      status: "warn",
      message: `Unable to enumerate paired client slots: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const total = premiereIds.length + aeIds.length;
  if (total > 0) {
    const parts: string[] = [];
    if (premiereIds.length > 0) {
      parts.push(`premiere=[${premiereIds.join(", ")}]`);
    }
    if (aeIds.length > 0) {
      parts.push(`after-effects=[${aeIds.join(", ")}]`);
    }
    return {
      id: "paired-clients",
      name: "Paired Client Credentials",
      status: "pass",
      message: `Paired slots: ${parts.join("; ")}`,
      details: { premiere: premiereIds, "after-effects": aeIds },
    };
  }

  return {
    id: "paired-clients",
    name: "Paired Client Credentials",
    status: "warn",
    message: "No paired clients found",
    hint: "Generate a pairing key in the Pulse panel and run 'pulse pair --key <pulse-pair-v1...> --pin <6-digit>'.",
    details: { premiere: [], "after-effects": [] },
  };
}

async function checkMcpConfigs(
  clients: SkillTargetAgent[],
  scope: SkillInstallScope,
  projectDir: string,
  homeDir: string,
): Promise<DoctorCheck> {
  const configured: string[] = [];
  const missing: string[] = [];
  const details: Record<string, { path: string; exists: boolean; hasPulseServers: boolean }> = {};

  for (const client of clients) {
    const configPath = resolveMcpConfigPath(client, scope, projectDir, homeDir);
    let raw: string | null = null;
    try {
      raw = await fs.readFile(configPath, "utf8");
    } catch {
      raw = null;
    }

    if (raw === null) {
      missing.push(`${client} (${configPath})`);
      details[client] = { path: configPath, exists: false, hasPulseServers: false };
      continue;
    }

    let hasPulseServers = false;
    if (client === "codex") {
      hasPulseServers =
        /^\s*\[mcp_servers\.(?:pulse-premiere|"pulse-premiere"|'pulse-premiere'|pulse-ae|"pulse-ae"|'pulse-ae')\]/m.test(
          raw,
        );
    } else {
      try {
        const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
        const servers = parsed?.mcpServers;
        hasPulseServers =
          typeof servers === "object" &&
          servers !== null &&
          ("pulse-premiere" in servers || "pulse-ae" in servers);
      } catch {
        hasPulseServers = false;
      }
    }

    details[client] = { path: configPath, exists: true, hasPulseServers };
    if (hasPulseServers) {
      configured.push(client);
    } else {
      missing.push(`${client} (no pulse servers in ${configPath})`);
    }
  }

  if (configured.length > 0) {
    return {
      id: "mcp-config",
      name: `MCP Configuration (${scope} scope)`,
      status: "pass",
      message: `Configured for: ${configured.join(", ")}${missing.length > 0 ? ` (missing: ${missing.length})` : ""}`,
      details,
    };
  }

  return {
    id: "mcp-config",
    name: `MCP Configuration (${scope} scope)`,
    status: "warn",
    message: `No Pulse MCP configs detected in ${scope} scope`,
    hint: `Run 'pulse setup${scope === "user" ? " --scope user" : ""}' to configure MCP clients.`,
    details,
  };
}

async function checkPremiereUxpVersion(
  premiereInstallPath: string | null,
  premiereVersionOverride: string | null | undefined,
  platform: NodeJS.Platform,
  execImpl: ExecFileFn,
): Promise<DoctorCheck> {
  const detectedVersion =
    premiereVersionOverride !== undefined
      ? premiereVersionOverride
      : premiereInstallPath !== null
        ? await detectPremiereVersion(premiereInstallPath, { platform, execFileImpl: execImpl })
        : null;

  if (detectedVersion !== null) {
    let meetsMinimum = false;
    try {
      meetsMinimum = compareSemver(detectedVersion, MIN_PREMIERE_UXP_VERSION) >= 0;
    } catch {
      meetsMinimum = false;
    }

    if (meetsMinimum) {
      return {
        id: "premiere-uxp-version",
        name: "Premiere Pro UXP Compatibility",
        status: "pass",
        message: `Premiere Pro ${detectedVersion} meets UXP minimum (>= ${MIN_PREMIERE_UXP_VERSION})`,
        details: {
          version: detectedVersion,
          minVersion: MIN_PREMIERE_UXP_VERSION,
          uxpSupported: true,
        },
      };
    }

    return {
      id: "premiere-uxp-version",
      name: "Premiere Pro UXP Compatibility",
      status: "warn",
      message: `Premiere Pro ${detectedVersion} is below UXP minimum (${MIN_PREMIERE_UXP_VERSION}); CEP 12 is recommended`,
      hint: `Keep default CEP 12 (--runtime cep) on Premiere Pro < ${MIN_PREMIERE_UXP_VERSION}, or upgrade to >= ${MIN_PREMIERE_UXP_VERSION} for --runtime uxp.`,
      details: {
        version: detectedVersion,
        minVersion: MIN_PREMIERE_UXP_VERSION,
        uxpSupported: false,
      },
    };
  }

  return {
    id: "premiere-uxp-version",
    name: "Premiere Pro UXP Compatibility",
    status: "warn",
    message: `Unable to verify Premiere Pro version for UXP (UXP requires >= ${MIN_PREMIERE_UXP_VERSION}; CEP 12 is recommended on < ${MIN_PREMIERE_UXP_VERSION})`,
    hint: `Default CEP 12 (--runtime cep) works across Premiere Pro 2025 builds; UXP requires >= ${MIN_PREMIERE_UXP_VERSION}.`,
    details: {
      version: null,
      minVersion: MIN_PREMIERE_UXP_VERSION,
      uxpSupported: false,
    },
  };
}

async function checkAdobeUdt(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  searchPaths?: string[],
): Promise<DoctorCheck> {
  const udt = await detectUxpDeveloperTool({ platform, env, searchPaths });
  if (udt.found && udt.path !== null) {
    return {
      id: "adobe-udt",
      name: "Adobe UXP Developer Tool (optional)",
      status: "pass",
      message: `Found at ${udt.path} (UDT >= ${MIN_UDT_VERSION} required for --runtime uxp)`,
      details: { found: true, path: udt.path, minVersion: MIN_UDT_VERSION },
    };
  }

  return {
    id: "adobe-udt",
    name: "Adobe UXP Developer Tool (optional)",
    status: "warn",
    message: `Adobe UXP Developer Tool (>= ${MIN_UDT_VERSION}) not found; only required for --runtime uxp`,
    hint: `Install Adobe UXP Developer Tool >= ${MIN_UDT_VERSION} if you plan to load the Premiere Pro UXP panel.`,
    details: { found: false, path: null, minVersion: MIN_UDT_VERSION },
  };
}

async function checkPremiereUxpBundle(
  uxpStagingDir: string,
  uxpSessionFile: string,
): Promise<DoctorCheck> {
  const inspection = await inspectUxpBundle(uxpStagingDir);
  let session: Awaited<ReturnType<typeof readUxpBridgeSession>> = null;
  try {
    session = await readUxpBridgeSession(uxpSessionFile);
  } catch {
    session = null;
  }

  // Security invariant: NEVER include session.secret anywhere in doctor output.
  const bridgeSession =
    session !== null
      ? {
          active: true,
          host: session.host,
          bridgePort: session.bridgePort,
          panelPort: session.panelPort,
          pid: session.pid,
          updatedAt: session.updatedAt,
        }
      : { active: false };

  if (inspection.valid && inspection.manifest !== null) {
    const sessionNote =
      session !== null
        ? `; active uxp-bridge on ${session.host}:${session.bridgePort} (panel ${session.panelPort}, pid ${session.pid})`
        : " (no active uxp-bridge session)";
    return {
      id: "premiere-uxp-bundle",
      name: "Premiere Pro UXP Bundle & Bridge (optional)",
      status: "pass",
      message: `Staged ${UXP_BUNDLE_ID} v${inspection.manifest.version} at ${inspection.bundleDir}${sessionNote}`,
      details: {
        bundleId: UXP_BUNDLE_ID,
        path: inspection.bundleDir,
        version: inspection.manifest.version,
        sessionFile: uxpSessionFile,
        bridgeSession,
      },
    };
  }

  const sessionNote =
    session !== null ? `; active uxp-bridge on ${session.host}:${session.bridgePort}` : "";
  const invalidManifestOnly =
    inspection.missingFiles.length === 0 && typeof inspection.error === "string";
  const message = invalidManifestOnly
    ? `Staged UXP bundle at ${inspection.bundleDir} is invalid (${inspection.error})${sessionNote}`
    : `UXP bundle not staged at ${inspection.bundleDir}${sessionNote}`;
  return {
    id: "premiere-uxp-bundle",
    name: "Premiere Pro UXP Bundle & Bridge (optional)",
    status: "warn",
    message,
    hint: `Run 'pulse setup --runtime uxp --apps premiere' to stage ${UXP_BUNDLE_ID} (requires Premiere Pro >= ${MIN_PREMIERE_UXP_VERSION}).`,
    details: {
      bundleId: UXP_BUNDLE_ID,
      path: inspection.bundleDir,
      missingFiles: inspection.missingFiles,
      ...(inspection.error !== undefined ? { error: inspection.error } : {}),
      sessionFile: uxpSessionFile,
      bridgeSession,
    },
  };
}

/**
 * Runs a strictly non-mutating diagnostic suite covering Node.js, Adobe 2025 apps,
 * deployed CEP bundles, Windows CSXS debug flags, FFmpeg/ffprobe, optional faster-whisper,
 * live `endpoints.json`, paired client slot names, and MCP config presence.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const parsedScope = SkillInstallScopeSchema.safeParse(options.scope ?? "project");
  if (!parsedScope.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid doctor scope '${String(options.scope)}'`);
  }
  const scope = parsedScope.data;

  const clients: SkillTargetAgent[] = [];
  for (const rawClient of options.clients ?? DEFAULT_CLIENTS) {
    const parsedClient = SkillTargetAgentSchema.safeParse(rawClient);
    if (!parsedClient.success) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unsupported client agent '${String(rawClient)}'`);
    }
    if (!clients.includes(parsedClient.data)) {
      clients.push(parsedClient.data);
    }
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execImpl = options.execFileImpl ?? defaultExecFile;
  const paths = resolvePulsePaths({
    repoRoot: options.repoRoot,
    projectDir: options.projectDir,
    homeDir: options.homeDir,
    platform,
    env,
  });

  const extensionsDir = options.extensionsDir
    ? path.resolve(options.extensionsDir)
    : paths.cepExtensionsDir;
  const endpointsFile = options.endpointsFile
    ? path.resolve(options.endpointsFile)
    : paths.endpointsFile;
  const uxpStagingDir = options.uxpStagingDir
    ? path.resolve(options.uxpStagingDir)
    : paths.uxpStagingDir;
  const uxpSessionFile = options.uxpSessionFile
    ? path.resolve(options.uxpSessionFile)
    : paths.uxpBridgeSessionFile;
  let secretStore: SecretStore | null = options.secretStore ?? null;
  let secretStoreUnavailableReason: string | null = null;
  if (secretStore === null) {
    try {
      secretStore = createPlatformSecretStore({
        platform,
        windowsOptions: { storageDir: paths.secretsDir },
        macosOptions: { indexDir: paths.secretsDir },
      });
    } catch (err) {
      secretStoreUnavailableReason = err instanceof Error ? err.message : String(err);
    }
  }

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const nodeMajor = parseNodeMajor(nodeVersion);
  const nodeCheck: DoctorCheck =
    nodeMajor !== null && nodeMajor >= MIN_NODE_MAJOR
      ? {
          id: "node-version",
          name: "Node.js Runtime",
          status: "pass",
          message: `Node.js v${nodeVersion} (>= ${MIN_NODE_MAJOR})`,
        }
      : {
          id: "node-version",
          name: "Node.js Runtime",
          status: "fail",
          message: `Node.js v${nodeVersion} is unsupported (requires >= ${MIN_NODE_MAJOR})`,
          hint: "Install Node.js 20 LTS or newer.",
        };

  const needsDiscovery =
    options.adobeSearchDirs?.premiere === undefined ||
    options.adobeSearchDirs?.afterEffects === undefined;
  const discoveredAdobe = needsDiscovery
    ? await discoverAdobeInstallPaths({
        platform,
        env,
        macApplicationsDir: options.macApplicationsDir,
        execFileImpl: execImpl,
      })
    : { premiere: [], afterEffects: [] };
  const premiereCandidates = options.adobeSearchDirs?.premiere ?? discoveredAdobe.premiere;
  const aeCandidates = options.adobeSearchDirs?.afterEffects ?? discoveredAdobe.afterEffects;

  const ffmpegHint =
    platform === "win32"
      ? FFMPEG_WINGET_HINT
      : platform === "darwin"
        ? FFMPEG_BREW_HINT
        : "Install FFmpeg and ensure it is available on PATH.";
  const ffprobeHint =
    platform === "win32"
      ? "Install FFmpeg (includes ffprobe) on Windows: winget install Gyan.FFmpeg"
      : platform === "darwin"
        ? "Install FFmpeg (includes ffprobe) on macOS: brew install ffmpeg"
        : "Install FFmpeg (includes ffprobe) and ensure it is available on PATH.";

  const premiereInstallCheck = await checkAdobeInstall(
    "adobe-premiere",
    "Adobe Premiere Pro",
    premiereCandidates,
  );
  const premiereInstallPath =
    premiereInstallCheck.status === "pass" && typeof premiereInstallCheck.details?.path === "string"
      ? premiereInstallCheck.details.path
      : null;

  const deployedCepSignatures = await inspectDeployedCepSignatures(extensionsDir);

  const checks: DoctorCheck[] = [
    nodeCheck,
    premiereInstallCheck,
    await checkAdobeInstall("adobe-ae", "Adobe After Effects", aeCandidates),
    await checkDeployedCep("premiere", extensionsDir),
    await checkDeployedCep("after-effects", extensionsDir),
    await checkCsxsDebugMode(platform, execImpl, deployedCepSignatures),
    await checkCepSignatureLogs(platform, env, paths.homeDir, options.cepLogDirs),
    await checkPremiereUxpVersion(
      premiereInstallPath,
      options.premiereVersionOverride,
      platform,
      execImpl,
    ),
    await checkAdobeUdt(platform, env, options.udtSearchPaths),
    await checkPremiereUxpBundle(uxpStagingDir, uxpSessionFile),
    await checkBinaryTool("ffmpeg", "FFmpeg", "ffmpeg", execImpl, ffmpegHint),
    await checkBinaryTool("ffprobe", "FFprobe", "ffprobe", execImpl, ffprobeHint),
    await checkFasterWhisper(platform, execImpl),
    await checkEndpoints(endpointsFile),
    await checkPairedClients(secretStore, secretStoreUnavailableReason),
    await checkMcpConfigs(clients, scope, paths.projectDir, paths.homeDir),
  ];

  const ok = checks.every((check) => check.status !== "fail");
  return { ok, checks };
}

/** Formats a human-readable diagnostic report for `pulse doctor`. */
export function formatDoctorReport(report: DoctorReport): string {
  const statusTag: Record<DoctorCheckStatus, string> = {
    pass: "PASS",
    warn: "WARN",
    fail: "FAIL",
  };
  const lines: string[] = [`Pulse Doctor: ${report.ok ? "OK" : "ISSUES FOUND"}`];
  for (const check of report.checks) {
    lines.push(`[${statusTag[check.status]}] ${check.name}: ${check.message}`);
    if (check.hint) {
      lines.push(`       Hint: ${check.hint}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
