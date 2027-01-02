import fs from "node:fs/promises";
import path from "node:path";
import {
  ClientIdSchema,
  PremiereRuntimeSchema,
  PulseAppIdSchema,
  PulseError,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type PremiereRuntime,
  type PulseAppId,
  type SkillInstallResult,
  type SkillInstallScope,
  type SkillTargetAgent,
} from "@pulse/protocol";
import { installSkills, isInsideDirectory } from "@pulse/skill-manager";
import {
  deployCepExtension,
  enableMacOsCsxsDebugMode,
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
import {
  MIN_PREMIERE_UXP_VERSION,
  MIN_UDT_VERSION,
  deployUxpBundle,
  type DeployUxpBundleResult,
} from "../uxp-deploy.js";

const DEFAULT_APPS: PulseAppId[] = ["premiere", "after-effects"];
const DEFAULT_CLIENTS: SkillTargetAgent[] = ["claude", "antigravity", "codex"];
const DEFAULT_CLIENT_ID = "mcp-client";

export interface SetupOptions {
  runtime?: PremiereRuntime;
  apps?: PulseAppId[];
  clients?: SkillTargetAgent[];
  scope?: SkillInstallScope;
  clientId?: string;
  repoRoot?: string;
  projectDir?: string;
  homeDir?: string;
  extensionsDir?: string;
  installedCepHashFile?: string;
  allowDowngrade?: boolean;
  uxpStagingDir?: string;
  uxpSourceDir?: string;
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
  runtime: PremiereRuntime;
  scope: SkillInstallScope;
  dryRun: boolean;
  apps: PulseAppId[];
  clients: SkillTargetAgent[];
  clientId: string;
  cepDeployments: DeployCepExtensionResult[];
  uxpDeployment: DeployUxpBundleResult | null;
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

async function resolveRealpathOrNearestAncestor(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const trailing: string[] = [];

  while (true) {
    try {
      const real = await fs.realpath(current);
      return trailing.length === 0 ? real : path.resolve(real, ...trailing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(targetPath);
      }
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Verifies that a project-scope MCP config path (and its `.bak` sibling) stays
 * strictly inside `projectDir` both lexically and after resolving symlinks/junctions
 * on any existing parent directory or leaf file.
 */
async function assertProjectMcpConfigContainment(
  candidatePath: string,
  projectDir: string,
  realProjectDir: string,
): Promise<void> {
  const resolvedProject = path.resolve(projectDir);
  const resolvedCandidate = path.resolve(candidatePath);

  if (!isInsideDirectory(resolvedCandidate, resolvedProject)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to write MCP config outside projectDir in project scope: '${resolvedCandidate}'`,
    );
  }

  const rel = path.relative(resolvedProject, resolvedCandidate);
  if (rel.length > 0) {
    const segments = rel.split(path.sep).filter((s) => s.length > 0);
    let current = resolvedProject;
    for (const seg of segments) {
      current = path.join(current, seg);
      let lstat;
      try {
        lstat = await fs.lstat(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          break;
        }
        throw err;
      }

      if (lstat.isSymbolicLink()) {
        let realCurrent: string;
        try {
          realCurrent = await fs.realpath(current);
        } catch {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Refusing to write MCP config through broken or escaping symlink: '${current}'`,
          );
        }
        if (!isInsideDirectory(realCurrent, realProjectDir)) {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Refusing to write MCP config outside projectDir via symlink: '${current}'`,
          );
        }
      }
    }
  }

  const realCandidate = await resolveRealpathOrNearestAncestor(resolvedCandidate);
  if (!isInsideDirectory(realCandidate, realProjectDir)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Refusing to write MCP config outside projectDir in project scope: '${resolvedCandidate}'`,
    );
  }
}

/**
 * Orchestrates Pulse setup: CEP deployment, Windows/macOS CSXS debug flags, safe atomic
 * MCP config merges, and Pulse skill installation.
 *
 * Defaults strictly to `scope: "project"` so user-global agent configs are never
 * modified unless `--scope user` is explicitly requested.
 */
export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const parsedRuntime = PremiereRuntimeSchema.safeParse(options.runtime ?? "cep");
  if (!parsedRuntime.success) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid setup runtime '${String(options.runtime)}' (expected: cep, uxp)`,
    );
  }
  const runtime = parsedRuntime.data;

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
  const installedCepHashFile = options.installedCepHashFile
    ? path.resolve(options.installedCepHashFile)
    : paths.installedCepHashFile;
  const uxpStagingDir = options.uxpStagingDir
    ? path.resolve(options.uxpStagingDir)
    : paths.uxpStagingDir;
  const uxpSourceDir = options.uxpSourceDir
    ? path.resolve(options.uxpSourceDir)
    : paths.uxpSourceDir;
  const skillsRoot = options.skillsRoot ? path.resolve(options.skillsRoot) : paths.skillsRoot;

  const warnings: string[] = [];
  const cepDeployments: DeployCepExtensionResult[] = [];
  const cepApps = runtime === "uxp" ? apps.filter((app) => app !== "premiere") : apps;

  if (!options.skipCep) {
    for (const app of cepApps) {
      const sourceDir = options.cepSources?.[app] ?? paths.cepSources[app];
      const deployment = await deployCepExtension({
        app,
        sourceDir,
        extensionsDir,
        hashFilePath: installedCepHashFile,
        allowDowngrade: options.allowDowngrade,
        symlink: options.symlink,
        dryRun,
        platform,
      });
      cepDeployments.push(deployment);
    }
  }

  let uxpDeployment: DeployUxpBundleResult | null = null;
  if (runtime === "uxp" && apps.includes("premiere")) {
    uxpDeployment = await deployUxpBundle({
      sourceDir: uxpSourceDir,
      uxpStagingDir,
      symlink: options.symlink,
      dryRun,
      platform,
    });
  }

  let debugMode: EnableCsxsDebugModeResult;
  if (options.skipCep) {
    debugMode = {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: "Skipped because --skip-cep was set",
    };
  } else if (cepApps.length === 0) {
    debugMode = {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: "Skipped because no CEP extensions were selected (runtime=uxp)",
    };
  } else if (options.noDebugMode) {
    debugMode = {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: "Skipped because --no-debug-mode was set",
    };
  } else if (platform === "win32") {
    debugMode = await enableWindowsCsxsDebugMode({
      execFileImpl: options.execFileImpl,
      dryRun,
      platform,
    });
  } else if (platform === "darwin") {
    debugMode = await enableMacOsCsxsDebugMode({
      execFileImpl: options.execFileImpl,
      dryRun,
      platform,
    });
  } else {
    debugMode = {
      applied: false,
      dryRun,
      keys: [],
      skippedReason: `CSXS PlayerDebugMode only applies to Windows and macOS (current platform: ${platform})`,
    };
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

    const clientTargets = clients.map((client) => ({
      client,
      configPath: resolveMcpConfigPath(client, scope, paths.projectDir, paths.homeDir),
    }));

    // Fail-closed isolation invariant: in project scope, verify ALL target paths
    // (including parent-directory symlinks/junctions and leaf/backup symlinks) stay
    // strictly inside projectDir BEFORE writing any config file.
    if (scope === "project") {
      const realProjectDir = await resolveRealpathOrNearestAncestor(paths.projectDir);
      for (const { configPath } of clientTargets) {
        await assertProjectMcpConfigContainment(configPath, paths.projectDir, realProjectDir);
        await assertProjectMcpConfigContainment(
          `${configPath}.bak`,
          paths.projectDir,
          realProjectDir,
        );
      }
    }

    for (const { client, configPath } of clientTargets) {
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
    runtime,
    scope,
    dryRun,
    apps,
    clients,
    clientId,
    cepDeployments,
    uxpDeployment,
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
    `Pulse setup ${result.dryRun ? "(dry-run) " : ""}complete [runtime=${result.runtime}, scope=${result.scope}, clientId=${result.clientId}]`,
  );

  if (result.cepDeployments.length > 0) {
    lines.push("CEP extensions:");
    for (const dep of result.cepDeployments) {
      lines.push(`  - ${dep.bundleId} (${dep.mode}) -> ${dep.destDir}`);
    }
  }

  if (result.uxpDeployment !== null) {
    lines.push("UXP bundle:");
    lines.push(
      `  - ${result.uxpDeployment.bundleId} (${result.uxpDeployment.mode}) -> ${result.uxpDeployment.destDir}`,
    );
    lines.push("Next steps (Premiere Pro UXP):");
    lines.push(
      `  - Load ${path.join(result.uxpDeployment.destDir, "manifest.json")} in Adobe UXP Developer Tool (>= ${MIN_UDT_VERSION}) on Premiere Pro >= ${MIN_PREMIERE_UXP_VERSION}.`,
    );
    lines.push("  - Start the local sidecar bridge with: pulse uxp-bridge");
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
