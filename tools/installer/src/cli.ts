#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClientIdSchema,
  PremiereRuntimeSchema,
  PulseAppIdSchema,
  PulseError,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type PremiereRuntime,
  type PulseAppId,
  type SkillInstallScope,
  type SkillTargetAgent,
} from "@pulse/protocol";
import type { SecretStore } from "@pulse/security";
import type { ExecFileFn } from "./cep-deploy.js";
import { formatDiagnosticsReport, runDiagnostics } from "./commands/diagnostics.js";
import { formatDoctorReport, runDoctor } from "./commands/doctor.js";
import {
  formatPairResult,
  runPair,
  type PairVerificationClient,
  type PairVerificationClientOptions,
} from "./commands/pair.js";
import { formatSetupResult, runSetup } from "./commands/setup.js";
import {
  formatSkillsInstall,
  formatSkillsList,
  runSkillsInstall,
  runSkillsList,
} from "./commands/skills.js";
import {
  formatUxpBridgeStatus,
  runUxpBridge,
  type RunUxpBridgeOptions,
} from "./commands/uxp-bridge.js";
import { resolvePulsePaths } from "./paths.js";
import { PULSE_CLI_VERSION } from "./version.js";

export { PULSE_CLI_VERSION };

export type ParsedCliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | {
      kind: "setup";
      runtime: PremiereRuntime;
      apps?: PulseAppId[];
      clients?: SkillTargetAgent[];
      scope: SkillInstallScope;
      clientId?: string;
      projectDir?: string;
      repoRoot?: string;
      skillsRoot?: string;
      symlink: boolean;
      allowDowngrade: boolean;
      noDebugMode: boolean;
      skipCep: boolean;
      skipMcp: boolean;
      skipSkills: boolean;
      overwriteSkills: boolean;
      dryRun: boolean;
      json: boolean;
    }
  | {
      kind: "uxp-bridge";
      port?: number;
      bridgePort?: number;
      discoveryFilePath?: string;
      sessionFilePath?: string;
      confirmMutations?: boolean;
      allowDestructive?: boolean;
      json: boolean;
    }
  | {
      kind: "pair";
      pairingKey: string;
      pin: string;
      verify: boolean;
      discoveryFilePath?: string;
      port?: number;
      json: boolean;
    }
  | {
      kind: "doctor";
      scope: SkillInstallScope;
      clients?: SkillTargetAgent[];
      projectDir?: string;
      repoRoot?: string;
      json: boolean;
    }
  | {
      kind: "diagnostics";
      scope: SkillInstallScope;
      clients?: SkillTargetAgent[];
      projectDir?: string;
      repoRoot?: string;
      json: boolean;
    }
  | {
      kind: "skills-list";
      skillsRoot?: string;
      repoRoot?: string;
      json: boolean;
    }
  | {
      kind: "skills-install";
      targets?: SkillTargetAgent[];
      scope: SkillInstallScope;
      projectDir?: string;
      repoRoot?: string;
      skillsRoot?: string;
      skillNames?: string[];
      overwrite: boolean;
      dryRun: boolean;
      json: boolean;
    };

export interface CliRuntimeDeps {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  cwd?: string;
  homeDir?: string;
  extensionsDir?: string;
  endpointsFile?: string;
  uxpStagingDir?: string;
  uxpSourceDir?: string;
  uxpSessionFile?: string;
  udtSearchPaths?: string[];
  premiereVersionOverride?: string | null;
  secretsDir?: string;
  secretStore?: SecretStore;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  nodeExecPath?: string;
  adobeSearchDirs?: { premiere?: string[]; afterEffects?: string[] };
  cepLogDirs?: string[];
  execFileImpl?: ExecFileFn;
  verifyClientFactory?: (opts: PairVerificationClientOptions) => PairVerificationClient;
  uxpBridgeFactory?: RunUxpBridgeOptions["bridgeFactory"];
  uxpBridgeSignal?: AbortSignal;
}

export function getCliHelpText(): string {
  return [
    `Pulse CLI v${PULSE_CLI_VERSION}`,
    "",
    "Usage:",
    "  pulse setup [options]           Deploy CEP or UXP bundles, merge MCP configs, install skills",
    "  pulse uxp-bridge [options]      Run the local Premiere Pro 25.6+ UXP sidecar bridge",
    "  pulse pair --key <k> --pin <p>  Pair an agent client using a Pulse panel pairing bundle",
    "  pulse doctor [--json]           Run read-only environment and integration diagnostics",
    "  pulse diagnostics [--json]      Generate a strictly redacted support diagnostics report",
    "  pulse skills list [--json]      List available local Pulse skills",
    "  pulse skills install [options]  Install skills into project (default) or user scope",
    "",
    "Global options:",
    "  -h, --help                      Show this help message",
    "  -v, --version                   Print CLI version",
    "",
    "Common options:",
    "  --runtime <cep|uxp>             Premiere Pro plugin runtime for setup (default: cep)",
    "  --scope <project|user>          Install scope (default: project)",
    "  --clients <list>                Comma-separated: claude,antigravity,codex",
    "  --apps <list>                   Comma-separated: premiere,after-effects",
    "  --dry-run                       Preview actions without writing files",
    "  --json                          Output machine-readable JSON",
    "",
  ].join("\n");
}

function readFlagValue(argv: string[], index: number, flag: string): [string, number] {
  const token = argv[index] ?? "";
  if (token === flag) {
    const next = argv[index + 1];
    if (next === undefined || next.length === 0 || next.startsWith("-")) {
      throw new PulseError("ERR_INVALID_PARAMS", `Missing value for ${flag}`);
    }
    return [next, index + 1];
  }
  const value = token.slice(flag.length + 1);
  if (value.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", `Missing value for ${flag}`);
  }
  return [value, index];
}

function matchFlag(token: string, flag: string): boolean {
  return token === flag || token.startsWith(`${flag}=`);
}

function parseCsvList(raw: string, label: string): string[] {
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (items.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", `Empty list for ${label}`);
  }
  return items;
}

function parseAppsList(raw: string): PulseAppId[] {
  return parseCsvList(raw, "--apps").map((item) => {
    const parsed = PulseAppIdSchema.safeParse(item);
    if (!parsed.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Invalid app '${item}' (expected: premiere, after-effects)`,
      );
    }
    return parsed.data;
  });
}

function parseClientsList(raw: string, flagName: string): SkillTargetAgent[] {
  return parseCsvList(raw, flagName).map((item) => {
    const parsed = SkillTargetAgentSchema.safeParse(item);
    if (!parsed.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Invalid client '${item}' (expected: claude, antigravity, codex)`,
      );
    }
    return parsed.data;
  });
}

function parseScopeFlag(raw: string): SkillInstallScope {
  const parsed = SkillInstallScopeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid scope '${raw}' (expected: project, user)`);
  }
  return parsed.data;
}

function parseRuntimeFlag(raw: string): PremiereRuntime {
  const parsed = PremiereRuntimeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid --runtime '${raw}' (expected: cep, uxp)`);
  }
  return parsed.data;
}

function parsePortFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid ${flagName} '${raw}'`);
  }
  const parsedPort = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid ${flagName} '${raw}'`);
  }
  return parsedPort;
}

/** Deterministically parses CLI arguments into a typed command structure. */
export function parseCliCommand(argv: string[]): ParsedCliCommand {
  if (argv.length === 0) {
    return { kind: "help" };
  }

  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    return { kind: "help" };
  }
  if (first === "--version" || first === "-v") {
    return { kind: "version" };
  }

  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    return { kind: "help" };
  }

  if (first === "setup") {
    let runtime: PremiereRuntime = "cep";
    let apps: PulseAppId[] | undefined;
    let clients: SkillTargetAgent[] | undefined;
    let scope: SkillInstallScope = "project";
    let clientId: string | undefined;
    let projectDir: string | undefined;
    let repoRoot: string | undefined;
    let skillsRoot: string | undefined;
    let symlink = false;
    let allowDowngrade = false;
    let noDebugMode = false;
    let skipCep = false;
    let skipMcp = false;
    let skipSkills = false;
    let overwriteSkills = false;
    let dryRun = false;
    let json = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (matchFlag(arg, "--runtime")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--runtime");
        runtime = parseRuntimeFlag(val);
        i = nextIdx;
      } else if (matchFlag(arg, "--apps") || matchFlag(arg, "--app")) {
        const flag = matchFlag(arg, "--apps") ? "--apps" : "--app";
        const [val, nextIdx] = readFlagValue(rest, i, flag);
        apps = [...(apps ?? []), ...parseAppsList(val)];
        i = nextIdx;
      } else if (matchFlag(arg, "--clients") || matchFlag(arg, "--client")) {
        const flag = matchFlag(arg, "--clients") ? "--clients" : "--client";
        const [val, nextIdx] = readFlagValue(rest, i, flag);
        clients = [...(clients ?? []), ...parseClientsList(val, flag)];
        i = nextIdx;
      } else if (matchFlag(arg, "--scope")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--scope");
        scope = parseScopeFlag(val);
        i = nextIdx;
      } else if (matchFlag(arg, "--client-id")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--client-id");
        const parsedId = ClientIdSchema.safeParse(val);
        if (!parsedId.success) {
          throw new PulseError("ERR_INVALID_PARAMS", `Invalid --client-id '${val}'`);
        }
        clientId = parsedId.data;
        i = nextIdx;
      } else if (matchFlag(arg, "--project-dir")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--project-dir");
        projectDir = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--repo-root")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--repo-root");
        repoRoot = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--skills-root")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--skills-root");
        skillsRoot = val;
        i = nextIdx;
      } else if (arg === "--symlink") {
        symlink = true;
      } else if (arg === "--allow-downgrade") {
        allowDowngrade = true;
      } else if (arg === "--no-debug-mode") {
        noDebugMode = true;
      } else if (arg === "--skip-cep") {
        skipCep = true;
      } else if (arg === "--skip-mcp") {
        skipMcp = true;
      } else if (arg === "--skip-skills") {
        skipSkills = true;
      } else if (arg === "--overwrite-skills") {
        overwriteSkills = true;
      } else if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new PulseError("ERR_INVALID_PARAMS", `Unknown option for 'setup': ${arg}`);
      }
    }

    return {
      kind: "setup",
      runtime,
      ...(apps !== undefined ? { apps } : {}),
      ...(clients !== undefined ? { clients } : {}),
      scope,
      ...(clientId !== undefined ? { clientId } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      ...(skillsRoot !== undefined ? { skillsRoot } : {}),
      symlink,
      allowDowngrade,
      noDebugMode,
      skipCep,
      skipMcp,
      skipSkills,
      overwriteSkills,
      dryRun,
      json,
    };
  }

  if (first === "uxp-bridge") {
    let port: number | undefined;
    let bridgePort: number | undefined;
    let discoveryFilePath: string | undefined;
    let sessionFilePath: string | undefined;
    let confirmMutations: boolean | undefined;
    let allowDestructive: boolean | undefined;
    let json = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (matchFlag(arg, "--port")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--port");
        port = parsePortFlag(val, "--port");
        i = nextIdx;
      } else if (matchFlag(arg, "--bridge-port")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--bridge-port");
        bridgePort = parsePortFlag(val, "--bridge-port");
        i = nextIdx;
      } else if (matchFlag(arg, "--discovery-file")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--discovery-file");
        discoveryFilePath = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--session-file")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--session-file");
        sessionFilePath = val;
        i = nextIdx;
      } else if (arg === "--confirm-mutations") {
        confirmMutations = true;
      } else if (arg === "--no-confirm-mutations") {
        confirmMutations = false;
      } else if (arg === "--allow-destructive") {
        allowDestructive = true;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new PulseError("ERR_INVALID_PARAMS", `Unknown option for 'uxp-bridge': ${arg}`);
      }
    }

    return {
      kind: "uxp-bridge",
      ...(port !== undefined ? { port } : {}),
      ...(bridgePort !== undefined ? { bridgePort } : {}),
      ...(discoveryFilePath !== undefined ? { discoveryFilePath } : {}),
      ...(sessionFilePath !== undefined ? { sessionFilePath } : {}),
      ...(confirmMutations !== undefined ? { confirmMutations } : {}),
      ...(allowDestructive !== undefined ? { allowDestructive } : {}),
      json,
    };
  }

  if (first === "pair") {
    let pairingKey: string | undefined;
    let pin: string | undefined;
    let verify = false;
    let discoveryFilePath: string | undefined;
    let port: number | undefined;
    let json = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (matchFlag(arg, "--key") || matchFlag(arg, "--pairing-key")) {
        const flag = matchFlag(arg, "--key") ? "--key" : "--pairing-key";
        const [val, nextIdx] = readFlagValue(rest, i, flag);
        pairingKey = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--pin")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--pin");
        pin = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--discovery-file")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--discovery-file");
        discoveryFilePath = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--port")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--port");
        port = parsePortFlag(val, "--port");
        i = nextIdx;
      } else if (arg === "--verify") {
        verify = true;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new PulseError("ERR_INVALID_PARAMS", `Unknown option for 'pair': ${arg}`);
      }
    }

    if (!pairingKey) {
      throw new PulseError("ERR_INVALID_PARAMS", "Missing required --key option for 'pair'");
    }
    if (!pin) {
      throw new PulseError("ERR_INVALID_PARAMS", "Missing required --pin option for 'pair'");
    }

    return {
      kind: "pair",
      pairingKey,
      pin,
      verify,
      ...(discoveryFilePath !== undefined ? { discoveryFilePath } : {}),
      ...(port !== undefined ? { port } : {}),
      json,
    };
  }

  if (first === "doctor" || first === "diagnostics") {
    let scope: SkillInstallScope = "project";
    let clients: SkillTargetAgent[] | undefined;
    let projectDir: string | undefined;
    let repoRoot: string | undefined;
    let json = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (matchFlag(arg, "--scope")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--scope");
        scope = parseScopeFlag(val);
        i = nextIdx;
      } else if (matchFlag(arg, "--clients")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--clients");
        clients = [...(clients ?? []), ...parseClientsList(val, "--clients")];
        i = nextIdx;
      } else if (matchFlag(arg, "--project-dir")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--project-dir");
        projectDir = val;
        i = nextIdx;
      } else if (matchFlag(arg, "--repo-root")) {
        const [val, nextIdx] = readFlagValue(rest, i, "--repo-root");
        repoRoot = val;
        i = nextIdx;
      } else if (arg === "--json") {
        json = true;
      } else {
        throw new PulseError("ERR_INVALID_PARAMS", `Unknown option for '${first}': ${arg}`);
      }
    }

    return {
      kind: first,
      scope,
      ...(clients !== undefined ? { clients } : {}),
      ...(projectDir !== undefined ? { projectDir } : {}),
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      json,
    };
  }

  if (first === "skills") {
    const sub = rest[0];
    if (!sub) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "Missing subcommand for 'skills' (expected: list, install)",
      );
    }
    const subRest = rest.slice(1);

    if (sub === "list") {
      let skillsRoot: string | undefined;
      let repoRoot: string | undefined;
      let json = false;

      for (let i = 0; i < subRest.length; i += 1) {
        const arg = subRest[i]!;
        if (matchFlag(arg, "--skills-root")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--skills-root");
          skillsRoot = val;
          i = nextIdx;
        } else if (matchFlag(arg, "--repo-root")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--repo-root");
          repoRoot = val;
          i = nextIdx;
        } else if (arg === "--json") {
          json = true;
        } else {
          throw new PulseError("ERR_INVALID_PARAMS", `Unknown option for 'skills list': ${arg}`);
        }
      }

      return {
        kind: "skills-list",
        ...(skillsRoot !== undefined ? { skillsRoot } : {}),
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        json,
      };
    }

    if (sub === "install") {
      let targets: SkillTargetAgent[] | undefined;
      let scope: SkillInstallScope = "project";
      let projectDir: string | undefined;
      let repoRoot: string | undefined;
      let skillsRoot: string | undefined;
      let skillNames: string[] | undefined;
      let overwrite = false;
      let dryRun = false;
      let json = false;

      for (let i = 0; i < subRest.length; i += 1) {
        const arg = subRest[i]!;
        if (matchFlag(arg, "--targets") || matchFlag(arg, "--clients")) {
          const flag = matchFlag(arg, "--targets") ? "--targets" : "--clients";
          const [val, nextIdx] = readFlagValue(subRest, i, flag);
          targets = [...(targets ?? []), ...parseClientsList(val, flag)];
          i = nextIdx;
        } else if (matchFlag(arg, "--scope")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--scope");
          scope = parseScopeFlag(val);
          i = nextIdx;
        } else if (matchFlag(arg, "--project-dir")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--project-dir");
          projectDir = val;
          i = nextIdx;
        } else if (matchFlag(arg, "--repo-root")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--repo-root");
          repoRoot = val;
          i = nextIdx;
        } else if (matchFlag(arg, "--skills-root")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--skills-root");
          skillsRoot = val;
          i = nextIdx;
        } else if (matchFlag(arg, "--skills")) {
          const [val, nextIdx] = readFlagValue(subRest, i, "--skills");
          skillNames = [...(skillNames ?? []), ...parseCsvList(val, "--skills")];
          i = nextIdx;
        } else if (arg === "--overwrite") {
          overwrite = true;
        } else if (arg === "--dry-run") {
          dryRun = true;
        } else if (arg === "--json") {
          json = true;
        } else {
          throw new PulseError("ERR_INVALID_PARAMS", `Unknown option for 'skills install': ${arg}`);
        }
      }

      return {
        kind: "skills-install",
        ...(targets !== undefined ? { targets } : {}),
        scope,
        ...(projectDir !== undefined ? { projectDir } : {}),
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        ...(skillsRoot !== undefined ? { skillsRoot } : {}),
        ...(skillNames !== undefined ? { skillNames } : {}),
        overwrite,
        dryRun,
        json,
      };
    }

    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Unknown subcommand for 'skills': ${sub} (expected: list, install)`,
    );
  }

  throw new PulseError("ERR_INVALID_PARAMS", `Unknown command: ${first}`);
}

/** Executes the Pulse CLI command and returns a POSIX exit code (`0` on success, `1` on failure). */
export async function runCli(argv: string[], deps: CliRuntimeDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = deps.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  try {
    const command = parseCliCommand(argv);

    switch (command.kind) {
      case "help":
        stdout(getCliHelpText());
        return 0;

      case "version":
        stdout(`@pulse/cli ${PULSE_CLI_VERSION}\n`);
        return 0;

      case "setup": {
        const result = await runSetup({
          runtime: command.runtime,
          apps: command.apps,
          clients: command.clients,
          scope: command.scope,
          clientId: command.clientId,
          projectDir: command.projectDir ?? deps.cwd,
          repoRoot: command.repoRoot,
          skillsRoot: command.skillsRoot,
          homeDir: deps.homeDir,
          extensionsDir: deps.extensionsDir,
          uxpStagingDir: deps.uxpStagingDir,
          uxpSourceDir: deps.uxpSourceDir,
          nodeExecPath: deps.nodeExecPath,
          symlink: command.symlink,
          allowDowngrade: command.allowDowngrade,
          noDebugMode: command.noDebugMode,
          skipCep: command.skipCep,
          skipMcp: command.skipMcp,
          skipSkills: command.skipSkills,
          overwriteSkills: command.overwriteSkills,
          dryRun: command.dryRun,
          platform: deps.platform,
          env: deps.env,
          execFileImpl: deps.execFileImpl,
        });
        stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatSetupResult(result));
        return 0;
      }

      case "uxp-bridge": {
        const controller = deps.uxpBridgeSignal ? null : new AbortController();
        const signal = deps.uxpBridgeSignal ?? controller!.signal;
        const onStopSignal = () => {
          controller?.abort();
        };
        if (controller !== null) {
          process.once("SIGINT", onStopSignal);
          process.once("SIGTERM", onStopSignal);
        }
        try {
          await runUxpBridge({
            port: command.port,
            bridgePort: command.bridgePort,
            discoveryFilePath: command.discoveryFilePath ?? deps.endpointsFile,
            sessionFilePath: command.sessionFilePath ?? deps.uxpSessionFile,
            secretStore: deps.secretStore,
            secretsDir: deps.secretsDir,
            homeDir: deps.homeDir,
            platform: deps.platform,
            env: deps.env,
            confirmMutations: command.confirmMutations,
            allowDestructive: command.allowDestructive,
            signal,
            bridgeFactory: deps.uxpBridgeFactory,
            onReady: (status) => {
              stdout(
                command.json
                  ? `${JSON.stringify(status, null, 2)}\n`
                  : formatUxpBridgeStatus(status),
              );
            },
          });
        } finally {
          if (controller !== null) {
            process.off("SIGINT", onStopSignal);
            process.off("SIGTERM", onStopSignal);
          }
        }
        return 0;
      }

      case "pair": {
        const autoEndpointsFile =
          command.verify && command.port === undefined && command.discoveryFilePath === undefined
            ? (deps.endpointsFile ??
              resolvePulsePaths({
                projectDir: deps.cwd,
                homeDir: deps.homeDir,
                platform: deps.platform,
                env: deps.env,
              }).endpointsFile)
            : undefined;
        const result = await runPair({
          pairingKey: command.pairingKey,
          pin: command.pin,
          verify: command.verify,
          discoveryFilePath: command.discoveryFilePath,
          endpointsFile: autoEndpointsFile,
          port: command.port,
          secretStore: deps.secretStore,
          secretsDir: deps.secretsDir,
          platform: deps.platform,
          verifyClientFactory: deps.verifyClientFactory,
        });
        stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatPairResult(result));
        return 0;
      }

      case "doctor": {
        const report = await runDoctor({
          scope: command.scope,
          clients: command.clients,
          projectDir: command.projectDir ?? deps.cwd,
          repoRoot: command.repoRoot,
          homeDir: deps.homeDir,
          extensionsDir: deps.extensionsDir,
          endpointsFile: deps.endpointsFile,
          uxpStagingDir: deps.uxpStagingDir,
          uxpSessionFile: deps.uxpSessionFile,
          udtSearchPaths: deps.udtSearchPaths,
          premiereVersionOverride: deps.premiereVersionOverride,
          secretStore: deps.secretStore,
          platform: deps.platform,
          env: deps.env,
          nodeVersion: deps.nodeVersion,
          adobeSearchDirs: deps.adobeSearchDirs,
          cepLogDirs: deps.cepLogDirs,
          execFileImpl: deps.execFileImpl,
        });
        stdout(command.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
        return report.ok ? 0 : 1;
      }

      case "diagnostics": {
        const report = await runDiagnostics({
          cliVersion: PULSE_CLI_VERSION,
          scope: command.scope,
          clients: command.clients,
          projectDir: command.projectDir ?? deps.cwd,
          repoRoot: command.repoRoot,
          homeDir: deps.homeDir,
          extensionsDir: deps.extensionsDir,
          endpointsFile: deps.endpointsFile,
          uxpStagingDir: deps.uxpStagingDir,
          uxpSessionFile: deps.uxpSessionFile,
          udtSearchPaths: deps.udtSearchPaths,
          premiereVersionOverride: deps.premiereVersionOverride,
          secretStore: deps.secretStore,
          platform: deps.platform,
          env: deps.env,
          nodeVersion: deps.nodeVersion,
          adobeSearchDirs: deps.adobeSearchDirs,
          cepLogDirs: deps.cepLogDirs,
          execFileImpl: deps.execFileImpl,
        });
        stdout(
          command.json ? `${JSON.stringify(report, null, 2)}\n` : formatDiagnosticsReport(report),
        );
        return report.ok ? 0 : 1;
      }

      case "skills-list": {
        const result = await runSkillsList({
          skillsRoot: command.skillsRoot,
          repoRoot: command.repoRoot,
        });
        stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatSkillsList(result));
        return 0;
      }

      case "skills-install": {
        const result = await runSkillsInstall({
          targets: command.targets,
          scope: command.scope,
          projectDir: command.projectDir ?? deps.cwd,
          homeDir: deps.homeDir,
          repoRoot: command.repoRoot,
          skillsRoot: command.skillsRoot,
          skillNames: command.skillNames,
          overwrite: command.overwrite,
          dryRun: command.dryRun,
        });
        stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatSkillsInstall(result));
        return 0;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`[pulse] ${message}\n`);
    return 1;
  }
}

function resolveRealPathSafe(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isEntryModule(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  const resolvedEntry = resolveRealPathSafe(entryPath);
  const resolvedSelf = resolveRealPathSafe(fileURLToPath(import.meta.url));
  if (process.platform === "win32") {
    return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
  }
  return resolvedEntry === resolvedSelf;
}

if (isEntryModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[pulse] ${message}\n`);
      process.exitCode = 1;
    },
  );
}
