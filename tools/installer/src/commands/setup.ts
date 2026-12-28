import path from "node:path";
import {
  ClientIdSchema,
  PulseAppIdSchema,
  PulseError,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type PulseAppId,
  type SkillInstallResult,
  type SkillInstallScope,
  type SkillTargetAgent,
} from "@pulse/protocol";
import { installSkills, isInsideDirectory } from "@pulse/skill-manager";
import {
  deployCepExtension,
  enableWindowsCsxsDebugMode,
  type DeployCepExtensionResult,
  type EnableCsxsDebugModeResult,
  type ExecFileFn,
} from "../cep-deploy.js";
import {
  buildPulseMcpServers,
  mergeCodexTomlMcpConfig,
  mergeJsonMcpConfig,
  type McpMergeResult,
} from "../mcp-config.js";
import { resolveMcpConfigPath, resolvePulsePaths } from "../paths.js";

const DEFAULT_APPS: PulseAppId[] = ["premiere", "after-effects"];
const DEFAULT_CLIENTS: SkillTargetAgent[] = ["claude", "antigravity", "codex"];
const DEFAULT_CLIENT_ID = "mcp-client";

export interface SetupOptions {
  apps?: PulseAppId[];
  clients?: SkillTargetAgent[];
  scope?: SkillInstallScope;
  clientId?: string;
  repoRoot?: string;
  projectDir?: string;
  homeDir?: string;
  extensionsDir?: string;
  skillsRoot?: string;
  cepSources?: Partial<Record<PulseAppId, string>>;
  nodeExecPath?: string;
  discoveryFilePath?: string;
  symlink?: boolean;
  noDebugMode?: boolean;
  skipCep?: boolean;
  skipMcp?: boolean;
  skipSkills?: boolean;
  overwriteSkills?: boolean;
  dryRun?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileFn;
}

export interface SetupMcpClientReceipt {
  client: SkillTargetAgent;
  result: McpMergeResult;
}

export interface SetupResult {
  scope: SkillInstallScope;
  dryRun: boolean;
  apps: PulseAppId[];
  clients: SkillTargetAgent[];
  clientId: string;
  cepDeployments: DeployCepExtensionResult[];
  debugMode: EnableCsxsDebugModeResult;
  mcpConfigs: SetupMcpClientReceipt[];
  skills: SkillInstallResult | null;
  warnings: string[];
}

function dedupeApps(rawApps: PulseAppId[]): PulseAppId[] {
  if (!Array.isArray(rawApps) || rawApps.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "apps must contain at least one Pulse app");
  }
  const seen = new Set<PulseAppId>();
  for (const raw of rawApps) {
    const parsed = PulseAppIdSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unsupported Pulse app '${String(raw)}'`);
    }
    seen.add(parsed.data);
  }
  return [...seen];
}

function dedupeClients(rawClients: SkillTargetAgent[]): SkillTargetAgent[] {
  if (!Array.isArray(rawClients) || rawClients.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "clients must contain at least one target agent");
  }
  const seen = new Set<SkillTargetAgent>();
  for (const raw of rawClients) {
    const parsed = SkillTargetAgentSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unsupported client agent '${String(raw)}'`);
    }
    seen.add(parsed.data);
  }
  return [...seen];
}

/**
 * Orchestrates Pulse setup: CEP deployment, Windows CSXS debug flags, safe atomic
 * MCP config merges, and Pulse skill installation.
 *
 * Defaults strictly to `scope: "project"` so user-global agent configs are never
 * modified unless `--scope user` is explicitly requested.
 */
export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const parsedScope = SkillInstallScopeSchema.safeParse(options.scope ?? "project");
  if (!parsedScope.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid setup scope '${String(options.scope)}'`);
  }
  const scope = parsedScope.data;

  const apps = dedupeApps(options.apps ?? DEFAULT_APPS);
  const clients = dedupeClients(options.clients ?? DEFAULT_CLIENTS);

  const rawClientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const parsedClientId = ClientIdSchema.safeParse(rawClientId);
  if (!parsedClientId.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid clientId '${String(rawClientId)}'`);
  }
  const clientId = parsedClientId.data;

  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true;
  const paths = resolvePulsePaths({
    repoRoot: options.repoRoot,
    projectDir: options.projectDir,
    homeDir: options.homeDir,
    platform,
    env: options.env,
  });

  const extensionsDir = options.extensionsDir
    ? path.resolve(options.extensionsDir)
    : paths.cepExtensionsDir;
  const skillsRoot = options.skillsRoot ? path.resolve(options.skillsRoot) : paths.skillsRoot;

  const warnings: string[] = [];
  const cepDeployments: DeployCepExtensionResult[] = [];

  if (!options.skipCep) {
    for (const app of apps) {
      const sourceDir = options.cepSources?.[app] ?? paths.cepSources[app];
      const deployment = await deployCepExtension({
        app,
        sourceDir,
        extensionsDir,
        symlink: options.symlink,
        dryRun,
        platform,
      });
      cepDeployments.push(deployment);
    }
  }

  let debugMode: EnableCsxsDebugModeResult;
  if (options.skipCep) {
    debugMode = {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: "Skipped because --skip-cep was set",
    };
  } else if (options.noDebugMode) {
    debugMode = {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: "Skipped because --no-debug-mode was set",
    };
  } else {
    debugMode = await enableWindowsCsxsDebugMode({
      execFileImpl: options.execFileImpl,
      dryRun,
      platform,
    });
  }

  const mcpConfigs: SetupMcpClientReceipt[] = [];
  if (!options.skipMcp) {
    const servers = buildPulseMcpServers({
      repoRoot: paths.repoRoot,
      apps,
      clientId,
      nodeExecPath: options.nodeExecPath,
      discoveryFilePath: options.discoveryFilePath,
    });

    for (const client of clients) {
      const configPath = resolveMcpConfigPath(client, scope, paths.projectDir, paths.homeDir);

      // Fail-closed isolation invariant: project scope must NEVER escape projectDir.
      if (scope === "project" && !isInsideDirectory(configPath, paths.projectDir)) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Refusing to write MCP config outside projectDir in project scope: '${configPath}'`,
        );
      }

      const mergeResult =
        client === "codex"
          ? await mergeCodexTomlMcpConfig(configPath, servers, { dryRun })
          : await mergeJsonMcpConfig(configPath, servers, { dryRun });

      mcpConfigs.push({ client, result: mergeResult });
    }
  }

  let skills: SkillInstallResult | null = null;
  if (!options.skipSkills) {
    skills = await installSkills({
      skillsRoot,
      targets: clients,
      scope,
      allowUserScope: scope === "user",
      projectRoot: paths.projectDir,
      ...(scope === "user" ? { userHomeDir: paths.homeDir } : {}),
      overwrite: options.overwriteSkills === true,
      dryRun,
    });
    warnings.push(...skills.warnings);
  }

  return {
    scope,
    dryRun,
    apps,
    clients,
    clientId,
    cepDeployments,
    debugMode,
    mcpConfigs,
    skills,
    warnings,
  };
}

/** Formats a human-readable summary of `runSetup`. */
export function formatSetupResult(result: SetupResult): string {
  const lines: string[] = [];
  lines.push(
    `Pulse setup ${result.dryRun ? "(dry-run) " : ""}complete [scope=${result.scope}, clientId=${result.clientId}]`,
  );

  if (result.cepDeployments.length > 0) {
    lines.push("CEP extensions:");
    for (const dep of result.cepDeployments) {
      lines.push(`  - ${dep.bundleId} (${dep.mode}) -> ${dep.destDir}`);
    }
  }

  if (result.debugMode.applied) {
    lines.push(`CSXS PlayerDebugMode enabled: ${result.debugMode.keys.join(", ")}`);
  } else if (result.debugMode.dryRun && result.debugMode.keys.length > 0) {
    lines.push(`CSXS PlayerDebugMode (dry-run): ${result.debugMode.keys.join(", ")}`);
  } else if (result.debugMode.skippedReason) {
    lines.push(`CSXS PlayerDebugMode skipped: ${result.debugMode.skippedReason}`);
  }

  if (result.mcpConfigs.length > 0) {
    lines.push("MCP configs:");
    for (const item of result.mcpConfigs) {
      const status = item.result.changed
        ? item.result.created
          ? "created"
          : "updated"
        : "unchanged";
      const bakNote =
        item.result.backupPath && item.result.changed ? ` (backup: ${item.result.backupPath})` : "";
      lines.push(`  - ${item.client}: ${status} -> ${item.result.configPath}${bakNote}`);
    }
  }

  if (result.skills !== null) {
    lines.push("Skills:");
    for (const rec of result.skills.results) {
      lines.push(
        `  - ${rec.target}: installed=${rec.installedSkills.length}, skipped=${rec.skippedSkills.length} (${rec.destinationDir})`,
      );
    }
  }

  if (result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of result.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
