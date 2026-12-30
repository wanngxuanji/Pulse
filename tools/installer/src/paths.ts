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

export interface PulsePaths {
  repoRoot: string;
  projectDir: string;
  homeDir: string;
  dataDir: string;
  secretsDir: string;
  endpointsFile: string;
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
