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
import {
  CEP_BUNDLE_IDS,
  MACOS_ADOBE_APP_BUNDLES,
  UXP_BUNDLE_ID,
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

function getDefaultAdobePaths(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { premiere: string[]; afterEffects: string[] } {
  if (platform === "win32") {
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
    return {
      premiere: [
        path.join(programFiles, "Adobe", "Adobe Premiere Pro 2025", "Adobe Premiere Pro.exe"),
        path.join(programFilesX86, "Adobe", "Adobe Premiere Pro 2025", "Adobe Premiere Pro.exe"),
      ],
      afterEffects: [
        path.join(
          programFiles,
          "Adobe",
          "Adobe After Effects 2025",
          "Support Files",
          "AfterFX.exe",
        ),
        path.join(
          programFilesX86,
          "Adobe",
          "Adobe After Effects 2025",
          "Support Files",
          "AfterFX.exe",
        ),
      ],
    };
  }
  if (platform === "darwin") {
    return {
      premiere: [MACOS_ADOBE_APP_BUNDLES.premiere],
      afterEffects: [MACOS_ADOBE_APP_BUNDLES["after-effects"]],
    };
  }
  return { premiere: [], afterEffects: [] };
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

async function checkCsxsDebugMode(
  platform: NodeJS.Platform,
  execImpl: ExecFileFn,
): Promise<DoctorCheck> {
  if (platform === "darwin") {
    const domainResults: Record<string, boolean> = {};
    const missingDomains: string[] = [];

    for (const domain of CSXS_MACOS_DOMAINS) {
      try {
        const { stdout } = await execImpl("defaults", ["read", domain, "PlayerDebugMode"], {
          windowsHide: true,
          timeout: 10_000,
        });
        const enabled = stdout.trim() === "1";
        domainResults[domain] = enabled;
        if (!enabled) {
          missingDomains.push(domain);
        }
      } catch {
        domainResults[domain] = false;
        missingDomains.push(domain);
      }
    }

    if (missingDomains.length === 0) {
      return {
        id: "csxs-debug-mode",
        name: "macOS CSXS PlayerDebugMode",
        status: "pass",
        message: "PlayerDebugMode=1 enabled for com.adobe.CSXS.11 and com.adobe.CSXS.12",
        details: { domains: domainResults },
      };
    }

    const fixCommands = missingDomains
      .map((domain) => `defaults write ${domain} PlayerDebugMode 1`)
      .join(" && ");

    return {
      id: "csxs-debug-mode",
      name: "macOS CSXS PlayerDebugMode",
      status: "warn",
      message: `PlayerDebugMode is not enabled for: ${missingDomains.join(", ")}`,
      hint: `Run 'pulse setup' or '${fixCommands}' to enable macOS CEP debug mode.`,
      details: { domains: domainResults },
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

  const keyResults: Record<string, boolean> = {};
  const missingKeys: string[] = [];

  for (const key of CSXS_REGISTRY_KEYS) {
    try {
      const { stdout } = await execImpl("reg.exe", ["query", key, "/v", "PlayerDebugMode"], {
        windowsHide: true,
        timeout: 10_000,
      });
      const enabled = /PlayerDebugMode\s+REG_(?:SZ|DWORD)\s+(?:1|0x1)\b/i.test(stdout);
      keyResults[key] = enabled;
      if (!enabled) {
        missingKeys.push(key);
      }
    } catch {
      keyResults[key] = false;
      missingKeys.push(key);
    }
  }

  if (missingKeys.length === 0) {
    return {
      id: "csxs-debug-mode",
      name: "Windows CSXS PlayerDebugMode",
      status: "pass",
      message: "PlayerDebugMode=1 enabled for CSXS.11 and CSXS.12",
      details: { keys: keyResults },
    };
  }

  return {
    id: "csxs-debug-mode",
    name: "Windows CSXS PlayerDebugMode",
    status: "warn",
    message: `PlayerDebugMode is not enabled for: ${missingKeys.join(", ")}`,
    hint: "Run 'pulse setup' to enable HKCU\\Software\\Adobe\\CSXS.11 and CSXS.12 PlayerDebugMode.",
    details: { keys: keyResults },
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

  const defaultAdobe = getDefaultAdobePaths(platform, env);
  const premiereCandidates = options.adobeSearchDirs?.premiere ?? defaultAdobe.premiere;
  const aeCandidates = options.adobeSearchDirs?.afterEffects ?? defaultAdobe.afterEffects;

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
    "Adobe Premiere Pro 2025",
    premiereCandidates,
  );
  const premiereInstallPath =
    premiereInstallCheck.status === "pass" && typeof premiereInstallCheck.details?.path === "string"
      ? premiereInstallCheck.details.path
      : null;

  const checks: DoctorCheck[] = [
    nodeCheck,
    premiereInstallCheck,
    await checkAdobeInstall("adobe-ae", "Adobe After Effects 2025", aeCandidates),
    await checkDeployedCep("premiere", extensionsDir),
    await checkDeployedCep("after-effects", extensionsDir),
    await checkCsxsDebugMode(platform, execImpl),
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
