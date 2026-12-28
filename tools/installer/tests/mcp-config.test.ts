import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPulseMcpServers,
  mergeCodexTomlMcpConfig,
  mergeJsonMcpConfig,
} from "../src/mcp-config.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("buildPulseMcpServers", () => {
  it("builds pulse-premiere and pulse-ae entries with absolute CLI paths and clientId", () => {
    const repoRoot = "D:\\Code Project\\Pulse";
    const servers = buildPulseMcpServers({
      repoRoot,
      apps: ["premiere", "after-effects"],
      clientId: "claude-workstation",
      nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
    });

    expect(Object.keys(servers)).toEqual(["pulse-premiere", "pulse-ae"]);
    expect(servers["pulse-premiere"]).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        path.resolve(repoRoot, "apps", "pulse-premiere", "mcp-server", "dist", "cli.js"),
        "--client-id",
        "claude-workstation",
      ],
    });
    expect(servers["pulse-ae"]).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        path.resolve(repoRoot, "apps", "pulse-ae", "mcp-server", "dist", "cli.js"),
        "--client-id",
        "claude-workstation",
      ],
    });
  });

  it("rejects invalid clientId or app id", () => {
    expect(() =>
      buildPulseMcpServers({
        repoRoot: "/repo",
        apps: ["premiere"],
        clientId: "../evil",
      }),
    ).toThrow(/clientId/i);
  });
});

describe("mergeJsonMcpConfig (Review Focus #3)", () => {
  it("preserves unrelated MCP servers and top-level keys verbatim, writes .bak, and is idempotent", async () => {
    const dir = await makeTempDir("pulse-mcp-json-");
    const configPath = path.join(dir, ".mcp.json");

    const originalObj = {
      $schema: "https://example.com/mcp-schema.json",
      customTopLevel: { enabled: true, tags: ["alpha", "beta"] },
      mcpServers: {
        filesystem: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\Projects"],
          env: { READ_ONLY: "1" },
        },
        "pulse-premiere": {
          command: "old-node",
          args: ["old-entry.js"],
        },
      },
    };
    const originalRaw = JSON.stringify(originalObj, null, 2);
    await fs.writeFile(configPath, originalRaw, "utf8");

    const servers = buildPulseMcpServers({
      repoRoot: "D:\\Code Project\\Pulse",
      apps: ["premiere", "after-effects"],
      clientId: "claude-local",
      nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
    });

    const first = await mergeJsonMcpConfig(configPath, servers);
    expect(first.created).toBe(false);
    expect(first.changed).toBe(true);
    expect(first.backupPath).toBe(`${configPath}.bak`);
    expect(first.updatedServers).toEqual(["pulse-premiere", "pulse-ae"]);

    const backupRaw = await fs.readFile(`${configPath}.bak`, "utf8");
    expect(backupRaw).toBe(originalRaw);

    const mergedRaw = await fs.readFile(configPath, "utf8");
    const merged = JSON.parse(mergedRaw) as Record<string, unknown>;
    expect(merged.$schema).toBe(originalObj.$schema);
    expect(merged.customTopLevel).toEqual(originalObj.customTopLevel);

    const mcpServers = merged.mcpServers as Record<string, unknown>;
    expect(mcpServers.filesystem).toEqual(originalObj.mcpServers.filesystem);
    expect(mcpServers["pulse-premiere"]).toEqual(servers["pulse-premiere"]);
    expect(mcpServers["pulse-ae"]).toEqual(servers["pulse-ae"]);

    // Verify no leftover temp files remain in directory
    const dirEntries = await fs.readdir(dir);
    expect(dirEntries.sort()).toEqual([".mcp.json", ".mcp.json.bak"]);

    // Second run must be idempotent and leave backup untouched
    const second = await mergeJsonMcpConfig(configPath, servers);
    expect(second.changed).toBe(false);
    expect(await fs.readFile(configPath, "utf8")).toBe(mergedRaw);
    expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalRaw);
  });

  it("creates parent directories and writes new config without creating .bak when file does not exist", async () => {
    const dir = await makeTempDir("pulse-mcp-new-");
    const configPath = path.join(dir, ".antigravity", "mcp.json");
    const servers = buildPulseMcpServers({
      repoRoot: dir,
      apps: ["premiere"],
      clientId: "antigravity-local",
      nodeExecPath: "node",
    });

    const result = await mergeJsonMcpConfig(configPath, servers);
    expect(result.created).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.backupPath).toBeNull();

    const parsed = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers["pulse-premiere"]).toEqual(servers["pulse-premiere"]);
    await expect(fs.stat(`${configPath}.bak`)).rejects.toThrow();
  });

  it("treats an existing 0-byte or whitespace-only JSON config as an empty object", async () => {
    const dir = await makeTempDir("pulse-mcp-empty-");
    const configPath = path.join(dir, "mcp_config.json");
    await fs.writeFile(configPath, "", "utf8");

    const servers = buildPulseMcpServers({
      repoRoot: dir,
      apps: ["premiere", "after-effects"],
      clientId: "antigravity",
      nodeExecPath: "node",
    });

    const result = await mergeJsonMcpConfig(configPath, servers);
    expect(result.changed).toBe(true);
    expect(result.backupPath).toBe(`${configPath}.bak`);

    const parsed = JSON.parse(await fs.readFile(configPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers["pulse-premiere"]).toEqual(servers["pulse-premiere"]);
    expect(parsed.mcpServers["pulse-ae"]).toEqual(servers["pulse-ae"]);
  });

  it("fails loudly on corrupt/invalid JSON and leaves original file byte-for-byte untouched", async () => {
    const dir = await makeTempDir("pulse-mcp-corrupt-");
    const configPath = path.join(dir, ".mcp.json");
    const corruptRaw = '{ "mcpServers": { "github": { "command": "npx", }, } // broken';
    await fs.writeFile(configPath, corruptRaw, "utf8");

    const servers = buildPulseMcpServers({
      repoRoot: dir,
      apps: ["premiere"],
      clientId: "claude-local",
      nodeExecPath: "node",
    });

    await expect(mergeJsonMcpConfig(configPath, servers)).rejects.toThrow(/invalid JSON/i);
    expect(await fs.readFile(configPath, "utf8")).toBe(corruptRaw);
    await expect(fs.stat(`${configPath}.bak`)).rejects.toThrow();
  });

  it("supports dryRun without writing files or creating directories", async () => {
    const dir = await makeTempDir("pulse-mcp-dry-");
    const configPath = path.join(dir, "nested", ".mcp.json");
    const servers = buildPulseMcpServers({
      repoRoot: dir,
      apps: ["premiere"],
      clientId: "claude-local",
      nodeExecPath: "node",
    });

    const result = await mergeJsonMcpConfig(configPath, servers, { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.changed).toBe(true);
    await expect(fs.stat(configPath)).rejects.toThrow();
  });
});

describe("mergeCodexTomlMcpConfig (Review Focus #3)", () => {
  it("preserves unrelated keys/tables verbatim, escapes Windows backslashes, writes .bak, and never duplicates tables", async () => {
    const dir = await makeTempDir("pulse-codex-toml-");
    const configPath = path.join(dir, ".codex", "config.toml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });

    const originalToml = [
      "# Codex workspace configuration",
      'model = "o3"',
      'approval_policy = "on-request"',
      "",
      "[mcp_servers.context7]",
      'command = "npx"',
      'args = ["-y", "@upstash/context7-mcp"]',
      "",
      "[mcp_servers.pulse-premiere]",
      'command = "old-node"',
      'args = ["old.js"]',
      "",
      "[features]",
      "shell_snapshot = true",
      "",
    ].join("\n");
    await fs.writeFile(configPath, originalToml, "utf8");

    const winPremiereEntry =
      "D:\\Code Project\\Pulse\\apps\\pulse-premiere\\mcp-server\\dist\\cli.js";
    const winAeEntry = "D:\\Code Project\\Pulse\\apps\\pulse-ae\\mcp-server\\dist\\cli.js";
    const servers = {
      "pulse-premiere": {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [winPremiereEntry, "--client-id", "codex-local"],
      },
      "pulse-ae": {
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: [winAeEntry, "--client-id", "codex-local"],
      },
    };

    const first = await mergeCodexTomlMcpConfig(configPath, servers);
    expect(first.created).toBe(false);
    expect(first.changed).toBe(true);
    expect(first.backupPath).toBe(`${configPath}.bak`);

    expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalToml);

    const updatedToml = await fs.readFile(configPath, "utf8");
    // Unrelated top-level keys, comments, and sections preserved verbatim
    expect(updatedToml).toContain("# Codex workspace configuration");
    expect(updatedToml).toContain('model = "o3"');
    expect(updatedToml).toContain('approval_policy = "on-request"');
    expect(updatedToml).toContain("[mcp_servers.context7]");
    expect(updatedToml).toContain('args = ["-y", "@upstash/context7-mcp"]');
    expect(updatedToml).toContain("[features]\nshell_snapshot = true");

    // Windows backslashes properly escaped in TOML basic strings
    expect(updatedToml).toContain('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    expect(updatedToml).toContain(
      '"D:\\\\Code Project\\\\Pulse\\\\apps\\\\pulse-premiere\\\\mcp-server\\\\dist\\\\cli.js"',
    );
    expect(updatedToml).toContain(
      '"D:\\\\Code Project\\\\Pulse\\\\apps\\\\pulse-ae\\\\mcp-server\\\\dist\\\\cli.js"',
    );
    expect(updatedToml).not.toContain('"old.js"');

    // Exactly one occurrence of each Pulse MCP server table
    expect(updatedToml.match(/\[mcp_servers\.pulse-premiere\]/g)?.length).toBe(1);
    expect(updatedToml.match(/\[mcp_servers\.pulse-ae\]/g)?.length).toBe(1);

    // Repeat run is idempotent and never duplicates tables
    const second = await mergeCodexTomlMcpConfig(configPath, servers);
    expect(second.changed).toBe(false);
    const repeatToml = await fs.readFile(configPath, "utf8");
    expect(repeatToml).toBe(updatedToml);
    expect(repeatToml.match(/\[mcp_servers\.pulse-premiere\]/g)?.length).toBe(1);
    expect(repeatToml.match(/\[mcp_servers\.pulse-ae\]/g)?.length).toBe(1);
    expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalToml);
  });

  it("refuses malformed TOML with an unclosed table header without modifying the original file", async () => {
    const dir = await makeTempDir("pulse-codex-corrupt-");
    const configPath = path.join(dir, "config.toml");
    const badToml = '[mcp_servers.broken\ncommand = "npx"\n';
    await fs.writeFile(configPath, badToml, "utf8");

    await expect(
      mergeCodexTomlMcpConfig(configPath, {
        "pulse-premiere": { command: "node", args: ["cli.js"] },
      }),
    ).rejects.toThrow(/invalid TOML/i);

    expect(await fs.readFile(configPath, "utf8")).toBe(badToml);
    await expect(fs.stat(`${configPath}.bak`)).rejects.toThrow();
  });

  it("deduplicates quoted/duplicate managed tables, preserves multiline strings/arrays, and rejects unclosed arrays", async () => {
    const dir = await makeTempDir("pulse-codex-edge-");
    const configPath = path.join(dir, "config.toml");

    const complexToml = [
      'prompt = """',
      "[mcp_servers.pulse-premiere]",
      "not a real table",
      '"""',
      "",
      "[mcp_servers.other]",
      'command = "npx"',
      "args = [",
      '  "-y",',
      '  "@org/tool",',
      "]",
      "",
      '[mcp_servers."pulse-premiere"]',
      'command = "old-1"',
      'args = ["a.js"]',
      "",
      '[mcp_servers."pulse-premiere".env]',
      'STALE = "1"',
      "",
      "[mcp_servers.pulse-premiere]",
      'command = "old-2"',
      'args = ["b.js"]',
      "",
    ].join("\n");
    await fs.writeFile(configPath, complexToml, "utf8");

    await mergeCodexTomlMcpConfig(configPath, {
      "pulse-premiere": {
        command: "node",
        args: ["D:\\Pulse\\cli.js", "--client-id", "codex"],
      },
    });

    const out = await fs.readFile(configPath, "utf8");
    // Multiline string containing fake header & unrelated multiline array preserved
    expect(out).toContain('prompt = """\n[mcp_servers.pulse-premiere]\nnot a real table\n"""');
    expect(out).toContain('args = [\n  "-y",\n  "@org/tool",\n]');
    expect(out).not.toContain("old-1");
    expect(out).not.toContain("old-2");
    expect(out).not.toContain("STALE");
    // Only one real managed table header outside the multiline string
    const realHeaders = out.match(/^\[mcp_servers\.pulse-premiere\]$/gm);
    expect(realHeaders?.length).toBe(2); // 1 inside multiline string + 1 real table
    expect(out).toContain('"D:\\\\Pulse\\\\cli.js"');

    // Unclosed array bracket must fail without modifying the file
    const unclosedPath = path.join(dir, "unclosed.toml");
    const unclosedToml = '[mcp_servers.other]\nargs = [\n  "-y",\n';
    await fs.writeFile(unclosedPath, unclosedToml, "utf8");
    await expect(
      mergeCodexTomlMcpConfig(unclosedPath, {
        "pulse-premiere": { command: "node", args: ["cli.js"] },
      }),
    ).rejects.toThrow(/invalid TOML/i);
    expect(await fs.readFile(unclosedPath, "utf8")).toBe(unclosedToml);
  });

  it("rejects unterminated single-line TOML string literals with ERR_INVALID_PARAMS, preserves file byte-identically, and creates no .bak", async () => {
    const dir = await makeTempDir("pulse-codex-unterminated-");
    const configPath = path.join(dir, "config.toml");
    const originalToml = 'foo = "unterminated\n[mcp_servers.other]\ncommand = "npx"\n';
    await fs.writeFile(configPath, originalToml, "utf8");

    await expect(
      mergeCodexTomlMcpConfig(configPath, {
        "pulse-premiere": { command: "node", args: ["cli.js"] },
      }),
    ).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
      message: expect.stringMatching(/unterminated string literal/i),
    });

    expect(await fs.readFile(configPath, "utf8")).toBe(originalToml);
    await expect(fs.stat(`${configPath}.bak`)).rejects.toThrow();

    // Unterminated single-line literal string ('...) must also be rejected
    const literalPath = path.join(dir, "literal.toml");
    const literalToml = "bar = 'unterminated\n";
    await fs.writeFile(literalPath, literalToml, "utf8");
    await expect(
      mergeCodexTomlMcpConfig(literalPath, {
        "pulse-premiere": { command: "node", args: ["cli.js"] },
      }),
    ).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
      message: expect.stringMatching(/unterminated string literal/i),
    });
    expect(await fs.readFile(literalPath, "utf8")).toBe(literalToml);
    await expect(fs.stat(`${literalPath}.bak`)).rejects.toThrow();
  });
});
