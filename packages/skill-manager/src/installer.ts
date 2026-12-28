import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  PulseError,
  SkillInstallResultSchema,
  SkillInstallScopeSchema,
  SkillTargetAgentSchema,
  type SkillCatalogEntry,
  type SkillInstallResult,
  type SkillInstallScope,
  type SkillInstallTargetReceipt,
  type SkillTargetAgent,
} from "@pulse/protocol";
import { isInsideDirectory, listAvailableSkills, normalizeForComparison } from "./catalog.js";

const SAFE_SKILL_NAME_RE = /^[a-zA-Z0-9._-]+$/;

export interface InstallSkillsOptions {
  skillsRoot: string;
  targets: SkillTargetAgent[];
  scope?: SkillInstallScope;
  allowUserScope?: boolean;
  projectRoot: string;
  userHomeDir?: string;
  skillNames?: string[];
  overwrite?: boolean;
  dryRun?: boolean;
}

function assertSafeSkillName(skillName: string): void {
  if (
    typeof skillName !== "string" ||
    skillName.length === 0 ||
    skillName === "." ||
    skillName === ".." ||
    skillName.includes("..") ||
    skillName.includes("/") ||
    skillName.includes("\\") ||
    skillName.includes("\0") ||
    !SAFE_SKILL_NAME_RE.test(skillName)
  ) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid skill name '${skillName}': must match ${SAFE_SKILL_NAME_RE.source} and contain no path separators or traversal segments`,
    );
  }
}

function resolveTargetDestinationDir(
  target: SkillTargetAgent,
  scope: SkillInstallScope,
  boundaryRoot: string,
): string {
  if (scope === "project") {
    switch (target) {
      case "claude":
        return path.resolve(boundaryRoot, ".claude", "skills");
      case "antigravity":
      case "codex":
        return path.resolve(boundaryRoot, ".agents", "skills");
    }
  }

  switch (target) {
    case "claude":
      return path.resolve(boundaryRoot, ".claude", "skills");
    case "antigravity":
      return path.resolve(boundaryRoot, ".gemini", "config", "skills");
    case "codex":
      return path.resolve(boundaryRoot, ".codex", "skills");
  }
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
 * Verifies that `candidatePath` stays strictly inside `boundaryRoot` both lexically
 * and after resolving every existing intermediate path component (defeating symlink escapes).
 */
async function assertSafeDestinationPath(
  candidatePath: string,
  boundaryRoot: string,
  realBoundaryRoot: string,
  rejectLeafSymlink: boolean,
): Promise<void> {
  const resolvedBoundary = path.resolve(boundaryRoot);
  const resolvedCandidate = path.resolve(candidatePath);

  if (!isInsideDirectory(resolvedCandidate, resolvedBoundary)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Destination path '${resolvedCandidate}' escapes allowed root '${resolvedBoundary}'`,
    );
  }

  const rel = path.relative(resolvedBoundary, resolvedCandidate);
  if (rel.length === 0) {
    return;
  }

  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let current = resolvedBoundary;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    current = path.join(current, seg);

    let lstat;
    try {
      lstat = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Remaining segments do not exist yet and have no traversal segments.
        break;
      }
      throw err;
    }

    const isLeaf = i === segments.length - 1;
    if (isLeaf && rejectLeafSymlink && lstat.isSymbolicLink()) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Destination skill path '${current}' cannot be a symlink`,
      );
    }

    let realCurrent: string;
    try {
      realCurrent = await fs.realpath(current);
    } catch {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Broken or escaping symlink detected at destination path '${current}'`,
      );
    }

    if (!isInsideDirectory(realCurrent, realBoundaryRoot)) {
      throw new PulseError(
        "ERR_PERMISSION_DENIED",
        `Destination path '${current}' resolves outside allowed root '${realBoundaryRoot}' via symlink`,
      );
    }
  }
}

async function validateSourceTreeSafe(
  srcDir: string,
  realSkillDir: string,
  ancestors: Set<string>,
): Promise<void> {
  const realSrc = await fs.realpath(srcDir);
  if (!isInsideDirectory(realSrc, realSkillDir)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Source path '${srcDir}' escapes skill directory '${realSkillDir}'`,
    );
  }

  const srcKey = normalizeForComparison(realSrc);
  if (ancestors.has(srcKey)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Cyclic symlink detected in source skill at '${srcDir}'`,
    );
  }

  ancestors.add(srcKey);
  try {
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcEntry = path.join(srcDir, entry.name);
      if (entry.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = await fs.realpath(srcEntry);
        } catch {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Source skill contains broken symlink '${srcEntry}'`,
          );
        }
        if (!isInsideDirectory(realTarget, realSkillDir)) {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Source skill contains escaping symlink '${srcEntry}'`,
          );
        }
        const targetStat = await fs.stat(realTarget);
        if (targetStat.isDirectory()) {
          if (ancestors.has(normalizeForComparison(realTarget))) {
            throw new PulseError(
              "ERR_PERMISSION_DENIED",
              `Source skill contains cyclic symlink '${srcEntry}'`,
            );
          }
          await validateSourceTreeSafe(realTarget, realSkillDir, ancestors);
        }
      } else if (entry.isDirectory()) {
        await validateSourceTreeSafe(srcEntry, realSkillDir, ancestors);
      }
    }
  } finally {
    ancestors.delete(srcKey);
  }
}

async function copyDirectorySafe(
  srcDir: string,
  destDir: string,
  realSkillDir: string,
  ancestors: Set<string>,
): Promise<void> {
  const realSrc = await fs.realpath(srcDir);
  if (!isInsideDirectory(realSrc, realSkillDir)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Source path '${srcDir}' escapes skill directory '${realSkillDir}'`,
    );
  }

  const srcKey = normalizeForComparison(realSrc);
  if (ancestors.has(srcKey)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      `Cyclic symlink detected in source skill at '${srcDir}'`,
    );
  }

  ancestors.add(srcKey);
  try {
    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir, { withFileTypes: true });

    for (const entry of entries) {
      const srcEntry = path.join(srcDir, entry.name);
      const destEntry = path.join(destDir, entry.name);

      if (entry.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = await fs.realpath(srcEntry);
        } catch {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Source skill contains broken symlink '${srcEntry}'`,
          );
        }
        if (!isInsideDirectory(realTarget, realSkillDir)) {
          throw new PulseError(
            "ERR_PERMISSION_DENIED",
            `Source skill contains escaping symlink '${srcEntry}'`,
          );
        }
        const targetStat = await fs.stat(realTarget);
        if (targetStat.isDirectory()) {
          if (ancestors.has(normalizeForComparison(realTarget))) {
            throw new PulseError(
              "ERR_PERMISSION_DENIED",
              `Source skill contains cyclic symlink '${srcEntry}'`,
            );
          }
          await copyDirectorySafe(realTarget, destEntry, realSkillDir, ancestors);
        } else if (targetStat.isFile()) {
          await fs.copyFile(realTarget, destEntry);
        }
        continue;
      }

      if (entry.isDirectory()) {
        await copyDirectorySafe(srcEntry, destEntry, realSkillDir, ancestors);
      } else if (entry.isFile()) {
        await fs.copyFile(srcEntry, destEntry);
      }
    }
  } finally {
    ancestors.delete(srcKey);
  }
}

async function isSameExistingOrLexicalPath(sourceDir: string, destDir: string): Promise<boolean> {
  const realSrc = await fs.realpath(sourceDir);
  if (normalizeForComparison(realSrc) === normalizeForComparison(destDir)) {
    return true;
  }
  try {
    const realDest = await fs.realpath(destDir);
    return normalizeForComparison(realSrc) === normalizeForComparison(realDest);
  } catch {
    return false;
  }
}

/**
 * Installs Pulse skills into agent skill directories.
 *
 * Security invariants (Review Focus #2):
 * - Defaults strictly to `scope: "project"`.
 * - Throws `PulseError("ERR_PERMISSION_DENIED")` if `scope === "user"` without `allowUserScope: true`.
 * - Verifies every destination path resolves strictly inside `projectRoot` (or `userHomeDir` when user scope is explicitly permitted), blocking `..`, path separators, and symlink escapes.
 * - Deduplicates identical destination directories across targets (e.g. `antigravity` + `codex` in project scope).
 * - Prevents self-copy/self-deletion when `sourceDir === destDir`.
 */
export async function installSkills(options: InstallSkillsOptions): Promise<SkillInstallResult> {
  const parsedScope = SkillInstallScopeSchema.safeParse(options.scope ?? "project");
  if (!parsedScope.success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid skill install scope");
  }
  const scope = parsedScope.data;

  // Fail closed before any filesystem work when user scope is not explicitly allowed
  if (scope === "user" && options.allowUserScope !== true) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "Installing skills into user-global directories requires explicit allowUserScope: true",
    );
  }

  if (!Array.isArray(options.targets) || options.targets.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "targets must contain at least one target agent");
  }

  const uniqueTargets: SkillTargetAgent[] = [];
  for (const rawTarget of options.targets) {
    const parsedTarget = SkillTargetAgentSchema.safeParse(rawTarget);
    if (!parsedTarget.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Unsupported skill target agent '${String(rawTarget)}'`,
      );
    }
    if (!uniqueTargets.includes(parsedTarget.data)) {
      uniqueTargets.push(parsedTarget.data);
    }
  }

  if (typeof options.projectRoot !== "string" || options.projectRoot.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "projectRoot must be a non-empty path");
  }

  if (
    options.userHomeDir !== undefined &&
    (typeof options.userHomeDir !== "string" || options.userHomeDir.trim().length === 0)
  ) {
    throw new PulseError("ERR_INVALID_PARAMS", "userHomeDir must be a non-empty path");
  }

  if (options.skillNames !== undefined) {
    for (const skillName of options.skillNames) {
      assertSafeSkillName(skillName);
    }
  }

  const dryRun = options.dryRun === true;
  const overwrite = options.overwrite === true;

  const catalog = await listAvailableSkills(options.skillsRoot);
  const realSkillsRoot = await fs.realpath(path.resolve(options.skillsRoot));

  let selectedSkills: SkillCatalogEntry[];
  if (options.skillNames !== undefined) {
    const selectedBySource = new Map<string, SkillCatalogEntry>();
    for (const reqName of options.skillNames) {
      const matches = catalog.filter(
        (entry) => path.basename(entry.sourceDir) === reqName || entry.name === reqName,
      );
      if (matches.length === 0) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Requested skill '${reqName}' was not found in '${options.skillsRoot}'`,
        );
      }
      for (const m of matches) {
        selectedBySource.set(normalizeForComparison(m.sourceDir), m);
      }
    }
    selectedSkills = [...selectedBySource.values()];
  } else {
    selectedSkills = catalog;
  }

  // Validate every selected skill folder name before touching any target directory
  const preparedSkills = selectedSkills.map((entry) => {
    const folderName = path.basename(entry.sourceDir);
    assertSafeSkillName(folderName);
    return { entry, folderName };
  });

  const boundaryRoot =
    scope === "project"
      ? path.resolve(options.projectRoot)
      : path.resolve(options.userHomeDir ?? os.homedir());

  const realBoundaryRoot = await resolveRealpathOrNearestAncestor(boundaryRoot);

  const receipts: SkillInstallTargetReceipt[] = [];
  const warnings: string[] = [];
  const processedDestKeys = new Set<string>();

  for (const target of uniqueTargets) {
    const destRoot = resolveTargetDestinationDir(target, scope, boundaryRoot);
    await assertSafeDestinationPath(destRoot, boundaryRoot, realBoundaryRoot, false);

    const destKey = normalizeForComparison(destRoot);
    if (processedDestKeys.has(destKey)) {
      receipts.push({
        target,
        scope,
        destinationDir: destRoot,
        installedSkills: [],
        skippedSkills: preparedSkills.map((s) => s.folderName),
      });
      continue;
    }

    const installedSkills: string[] = [];
    const skippedSkills: string[] = [];

    // Pre-validate every skill destination path before writing anything to this target
    for (const { folderName } of preparedSkills) {
      const destSkillDir = path.join(destRoot, folderName);
      await assertSafeDestinationPath(destSkillDir, boundaryRoot, realBoundaryRoot, true);
    }

    for (const { entry, folderName } of preparedSkills) {
      const destSkillDir = path.join(destRoot, folderName);

      if (await isSameExistingOrLexicalPath(entry.sourceDir, destSkillDir)) {
        skippedSkills.push(folderName);
        warnings.push(
          `Skipped self-copy for skill '${folderName}' (source and destination paths are identical).`,
        );
        continue;
      }

      let exists = false;
      try {
        await fs.lstat(destSkillDir);
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      if (exists && !overwrite) {
        skippedSkills.push(folderName);
        continue;
      }

      const realSkillDir = await fs.realpath(entry.sourceDir);
      if (!isInsideDirectory(realSkillDir, realSkillsRoot)) {
        throw new PulseError(
          "ERR_PERMISSION_DENIED",
          `Source skill '${entry.sourceDir}' escapes skillsRoot '${realSkillsRoot}'`,
        );
      }
      await validateSourceTreeSafe(entry.sourceDir, realSkillDir, new Set());

      if (!dryRun) {
        await fs.mkdir(destRoot, { recursive: true });
        if (exists && overwrite) {
          await fs.rm(destSkillDir, { recursive: true, force: true });
        }
        await copyDirectorySafe(entry.sourceDir, destSkillDir, realSkillDir, new Set());
      }

      installedSkills.push(folderName);
    }

    processedDestKeys.add(destKey);
    receipts.push({
      target,
      scope,
      destinationDir: destRoot,
      installedSkills,
      skippedSkills,
    });
  }

  return SkillInstallResultSchema.parse({
    scope,
    dryRun,
    results: receipts,
    warnings,
  });
}
