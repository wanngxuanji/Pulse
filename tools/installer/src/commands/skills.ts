import path from "node:path";
import {
  PulseError,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type SkillCatalogEntry,
  type SkillInstallResult,
  type SkillInstallScope,
  type SkillTargetAgent,
} from "@pulse/protocol";
import { installSkills, listAvailableSkills } from "@pulse/skill-manager";
import { resolvePulsePaths } from "../paths.js";

const DEFAULT_TARGETS: SkillTargetAgent[] = ["claude", "antigravity", "codex"];

export interface SkillsListOptions {
  skillsRoot?: string;
  repoRoot?: string;
}

export interface SkillsListResult {
  skillsRoot: string;
  skills: SkillCatalogEntry[];
}

export interface SkillsInstallCommandOptions {
  targets?: SkillTargetAgent[];
  scope?: SkillInstallScope;
  projectDir?: string;
  homeDir?: string;
  repoRoot?: string;
  skillsRoot?: string;
  skillNames?: string[];
  overwrite?: boolean;
  dryRun?: boolean;
}

/** Lists available Pulse skills from the local skills catalog. */
export async function runSkillsList(options: SkillsListOptions = {}): Promise<SkillsListResult> {
  const paths = resolvePulsePaths({ repoRoot: options.repoRoot });
  const skillsRoot = options.skillsRoot ? path.resolve(options.skillsRoot) : paths.skillsRoot;
  const skills = await listAvailableSkills(skillsRoot);
  return { skillsRoot, skills };
}

/**
 * Installs Pulse skills into target agent directories via `@pulse/skill-manager`.
 * Defaults strictly to `scope: "project"` so user-global directories are untouched
 * unless `scope: "user"` is explicitly specified.
 */
export async function runSkillsInstall(
  options: SkillsInstallCommandOptions = {},
): Promise<SkillInstallResult> {
  const parsedScope = SkillInstallScopeSchema.safeParse(options.scope ?? "project");
  if (!parsedScope.success) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid skill scope '${String(options.scope)}'`);
  }
  const scope = parsedScope.data;

  const targets: SkillTargetAgent[] = [];
  for (const rawTarget of options.targets ?? DEFAULT_TARGETS) {
    const parsedTarget = SkillTargetAgentSchema.safeParse(rawTarget);
    if (!parsedTarget.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Unsupported skill target agent '${String(rawTarget)}'`,
      );
    }
    if (!targets.includes(parsedTarget.data)) {
      targets.push(parsedTarget.data);
    }
  }

  const paths = resolvePulsePaths({
    repoRoot: options.repoRoot,
    projectDir: options.projectDir,
    homeDir: options.homeDir,
  });
  const skillsRoot = options.skillsRoot ? path.resolve(options.skillsRoot) : paths.skillsRoot;

  return installSkills({
    skillsRoot,
    targets,
    scope,
    allowUserScope: scope === "user",
    projectRoot: paths.projectDir,
    ...(scope === "user" ? { userHomeDir: paths.homeDir } : {}),
    ...(options.skillNames !== undefined ? { skillNames: options.skillNames } : {}),
    overwrite: options.overwrite === true,
    dryRun: options.dryRun === true,
  });
}

/** Formats a human-readable skill catalog list. */
export function formatSkillsList(result: SkillsListResult): string {
  if (result.skills.length === 0) {
    return `No skills found in ${result.skillsRoot}\n`;
  }
  const lines: string[] = [`Available skills (${result.skills.length}) in ${result.skillsRoot}:`];
  for (const skill of result.skills) {
    const nativeTag = skill.isPulseNative ? " [pulse-native]" : "";
    lines.push(`  - ${skill.name}${nativeTag}: ${skill.description}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Formats a human-readable summary of `runSkillsInstall`. */
export function formatSkillsInstall(result: SkillInstallResult): string {
  const lines: string[] = [
    `Pulse skills install ${result.dryRun ? "(dry-run) " : ""}complete [scope=${result.scope}]:`,
  ];
  for (const rec of result.results) {
    lines.push(
      `  - ${rec.target}: installed=${rec.installedSkills.length}, skipped=${rec.skippedSkills.length} -> ${rec.destinationDir}`,
    );
  }
  if (result.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of result.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
