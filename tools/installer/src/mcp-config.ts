import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ClientIdSchema, PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";

const IO_RETRY_LIMIT = 5;
const BARE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/;

export interface McpServerDefinition {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpMergeOptions {
  dryRun?: boolean;
}

export interface McpMergeResult {
  configPath: string;
  backupPath: string | null;
  updatedServers: string[];
  created: boolean;
  changed: boolean;
  dryRun: boolean;
  content: string;
}

export interface BuildPulseMcpServersOptions {
  repoRoot: string;
  apps: PulseAppId[];
  clientId: string;
  nodeExecPath?: string;
  discoveryFilePath?: string;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt < IO_RETRY_LIMIT; attempt += 1) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = getErrorCode(err);
      if ((code === "EPERM" || code === "EBUSY") && attempt < IO_RETRY_LIMIT - 1) {
        await sleep(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomUUID()}.tmp`);

  try {
    const handle = await fs.open(tmpPath, "wx");
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readExistingText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/** Builds MCP stdio server definitions for `pulse-premiere` and/or `pulse-ae`. */
export function buildPulseMcpServers(
  options: BuildPulseMcpServersOptions,
): Record<string, McpServerDefinition> {
  if (typeof options.repoRoot !== "string" || options.repoRoot.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "repoRoot must be a non-empty path");
  }
  const parsedClientId = ClientIdSchema.safeParse(options.clientId);
  if (!parsedClientId.success) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Invalid clientId '${String(options.clientId)}': must match /^[a-zA-Z0-9._-]+$/`,
    );
  }
  if (!Array.isArray(options.apps) || options.apps.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "apps must contain at least one Pulse app");
  }

  const command = options.nodeExecPath?.trim() || process.execPath;
  const resolvedRoot = path.resolve(options.repoRoot);
  const servers: Record<string, McpServerDefinition> = {};

  for (const rawApp of options.apps) {
    const parsedApp = PulseAppIdSchema.safeParse(rawApp);
    if (!parsedApp.success) {
      throw new PulseError("ERR_INVALID_PARAMS", `Unsupported Pulse app '${String(rawApp)}'`);
    }

    const app = parsedApp.data;
    const serverName = app === "premiere" ? "pulse-premiere" : "pulse-ae";
    const entryPath =
      app === "premiere"
        ? path.resolve(resolvedRoot, "apps", "pulse-premiere", "mcp-server", "dist", "cli.js")
        : path.resolve(resolvedRoot, "apps", "pulse-ae", "mcp-server", "dist", "cli.js");

    const args = [entryPath, "--client-id", parsedClientId.data];
    if (options.discoveryFilePath && options.discoveryFilePath.trim().length > 0) {
      args.push("--discovery-file", path.resolve(options.discoveryFilePath));
    }

    servers[serverName] = { command, args };
  }

  return servers;
}

/**
 * Safely merges Pulse MCP server definitions into a JSON MCP config (`.mcp.json`,
 * `.antigravity/mcp.json`, `~/.claude.json`, `~/.gemini/config/mcp_config.json`).
 *
 * Preserves all unrelated top-level keys and MCP servers verbatim, writes a `.bak`
 * backup before modifying an existing file, writes atomically via same-directory
 * temp file + rename, is idempotent on repeat runs, and fails loudly without modifying
 * the file if existing JSON is invalid.
 */
export async function mergeJsonMcpConfig(
  configPath: string,
  servers: Record<string, McpServerDefinition>,
  options: McpMergeOptions = {},
): Promise<McpMergeResult> {
  const resolvedPath = path.resolve(configPath);
  const dryRun = options.dryRun === true;
  const serverEntries = Object.entries(servers);
  const updatedServers = serverEntries.map(([name]) => name);

  const existingRaw = await readExistingText(resolvedPath);
  let rootObj: Record<string, unknown> = {};

  if (existingRaw !== null && existingRaw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Existing MCP config at '${resolvedPath}' contains invalid JSON and was not modified: ${detail}`,
      );
    }

    if (!isPlainObject(parsed)) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Existing MCP config at '${resolvedPath}' contains invalid JSON root (expected object) and was not modified`,
      );
    }

    if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Existing MCP config at '${resolvedPath}' has non-object 'mcpServers' and was not modified`,
      );
    }

    rootObj = parsed;
  }

  const existingServers = isPlainObject(rootObj.mcpServers) ? rootObj.mcpServers : {};
  const mergedServers: Record<string, unknown> = { ...existingServers };

  for (const [name, def] of serverEntries) {
    mergedServers[name] = {
      command: def.command,
      args: [...def.args],
      ...(def.env && Object.keys(def.env).length > 0 ? { env: { ...def.env } } : {}),
    };
  }

  const mergedRoot: Record<string, unknown> = {
    ...rootObj,
    mcpServers: mergedServers,
  };
  const nextContent = `${JSON.stringify(mergedRoot, null, 2)}\n`;
  const created = existingRaw === null;
  const changed = existingRaw === null || existingRaw !== nextContent;
  const backupPath = existingRaw !== null ? `${resolvedPath}.bak` : null;

  if (!dryRun && changed) {
    if (existingRaw !== null && backupPath !== null) {
      await atomicWriteFile(backupPath, existingRaw);
    }
    await atomicWriteFile(resolvedPath, nextContent);
  }

  return {
    configPath: resolvedPath,
    backupPath,
    updatedServers,
    created,
    changed,
    dryRun,
    content: nextContent,
  };
}

/** Escapes a string as a TOML basic string (preserving Windows backslashes safely). */
export function formatTomlBasicString(value: string): string {
  let escaped = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === "\\") {
      escaped += "\\\\";
    } else if (ch === '"') {
      escaped += '\\"';
    } else if (ch === "\b") {
      escaped += "\\b";
    } else if (ch === "\t") {
      escaped += "\\t";
    } else if (ch === "\n") {
      escaped += "\\n";
    } else if (ch === "\f") {
      escaped += "\\f";
    } else if (ch === "\r") {
      escaped += "\\r";
    } else if (code < 0x20 || code === 0x7f) {
      escaped += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      escaped += ch;
    }
  }
  return `"${escaped}"`;
}

function formatTomlKeySegment(key: string): string {
  return BARE_TOML_KEY_RE.test(key) ? key : formatTomlBasicString(key);
}

function serializeCodexServerBlock(name: string, def: McpServerDefinition): string[] {
  const keySegment = formatTomlKeySegment(name);
  const argsFormatted = def.args.map((arg) => formatTomlBasicString(arg)).join(", ");
  const lines = [
    `[mcp_servers.${keySegment}]`,
    `command = ${formatTomlBasicString(def.command)}`,
    `args = [${argsFormatted}]`,
  ];

  if (def.env && Object.keys(def.env).length > 0) {
    lines.push("");
    lines.push(`[mcp_servers.${keySegment}.env]`);
    for (const [envKey, envVal] of Object.entries(def.env)) {
      lines.push(`${formatTomlKeySegment(envKey)} = ${formatTomlBasicString(envVal)}`);
    }
  }

  return lines;
}

interface ParsedTableHeader {
  keys: string[];
  isArrayTable: boolean;
}

function parseTomlHeaderKeyPath(rawInner: string, configPath: string): string[] {
  const keys: string[] = [];
  let i = 0;
  const len = rawInner.length;

  const skipWs = () => {
    while (i < len && (rawInner[i] === " " || rawInner[i] === "\t")) {
      i += 1;
    }
  };

  while (i < len) {
    skipWs();
    if (i >= len) {
      break;
    }
    const ch = rawInner[i]!;
    if (ch === '"') {
      i += 1;
      let segment = "";
      let closed = false;
      while (i < len) {
        const c = rawInner[i]!;
        if (c === "\\") {
          i += 1;
          if (i >= len) {
            throw new PulseError(
              "ERR_INVALID_PARAMS",
              `Existing Codex config at '${configPath}' contains invalid TOML table header escape and was not modified`,
            );
          }
          const esc = rawInner[i]!;
          segment += esc === '"' ? '"' : esc === "\\" ? "\\" : esc;
          i += 1;
          continue;
        }
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        segment += c;
        i += 1;
      }
      if (!closed) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Existing Codex config at '${configPath}' contains invalid TOML table header (unterminated quoted key) and was not modified`,
        );
      }
      keys.push(segment);
    } else if (ch === "'") {
      i += 1;
      const start = i;
      while (i < len && rawInner[i] !== "'") {
        i += 1;
      }
      if (i >= len) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Existing Codex config at '${configPath}' contains invalid TOML table header (unterminated literal key) and was not modified`,
        );
      }
      keys.push(rawInner.slice(start, i));
      i += 1;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(rawInner[i]!)) {
        i += 1;
      }
      if (i === start) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Existing Codex config at '${configPath}' contains invalid TOML table header character and was not modified`,
        );
      }
      keys.push(rawInner.slice(start, i));
    }

    skipWs();
    if (i < len) {
      if (rawInner[i] !== ".") {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Existing Codex config at '${configPath}' contains invalid TOML table header separator and was not modified`,
        );
      }
      i += 1;
      skipWs();
      if (i >= len) {
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Existing Codex config at '${configPath}' contains invalid TOML trailing dot in table header and was not modified`,
        );
      }
    }
  }

  if (keys.length === 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Existing Codex config at '${configPath}' contains invalid TOML empty table header and was not modified`,
    );
  }
  return keys;
}

function tryParseTableHeaderLine(line: string, configPath: string): ParsedTableHeader | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) {
    return null;
  }

  const isArrayTable = trimmed.startsWith("[[");
  const openLen = isArrayTable ? 2 : 1;
  let inBasic = false;
  let inLiteral = false;
  let escaped = false;
  let closeIndex = -1;

  for (let i = openLen; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inBasic) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      if (ch === "'") {
        inLiteral = false;
      }
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      continue;
    }
    if (ch === "#") {
      break;
    }
    if (ch === "]") {
      if (isArrayTable) {
        if (trimmed[i + 1] === "]") {
          closeIndex = i;
          break;
        }
        throw new PulseError(
          "ERR_INVALID_PARAMS",
          `Existing Codex config at '${configPath}' contains invalid TOML array-of-tables header and was not modified`,
        );
      }
      closeIndex = i;
      break;
    }
  }

  if (closeIndex === -1) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Existing Codex config at '${configPath}' contains invalid TOML unclosed table header and was not modified`,
    );
  }

  const afterClose = trimmed.slice(closeIndex + openLen).trim();
  if (afterClose.length > 0 && !afterClose.startsWith("#")) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Existing Codex config at '${configPath}' contains invalid TOML text after table header and was not modified`,
    );
  }

  const inner = trimmed.slice(openLen, closeIndex);
  const keys = parseTomlHeaderKeyPath(inner, configPath);
  return { keys, isArrayTable };
}

interface TomlScanState {
  multilineQuote: '"""' | "'''" | null;
  bracketDepth: number;
}

function advanceTomlLineState(line: string, state: TomlScanState, configPath: string): void {
  let i = 0;
  let inSingleBasic = false;
  let inSingleLiteral = false;
  let escaped = false;

  while (i < line.length) {
    if (state.multilineQuote === '"""') {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (line[i] === "\\") {
        escaped = true;
        i += 1;
        continue;
      }
      if (line.startsWith('"""', i)) {
        state.multilineQuote = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    if (state.multilineQuote === "'''") {
      if (line.startsWith("'''", i)) {
        state.multilineQuote = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = line[i]!;
    if (inSingleBasic) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inSingleBasic = false;
      }
      i += 1;
      continue;
    }
    if (inSingleLiteral) {
      if (ch === "'") {
        inSingleLiteral = false;
      }
      i += 1;
      continue;
    }
    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      state.multilineQuote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.multilineQuote = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      inSingleBasic = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingleLiteral = true;
      i += 1;
      continue;
    }
    if (ch === "[") {
      state.bracketDepth += 1;
    } else if (ch === "]") {
      state.bracketDepth = Math.max(0, state.bracketDepth - 1);
    }
    i += 1;
  }

  if (inSingleBasic || inSingleLiteral) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Malformed TOML in ${configPath}: unterminated string literal`,
    );
  }
}

interface TomlSection {
  header: ParsedTableHeader | null;
  lines: string[];
}

function splitTomlSections(raw: string, configPath: string): TomlSection[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const sections: TomlSection[] = [];
  let current: TomlSection = { header: null, lines: [] };
  const state: TomlScanState = { multilineQuote: null, bracketDepth: 0 };

  for (const line of lines) {
    if (state.multilineQuote === null && state.bracketDepth === 0) {
      const header = tryParseTableHeaderLine(line, configPath);
      if (header !== null) {
        if (current.header !== null || current.lines.length > 0) {
          sections.push(current);
        }
        current = { header, lines: [line] };
        continue;
      }
    }

    current.lines.push(line);
    advanceTomlLineState(line, state, configPath);
  }

  if (state.multilineQuote !== null) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Existing Codex config at '${configPath}' contains invalid TOML (unterminated multiline string) and was not modified`,
    );
  }
  if (state.bracketDepth > 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Existing Codex config at '${configPath}' contains invalid TOML (unclosed array bracket) and was not modified`,
    );
  }

  if (current.header !== null || current.lines.length > 0) {
    sections.push(current);
  }

  return sections;
}

function trimEdgeBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") {
    start += 1;
  }
  while (end > start && lines[end - 1]!.trim() === "") {
    end -= 1;
  }
  return lines.slice(start, end);
}

/**
 * Safely merges Pulse MCP server tables into a Codex `config.toml` file.
 *
 * Preserves all unrelated top-level keys, comments, and `[table]` / `[mcp_servers.*]`
 * sections verbatim, replaces/inserts only the managed `[mcp_servers.<name>]` tables
 * without duplication, escapes Windows backslashes in TOML strings, creates a `.bak`
 * backup before modifying an existing file, and writes atomically.
 */
export async function mergeCodexTomlMcpConfig(
  configPath: string,
  servers: Record<string, McpServerDefinition>,
  options: McpMergeOptions = {},
): Promise<McpMergeResult> {
  const resolvedPath = path.resolve(configPath);
  const dryRun = options.dryRun === true;
  const serverEntries = Object.entries(servers);
  const updatedServers = serverEntries.map(([name]) => name);
  const managedMap = new Map<string, McpServerDefinition>(serverEntries);

  const existingRaw = await readExistingText(resolvedPath);
  const eol = existingRaw !== null && existingRaw.includes("\r\n") ? "\r\n" : "\n";

  const blocks: string[][] = [];
  const placedManaged = new Set<string>();

  if (existingRaw !== null) {
    const sections = splitTomlSections(existingRaw, resolvedPath);

    for (const section of sections) {
      const header = section.header;
      if (
        header !== null &&
        !header.isArrayTable &&
        header.keys.length >= 2 &&
        header.keys[0] === "mcp_servers"
      ) {
        const targetName = header.keys[1]!;
        const managedDef = managedMap.get(targetName);
        if (managedDef !== undefined) {
          if (!placedManaged.has(targetName)) {
            placedManaged.add(targetName);
            blocks.push(serializeCodexServerBlock(targetName, managedDef));
          }
          // Skip duplicate tables and old subtables (e.g. .env) for managed servers
          continue;
        }
      }

      const trimmed = trimEdgeBlankLines(section.lines);
      if (trimmed.length > 0) {
        blocks.push(trimmed);
      }
    }
  }

  for (const [name, def] of serverEntries) {
    if (!placedManaged.has(name)) {
      placedManaged.add(name);
      blocks.push(serializeCodexServerBlock(name, def));
    }
  }

  const nextContent =
    blocks.length > 0 ? `${blocks.map((block) => block.join(eol)).join(`${eol}${eol}`)}${eol}` : "";

  const created = existingRaw === null;
  const changed = existingRaw === null || existingRaw !== nextContent;
  const backupPath = existingRaw !== null ? `${resolvedPath}.bak` : null;

  if (!dryRun && changed) {
    if (existingRaw !== null && backupPath !== null) {
      await atomicWriteFile(backupPath, existingRaw);
    }
    await atomicWriteFile(resolvedPath, nextContent);
  }

  return {
    configPath: resolvedPath,
    backupPath,
    updatedServers,
    created,
    changed,
    dryRun,
    content: nextContent,
  };
}
