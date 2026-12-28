import fs from "node:fs/promises";
import path from "node:path";
import { PulseError, SkillCatalogEntrySchema, type SkillCatalogEntry } from "@pulse/protocol";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const TOP_LEVEL_KEY_RE = /^([A-Za-z0-9_-]+):(.*)$/;
const REFERENCE_SKILLS_SEGMENT_RE = /(^|\/)docs\/reference-skills(\/|$)/i;

export interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  license?: string;
  tags: string[];
}

export function normalizeForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isInsideDirectory(candidatePath: string, rootPath: string): boolean {
  const normRoot = normalizeForComparison(rootPath);
  const normCandidate = normalizeForComparison(candidatePath);
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isReferenceSkillsPath(targetPath: string): boolean {
  const normalized = path.resolve(targetPath).replace(/\\/g, "/");
  return REFERENCE_SKILLS_SEGMENT_RE.test(normalized);
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseInlineStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return [];
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return [];
  }
  return inner
    .split(",")
    .map((item) => unquoteScalar(item))
    .filter((item) => item.length > 0);
}

/**
 * Parses top-level YAML frontmatter keys (`name`, `description`, `license`, `tags`)
 * from a `SKILL.md` document, supporting quoted scalars, folded/literal multiline
 * blocks (`>`, `|`), inline arrays, and block lists.
 */
export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const cleaned = markdown.replace(/^\uFEFF/, "");
  const match = FRONTMATTER_RE.exec(cleaned);
  if (!match || match[1] === undefined) {
    return { tags: [] };
  }

  const lines = match[1].split(/\r?\n/);
  const result: ParsedSkillFrontmatter = { tags: [] };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    // Only inspect top-level keys (column 0, not indented, not comment)
    if (
      line.length === 0 ||
      line.startsWith(" ") ||
      line.startsWith("\t") ||
      line.startsWith("#")
    ) {
      i += 1;
      continue;
    }

    const keyMatch = TOP_LEVEL_KEY_RE.exec(line);
    if (!keyMatch || keyMatch[1] === undefined || keyMatch[2] === undefined) {
      i += 1;
      continue;
    }

    const key = keyMatch[1];
    const rawValue = keyMatch[2].trim();

    if (
      rawValue === ">" ||
      rawValue === ">-" ||
      rawValue === ">+" ||
      rawValue === "|" ||
      rawValue === "|-" ||
      rawValue === "|+"
    ) {
      const isFolded = rawValue.startsWith(">");
      const blockLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (nextLine.trim().length === 0) {
          blockLines.push("");
          i += 1;
          continue;
        }
        if (!nextLine.startsWith(" ") && !nextLine.startsWith("\t")) {
          break;
        }
        blockLines.push(nextLine.trim());
        i += 1;
      }
      const joined = isFolded
        ? blockLines
            .filter((l) => l.length > 0)
            .join(" ")
            .trim()
        : blockLines.join("\n").trim();

      if (key === "name" && joined.length > 0) {
        result.name = joined;
      } else if (key === "description") {
        result.description = joined;
      } else if (key === "license" && joined.length > 0) {
        result.license = joined;
      }
      continue;
    }

    if (key === "tags") {
      if (rawValue.startsWith("[")) {
        result.tags = parseInlineStringArray(rawValue);
        i += 1;
      } else if (rawValue.length === 0) {
        const items: string[] = [];
        i += 1;
        while (i < lines.length) {
          const nextLine = lines[i] ?? "";
          if (nextLine.trim().length === 0) {
            i += 1;
            continue;
          }
          if (!nextLine.startsWith(" ") && !nextLine.startsWith("\t")) {
            break;
          }
          const itemMatch = /^\s*-\s+(.+?)\s*$/.exec(nextLine);
          if (itemMatch && itemMatch[1] !== undefined) {
            const val = unquoteScalar(itemMatch[1]);
            if (val.length > 0) {
              items.push(val);
            }
          }
          i += 1;
        }
        result.tags = items;
      } else {
        const single = unquoteScalar(rawValue);
        if (single.length > 0) {
          result.tags = [single];
        }
        i += 1;
      }
      continue;
    }

    const scalar = unquoteScalar(rawValue);
    if (key === "name" && scalar.length > 0) {
      result.name = scalar;
    } else if (key === "description") {
      result.description = scalar;
    } else if (key === "license" && scalar.length > 0) {
      result.license = scalar;
    }
    i += 1;
  }

  return result;
}

/**
 * Lists all valid skill directories under `skillsRoot` (one level deep: `<skillsRoot>/<dir>/SKILL.md`),
 * sorted deterministically by `name` (tie-broken by `sourceDir`).
 *
 * Refuses to read `docs/reference-skills/` and never walks outside `skillsRoot` via symlinks.
 */
export async function listAvailableSkills(skillsRoot: string): Promise<SkillCatalogEntry[]> {
  if (typeof skillsRoot !== "string" || skillsRoot.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "skillsRoot must be a non-empty path");
  }

  const resolvedRoot = path.resolve(skillsRoot);
  if (isReferenceSkillsPath(resolvedRoot)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "Refusing to read reference-only skills from docs/reference-skills/",
    );
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(resolvedRoot);
  } catch (err) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Skills root directory does not exist or cannot be accessed: ${resolvedRoot}`,
      undefined,
      { cause: err },
    );
  }

  if (isReferenceSkillsPath(realRoot)) {
    throw new PulseError(
      "ERR_PERMISSION_DENIED",
      "Refusing to read reference-only skills from docs/reference-skills/",
    );
  }

  const rootStat = await fs.stat(realRoot);
  if (!rootStat.isDirectory()) {
    throw new PulseError("ERR_INVALID_PARAMS", `Skills root is not a directory: ${resolvedRoot}`);
  }

  const dirents = await fs.readdir(resolvedRoot, { withFileTypes: true });
  const entries: SkillCatalogEntry[] = [];

  for (const dirent of dirents) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) {
      continue;
    }

    const candidateDir = path.join(resolvedRoot, dirent.name);
    let realCandidateDir: string;
    try {
      realCandidateDir = await fs.realpath(candidateDir);
    } catch {
      continue;
    }

    // Never follow symlinks escaping skillsRoot or pointing into docs/reference-skills
    if (!isInsideDirectory(realCandidateDir, realRoot) || isReferenceSkillsPath(realCandidateDir)) {
      continue;
    }

    let dirStat;
    try {
      dirStat = await fs.stat(realCandidateDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) {
      continue;
    }

    const skillFilePath = path.join(candidateDir, "SKILL.md");
    let realSkillFile: string;
    try {
      realSkillFile = await fs.realpath(skillFilePath);
    } catch {
      continue;
    }

    if (!isInsideDirectory(realSkillFile, realCandidateDir)) {
      continue;
    }

    let fileStat;
    try {
      fileStat = await fs.stat(realSkillFile);
    } catch {
      continue;
    }
    if (!fileStat.isFile()) {
      continue;
    }

    const content = await fs.readFile(realSkillFile, "utf8");
    const parsed = parseSkillFrontmatter(content);
    const name = parsed.name && parsed.name.trim().length > 0 ? parsed.name.trim() : dirent.name;
    const isPulseNative = name.startsWith("pulse-") || dirent.name.startsWith("pulse-");

    const entry = SkillCatalogEntrySchema.parse({
      name,
      description: parsed.description ?? "",
      ...(parsed.license !== undefined ? { license: parsed.license } : {}),
      sourceDir: candidateDir,
      skillFilePath,
      isPulseNative,
      tags: parsed.tags,
    });
    entries.push(entry);
  }

  entries.sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    if (a.sourceDir < b.sourceDir) return -1;
    if (a.sourceDir > b.sourceDir) return 1;
    return 0;
  });

  return entries;
}
