import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PulseError,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type PulseAppId,
  type SkillInstallScope,
  type SkillTargetAgent,
} from "@pulse/protocol";

export const CEP_BUNDLE_IDS: Record<PulseAppId, string> = {
  premiere: "com.pulse.premiere",
  "after-effects": "com.pulse.ae",
};

export const UXP_BUNDLE_ID = "com.pulse.premiere.uxp";

export const CEP_HOST_JSX_FILES: Record<PulseAppId, string> = {
  premiere: path.join("host", "pulse-premiere-host.jsx"),
  "after-effects": path.join("host", "pulse-ae-host.jsx"),
};

export const MACOS_ADOBE_APP_DIRS: Record<PulseAppId, string> = {
  premiere: "/Applications/Adobe Premiere Pro 2025",
  "after-effects": "/Applications/Adobe After Effects 2025",
};

export const MACOS_ADOBE_APP_BUNDLES: Record<PulseAppId, string> = {
  premiere: "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app",
  "after-effects": "/Applications/Adobe After Effects 2025/Adobe After Effects 2025.app",
};

export const ADOBE_DISCOVERY_YEARS = [2025, 2026, 2024] as const;

const PREMIERE_DIR_PATTERN = /^Adobe Premiere Pro(?: (20\d{2})| \(Beta\))?$/i;
const PREMIERE_APP_PATTERN = /^Adobe Premiere Pro(?: (20\d{2})| \(Beta\))?\.app$/i;
const AE_DIR_PATTERN = /^Adobe After Effects(?: (20\d{2})| \(Beta\))?$/i;
const AE_APP_PATTERN = /^Adobe After Effects(?: (20\d{2})| \(Beta\))?\.app$/i;

const WINDOWS_SECONDARY_ADOBE_ROOTS = [
  "D:\\Program Files\\Adobe",
  "D:\\Adobe",
  "C:\\Adobe",
  "E:\\Program Files\\Adobe",
  "E:\\Adobe",
] as const;

export interface AdobeDiscoveryExecFn {
  (
    file: string,
    args: readonly string[],
    options?: { windowsHide?: boolean; timeout?: number },
  ): Promise<{ stdout: string; stderr: string }>;
}

const defaultAdobeDiscoveryExec: AdobeDiscoveryExecFn = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        windowsHide: options.windowsHide ?? true,
        timeout: options.timeout ?? 10_000,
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

export interface DiscoverAdobeInstallPathsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFileImpl?: AdobeDiscoveryExecFn;
  secondaryAdobeRoots?: readonly string[];
  macApplicationsDir?: string;
}

export interface DiscoveredAdobeInstallPaths {
  premiere: string[];
  afterEffects: string[];
}

function normalizeCandidateKey(candidate: string, platform: NodeJS.Platform): string {
  const normalized = candidate.trim().replace(/[\\/]+$/, "");
  return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
}

function addUniqueCandidate(
  target: string[],
  seen: Set<string>,
  candidate: string,
  platform: NodeJS.Platform,
): void {
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return;
  }
  const key = normalizeCandidateKey(trimmed, platform);
  if (!seen.has(key)) {
    seen.add(key);
    target.push(trimmed);
  }
}

function parseAdobeSortWeight(entryName: string): number {
  const yearMatch = /\b(20\d{2})\b/.exec(entryName);
  if (yearMatch?.[1]) {
    const year = Number.parseInt(yearMatch[1], 10);
    return year >= 2024 ? year : 0;
  }
  if (/\(Beta\)/i.test(entryName)) {
    return 1000;
  }
  return 500;
}

async function scanWindowsAdobeRoot(
  adobeRoot: string,
  app: "premiere" | "after-effects",
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(adobeRoot);
  } catch {
    return [];
  }

  const pattern = app === "premiere" ? PREMIERE_DIR_PATTERN : AE_DIR_PATTERN;
  const matched = entries
    .filter((name) => {
      if (!pattern.test(name)) {
        return false;
      }
      const yearMatch = /\b(20\d{2})\b/.exec(name);
      return yearMatch?.[1] ? Number.parseInt(yearMatch[1], 10) >= 2024 : true;
    })
    .sort((a, b) => parseAdobeSortWeight(b) - parseAdobeSortWeight(a));

  return matched.map((name) =>
    app === "premiere"
      ? path.join(adobeRoot, name, "Adobe Premiere Pro.exe")
      : path.join(adobeRoot, name, "Support Files", "AfterFX.exe"),
  );
}

function parseWindowsRegistryPaths(stdout: string): string[] {
  const results: string[] = [];
  const lineRegex = /^\s*(?:\(Default\)|ApplicationPath|InstallPath)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = lineRegex.exec(rawLine);
    const rawValue = match?.[1]?.trim();
    if (!rawValue) {
      continue;
    }
    const unquoted =
      rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2
        ? rawValue.slice(1, -1).trim()
        : rawValue;
    if (unquoted.length > 0) {
      results.push(unquoted);
    }
  }
  return results;
}

async function discoverWindowsRegistryAdobePaths(
  execFileImpl: AdobeDiscoveryExecFn,
  app: "premiere" | "after-effects",
): Promise<string[]> {
  const queries =
    app === "premiere"
      ? [
          [
            "query",
            "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Adobe Premiere Pro.exe",
            "/ve",
          ],
          ["query", "HKLM\\SOFTWARE\\Adobe\\Premiere Pro", "/s", "/v", "ApplicationPath"],
          ["query", "HKLM\\SOFTWARE\\Adobe\\Premiere Pro", "/s", "/v", "InstallPath"],
        ]
      : [
          [
            "query",
            "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\AfterFX.exe",
            "/ve",
          ],
          ["query", "HKLM\\SOFTWARE\\Adobe\\After Effects", "/s", "/v", "InstallPath"],
        ];

  const found: string[] = [];
  for (const args of queries) {
    try {
      const { stdout } = await execFileImpl("reg.exe", args, {
        windowsHide: true,
        timeout: 10_000,
      });
      for (const regValue of parseWindowsRegistryPaths(stdout)) {
        if (/\.exe$/i.test(regValue)) {
          found.push(regValue);
        } else if (app === "premiere") {
          found.push(path.win32.join(regValue, "Adobe Premiere Pro.exe"));
        } else {
          found.push(path.win32.join(regValue, "Support Files", "AfterFX.exe"));
          found.push(path.win32.join(regValue, "AfterFX.exe"));
        }
      }
    } catch {
      // Missing key or unavailable reg.exe is non-fatal.
    }
  }
  return found;
}

function collectWindowsEnvHintPaths(
  env: NodeJS.ProcessEnv,
  app: "premiere" | "after-effects",
): string[] {
  const results: string[] = [];
  const exeName = app === "premiere" ? "Adobe Premiere Pro.exe" : "AfterFX.exe";
  const hintVars =
    app === "premiere"
      ? [env.ADOBE_PREMIERE_PATH, env.PULSE_PREMIERE_PATH]
      : [env.ADOBE_AFTER_EFFECTS_PATH, env.PULSE_AE_PATH];

  for (const rawHint of hintVars) {
    const trimmed = rawHint?.trim();
    if (!trimmed) {
      continue;
    }
    results.push(/\.exe$/i.test(trimmed) ? trimmed : path.win32.join(trimmed, exeName));
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  for (const segment of rawPath.split(";")) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (
      app === "premiere"
        ? /premiere/i.test(trimmed)
        : /after effects/i.test(trimmed) || /afterfx/i.test(trimmed)
    ) {
      results.push(path.win32.join(trimmed, exeName));
    }
  }

  return results;
}

async function scanMacOsAdobeApplications(
  applicationsDir: string,
  app: "premiere" | "after-effects",
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(applicationsDir);
  } catch {
    return [];
  }

  const dirPattern = app === "premiere" ? PREMIERE_DIR_PATTERN : AE_DIR_PATTERN;
  const appPattern = app === "premiere" ? PREMIERE_APP_PATTERN : AE_APP_PATTERN;
  const matched: Array<{ candidate: string; weight: number }> = [];

  for (const name of entries) {
    const yearMatch = /\b(20\d{2})\b/.exec(name);
    if (yearMatch?.[1] && Number.parseInt(yearMatch[1], 10) < 2024) {
      continue;
    }
    if (dirPattern.test(name)) {
      matched.push({
        candidate: path.join(applicationsDir, name, `${name}.app`),
        weight: parseAdobeSortWeight(name),
      });
    } else if (appPattern.test(name)) {
      matched.push({
        candidate: path.join(applicationsDir, name),
        weight: parseAdobeSortWeight(name),
      });
    }
  }

  matched.sort((a, b) => b.weight - a.weight);
  return matched.map((item) => item.candidate);
}

/**
 * Discovers Adobe Premiere Pro and After Effects candidate install paths across:
 * - Windows (4 layers): Program Files, Windows Registry, common secondary drives, PATH/env hints
 * - macOS (multi-year 2024-2026+): `/Applications` scan plus canonical fallback bundles
 */
export async function discoverAdobeInstallPaths(
  options: DiscoverAdobeInstallPathsOptions = {},
): Promise<DiscoveredAdobeInstallPaths> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (platform === "win32") {
    const premiere: string[] = [];
    const afterEffects: string[] = [];
    const seenPremiere = new Set<string>();
    const seenAe = new Set<string>();

    // Layer 1: Standard Program Files roots
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)";
    const layer1Roots = [path.join(programFiles, "Adobe"), path.join(programFilesX86, "Adobe")];
    for (const root of layer1Roots) {
      for (const candidate of await scanWindowsAdobeRoot(root, "premiere")) {
        addUniqueCandidate(premiere, seenPremiere, candidate, platform);
      }
      for (const candidate of await scanWindowsAdobeRoot(root, "after-effects")) {
        addUniqueCandidate(afterEffects, seenAe, candidate, platform);
      }
    }
    for (const year of ADOBE_DISCOVERY_YEARS) {
      addUniqueCandidate(
        premiere,
        seenPremiere,
        path.join(programFiles, "Adobe", `Adobe Premiere Pro ${year}`, "Adobe Premiere Pro.exe"),
        platform,
      );
      addUniqueCandidate(
        premiere,
        seenPremiere,
        path.join(programFilesX86, "Adobe", `Adobe Premiere Pro ${year}`, "Adobe Premiere Pro.exe"),
        platform,
      );
      addUniqueCandidate(
        afterEffects,
        seenAe,
        path.join(
          programFiles,
          "Adobe",
          `Adobe After Effects ${year}`,
          "Support Files",
          "AfterFX.exe",
        ),
        platform,
      );
      addUniqueCandidate(
        afterEffects,
        seenAe,
        path.join(
          programFilesX86,
          "Adobe",
          `Adobe After Effects ${year}`,
          "Support Files",
          "AfterFX.exe",
        ),
        platform,
      );
    }

    // Layer 2: Windows Registry (App Paths + HKLM\SOFTWARE\Adobe\...)
    const execImpl = options.execFileImpl ?? defaultAdobeDiscoveryExec;
    for (const candidate of await discoverWindowsRegistryAdobePaths(execImpl, "premiere")) {
      addUniqueCandidate(premiere, seenPremiere, candidate, platform);
    }
    for (const candidate of await discoverWindowsRegistryAdobePaths(execImpl, "after-effects")) {
      addUniqueCandidate(afterEffects, seenAe, candidate, platform);
    }

    // Layer 3: Common secondary drives and custom roots
    const layer3Roots = options.secondaryAdobeRoots ?? WINDOWS_SECONDARY_ADOBE_ROOTS;
    for (const root of layer3Roots) {
      for (const candidate of await scanWindowsAdobeRoot(root, "premiere")) {
        addUniqueCandidate(premiere, seenPremiere, candidate, platform);
      }
      for (const candidate of await scanWindowsAdobeRoot(root, "after-effects")) {
        addUniqueCandidate(afterEffects, seenAe, candidate, platform);
      }
    }

    // Layer 4: PATH and user-configured environment variable hints
    for (const candidate of collectWindowsEnvHintPaths(env, "premiere")) {
      addUniqueCandidate(premiere, seenPremiere, candidate, platform);
    }
    for (const candidate of collectWindowsEnvHintPaths(env, "after-effects")) {
      addUniqueCandidate(afterEffects, seenAe, candidate, platform);
    }

    return { premiere, afterEffects };
  }

  if (platform === "darwin") {
    const applicationsDir = options.macApplicationsDir ?? "/Applications";
    const premiere: string[] = [];
    const afterEffects: string[] = [];
    const seenPremiere = new Set<string>();
    const seenAe = new Set<string>();

    for (const candidate of await scanMacOsAdobeApplications(applicationsDir, "premiere")) {
      addUniqueCandidate(premiere, seenPremiere, candidate, platform);
    }
    for (const candidate of await scanMacOsAdobeApplications(applicationsDir, "after-effects")) {
      addUniqueCandidate(afterEffects, seenAe, candidate, platform);
    }

    addUniqueCandidate(premiere, seenPremiere, MACOS_ADOBE_APP_BUNDLES.premiere, platform);
    addUniqueCandidate(afterEffects, seenAe, MACOS_ADOBE_APP_BUNDLES["after-effects"], platform);

    for (const year of ADOBE_DISCOVERY_YEARS) {
      addUniqueCandidate(
        premiere,
        seenPremiere,
        `/Applications/Adobe Premiere Pro ${year}/Adobe Premiere Pro ${year}.app`,
        platform,
      );
      addUniqueCandidate(
        afterEffects,
        seenAe,
        `/Applications/Adobe After Effects ${year}/Adobe After Effects ${year}.app`,
        platform,
      );
    }
    addUniqueCandidate(
      premiere,
      seenPremiere,
      "/Applications/Adobe Premiere Pro (Beta)/Adobe Premiere Pro (Beta).app",
      platform,
    );
    addUniqueCandidate(
      afterEffects,
      seenAe,
      "/Applications/Adobe After Effects (Beta)/Adobe After Effects (Beta).app",
      platform,
    );

    return { premiere, afterEffects };
  }

  return { premiere: [], afterEffects: [] };
}

export interface PulsePaths {
  repoRoot: string;
  projectDir: string;
  homeDir: string;
  dataDir: string;
  secretsDir: string;
  endpointsFile: string;
  installedCepHashFile: string;
  cepExtensionsDir: string;
  uxpStagingDir: string;
  uxpBridgeSessionFile: string;
  uxpSourceDir: string;
  skillsRoot: string;
  cepSources: Record<PulseAppId, string>;
  mcpEntrypoints: Record<PulseAppId, string>;
}

export interface ResolvePulsePathsOptions {
  repoRoot?: string;
  projectDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

function assertNonEmptyPath(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", `${label} must be a non-empty path`);
  }
  return path.resolve(value);
}

/** Resolves the Pulse monorepo root relative to `@pulse/cli`. */
export function resolveDefaultRepoRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..", "..", "..");
}

/** Resolves the per-user Pulse runtime data directory (endpoints + DPAPI secrets). */
export function resolvePulseDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const resolvedHome = assertNonEmptyPath(homeDir, "homeDir");
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    const base =
      localAppData && localAppData.length > 0
        ? path.resolve(localAppData)
        : path.join(resolvedHome, "AppData", "Local");
    return path.join(base, "Pulse");
  }
  if (platform === "darwin") {
    return path.join(resolvedHome, "Library", "Application Support", "Pulse");
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const base =
    xdgDataHome && xdgDataHome.length > 0
      ? path.resolve(xdgDataHome)
      : path.join(resolvedHome, ".local", "share");
  return path.join(base, "pulse");
}

/** Resolves the Adobe CEP extensions directory for the target platform. */
export function resolveCepExtensionsDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const resolvedHome = assertNonEmptyPath(homeDir, "homeDir");
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    const base =
      appData && appData.length > 0
        ? path.resolve(appData)
        : path.join(resolvedHome, "AppData", "Roaming");
    return path.join(base, "Adobe", "CEP", "extensions");
  }
  if (platform === "darwin") {
    return path.join(resolvedHome, "Library", "Application Support", "Adobe", "CEP", "extensions");
  }
  return path.join(resolvedHome, ".adobe", "CEP", "extensions");
}

/**
 * Resolves the MCP config file path for a target agent and install scope.
 * Project scope writes strictly inside `projectDir`; user scope writes inside `homeDir`.
 */
export function resolveMcpConfigPath(
  agent: SkillTargetAgent,
  scope: SkillInstallScope,
  projectDir: string,
  homeDir: string = os.homedir(),
): string {
  const parsedAgent = SkillTargetAgentSchema.safeParse(agent);
  if (!parsedAgent.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Unsupported MCP client agent '${String(agent)}'`);
  }
  const parsedScope = SkillInstallScopeSchema.safeParse(scope);
  if (!parsedScope.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Unsupported MCP config scope '${String(scope)}'`);
  }

  if (parsedScope.data === "project") {
    const resolvedProject = assertNonEmptyPath(projectDir, "projectDir");
    switch (parsedAgent.data) {
      case "claude":
        return path.resolve(resolvedProject, ".mcp.json");
      case "antigravity":
        return path.resolve(resolvedProject, ".antigravity", "mcp.json");
      case "codex":
        return path.resolve(resolvedProject, ".codex", "config.toml");
    }
  }

  const resolvedHome = assertNonEmptyPath(homeDir, "homeDir");
  switch (parsedAgent.data) {
    case "claude":
      return path.resolve(resolvedHome, ".claude.json");
    case "antigravity":
      return path.resolve(resolvedHome, ".gemini", "config", "mcp_config.json");
    case "codex":
      return path.resolve(resolvedHome, ".codex", "config.toml");
  }
}

/** Resolves all canonical Pulse repository, project, CEP, and runtime data paths. */
export function resolvePulsePaths(options: ResolvePulsePathsOptions = {}): PulsePaths {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const repoRoot = assertNonEmptyPath(options.repoRoot ?? resolveDefaultRepoRoot(), "repoRoot");
  const projectDir = assertNonEmptyPath(options.projectDir ?? process.cwd(), "projectDir");
  const homeDir = assertNonEmptyPath(options.homeDir ?? os.homedir(), "homeDir");
  const dataDir = resolvePulseDataDir(platform, env, homeDir);
  const cepExtensionsDir = resolveCepExtensionsDir(platform, env, homeDir);
  const pulseDir = path.join(homeDir, ".pulse");

  return {
    repoRoot,
    projectDir,
    homeDir,
    dataDir,
    secretsDir: path.join(dataDir, "secrets"),
    endpointsFile: path.join(dataDir, "endpoints.json"),
    installedCepHashFile: path.join(dataDir, "installed-cep-hash.json"),
    cepExtensionsDir,
    uxpStagingDir: path.join(pulseDir, "uxp"),
    uxpBridgeSessionFile: path.join(pulseDir, "uxp-bridge-session.json"),
    uxpSourceDir: path.join(repoRoot, "apps", "pulse-premiere", "uxp-plugin", "dist", "uxp-bundle"),
    skillsRoot: path.join(repoRoot, ".agents", "skills"),
    cepSources: {
      premiere: path.join(repoRoot, "apps", "pulse-premiere", "cep-plugin", "dist", "cep"),
      "after-effects": path.join(repoRoot, "apps", "pulse-ae", "cep-plugin", "dist", "cep"),
    },
    mcpEntrypoints: {
      premiere: path.join(repoRoot, "apps", "pulse-premiere", "mcp-server", "dist", "cli.js"),
      "after-effects": path.join(repoRoot, "apps", "pulse-ae", "mcp-server", "dist", "cli.js"),
    },
  };
}
