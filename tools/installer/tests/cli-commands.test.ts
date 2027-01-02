import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AE_METHODS, PREMIERE_METHODS } from "@pulse/protocol";
import { MemorySecretStore, createPairingBundle, writeEndpointDiscovery } from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PULSE_CLI_VERSION, parseCliCommand, runCli } from "../src/cli.js";
import {
  CSXS_REGISTRY_KEYS,
  CSXS_VERSIONS,
  deployCepExtension,
  stopCepHtmlEngine,
  type ExecFileFn,
} from "../src/cep-deploy.js";
import { runDoctor, scanCepSignatureFailureLogs } from "../src/commands/doctor.js";
import {
  REDACTED_PLACEHOLDER,
  formatDiagnosticsReport,
  redactDiagnosticsString,
  redactDiagnosticsValue,
  runDiagnostics,
} from "../src/commands/diagnostics.js";
import { formatPairResult, runPair } from "../src/commands/pair.js";
import { runSetup } from "../src/commands/setup.js";
import { runSkillsInstall, runSkillsList } from "../src/commands/skills.js";
import {
  discoverAdobeInstallPaths,
  resolveCepExtensionsDir,
  resolveMcpConfigPath,
  resolvePulseDataDir,
} from "../src/paths.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMockCepBundle(
  bundleDir: string,
  app: "premiere" | "after-effects",
): Promise<void> {
  await fs.mkdir(path.join(bundleDir, "CSXS"), { recursive: true });
  await fs.mkdir(path.join(bundleDir, "host"), { recursive: true });
  await fs.writeFile(
    path.join(bundleDir, "CSXS", "manifest.xml"),
    `<ExtensionManifest ExtensionBundleId="${app === "premiere" ? "com.pulse.premiere" : "com.pulse.ae"}"/>`,
    "utf8",
  );
  await fs.writeFile(path.join(bundleDir, "panel-runtime.cjs"), "// mock runtime\n", "utf8");
  const jsxName = app === "premiere" ? "pulse-premiere-host.jsx" : "pulse-ae-host.jsx";
  await fs.writeFile(path.join(bundleDir, "host", jsxName), "// mock jsx\n", "utf8");
}

async function createMockSkillsRoot(skillsRoot: string): Promise<void> {
  const skillDir = path.join(skillsRoot, "pulse-premiere-coeditor");
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "SKILL.md"),
    [
      "---",
      "name: pulse-premiere-coeditor",
      "description: Premiere co-editor skill",
      "---",
      "# Pulse Premiere Co-Editor",
      "",
    ].join("\n"),
    "utf8",
  );
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("runSetup (Review Focus #2 — zero global agent config pollution by default)", () => {
  it("deploys CEP bundles, merges MCP configs, and installs skills strictly inside projectDir while leaving fakeHomeDir untouched", async () => {
    const root = await makeTempDir("pulse-setup-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtensionsDir = path.join(root, "fake-appdata", "Adobe", "CEP", "extensions");
    const skillsRoot = path.join(repoRoot, ".agents", "skills");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockCepBundle(
      path.join(repoRoot, "apps", "pulse-premiere", "cep-plugin", "dist", "cep"),
      "premiere",
    );
    await createMockCepBundle(
      path.join(repoRoot, "apps", "pulse-ae", "cep-plugin", "dist", "cep"),
      "after-effects",
    );
    await createMockSkillsRoot(skillsRoot);

    const execFileMock = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });

    const result = await runSetup({
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      skillsRoot,
      platform: "win32",
      env: { LOCALAPPDATA: path.join(root, "fake-localappdata") },
      clientId: "test-client",
      nodeExecPath: "C:\\Program Files\\nodejs\\node.exe",
      execFileImpl: execFileMock,
    });

    expect(CSXS_VERSIONS).toEqual([9, 10, 11, 12, 13, 14, 15]);
    expect(result.scope).toBe("project");
    expect(result.cepDeployments).toHaveLength(2);
    expect(result.debugMode.applied).toBe(true);
    expect(result.debugMode.keys).toEqual([
      "HKCU\\Software\\Adobe\\CSXS.9",
      "HKCU\\Software\\Adobe\\CSXS.10",
      "HKCU\\Software\\Adobe\\CSXS.11",
      "HKCU\\Software\\Adobe\\CSXS.12",
      "HKCU\\Software\\Adobe\\CSXS.13",
      "HKCU\\Software\\Adobe\\CSXS.14",
      "HKCU\\Software\\Adobe\\CSXS.15",
    ]);
    expect(CSXS_REGISTRY_KEYS).toEqual(result.debugMode.keys);

    // Verify reg.exe was called cleanly with array arguments across CSXS.9-15
    expect(execFileMock).toHaveBeenCalledTimes(7);
    for (let i = 0; i < CSXS_REGISTRY_KEYS.length; i += 1) {
      expect(execFileMock).toHaveBeenNthCalledWith(
        i + 1,
        "reg.exe",
        ["add", CSXS_REGISTRY_KEYS[i], "/v", "PlayerDebugMode", "/t", "REG_SZ", "/d", "1", "/f"],
        expect.objectContaining({ windowsHide: true }),
      );
    }

    // Verify CEP extensions were deployed into fakeExtensionsDir
    await expect(
      fs.stat(path.join(fakeExtensionsDir, "com.pulse.premiere", "CSXS", "manifest.xml")),
    ).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(fakeExtensionsDir, "com.pulse.ae", "host", "pulse-ae-host.jsx")),
    ).resolves.toBeDefined();

    // Verify project-local MCP configs exist inside projectDir
    await expect(fs.stat(path.join(projectDir, ".mcp.json"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(projectDir, ".antigravity", "mcp.json"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(projectDir, ".codex", "config.toml"))).resolves.toBeDefined();

    // Verify project-local skills were installed
    await expect(
      fs.stat(path.join(projectDir, ".claude", "skills", "pulse-premiere-coeditor", "SKILL.md")),
    ).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(projectDir, ".agents", "skills", "pulse-premiere-coeditor", "SKILL.md")),
    ).resolves.toBeDefined();

    // CRITICAL: fakeHomeDir must remain completely empty (zero global writes!)
    const homeEntries = await fs.readdir(fakeHomeDir);
    expect(homeEntries).toEqual([]);
  });
});

describe("runPair (zero secret leakage)", () => {
  it("decrypts a real createPairingBundle payload, saves secret to SecretStore, verifies health_check, and leaks zero secret/PIN bytes", async () => {
    const rawSecret = randomBytes(32);
    const secretHex = rawSecret.toString("hex");
    const secretB64 = rawSecret.toString("base64");
    const secretB64Url = rawSecret.toString("base64url");

    const bundle = await createPairingBundle({
      app: "premiere",
      clientId: "claude-editor",
      secret: rawSecret,
    });

    const store = new MemorySecretStore();
    const requestMock = vi.fn().mockResolvedValue({ ok: true, hostVersion: "25.0" });
    const connectMock = vi.fn().mockResolvedValue(undefined);
    const disconnectMock = vi.fn().mockResolvedValue(undefined);

    const result = await runPair({
      pairingKey: bundle.pairingKey,
      pin: bundle.pin,
      secretStore: store,
      verify: true,
      verifyClientFactory: () => ({
        connect: connectMock,
        request: requestMock,
        disconnect: disconnectMock,
      }),
    });

    expect(result.paired).toBe(true);
    expect(result.app).toBe("premiere");
    expect(result.clientId).toBe("claude-editor");
    expect(result.verified).toBe(true);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith(
      PREMIERE_METHODS.HEALTH_CHECK,
      {},
      expect.objectContaining({ tier: "read" }),
    );
    expect(disconnectMock).toHaveBeenCalledTimes(1);

    // Stored secret matches the original 32-byte key
    const stored = await store.getAgentSecret("premiere", "claude-editor");
    expect(stored).not.toBeNull();
    expect(stored!.equals(rawSecret)).toBe(true);

    // Neither JSON output nor formatted text may contain the raw secret, pairingKey, or PIN
    const serialized = `${JSON.stringify(result)}\n${formatPairResult(result)}`;
    expect(serialized).not.toContain(secretHex);
    expect(serialized).not.toContain(secretB64);
    expect(serialized).not.toContain(secretB64Url);
    expect(serialized).not.toContain(bundle.pairingKey);
    expect(serialized).not.toContain(bundle.pin);
  });

  it("auto-discovers endpoints.json on 'pulse pair --verify' and falls back cleanly to default port when missing", async () => {
    const root = await makeTempDir("pulse-pair-autodiscover-");
    const fakeHomeDir = path.join(root, "fake-home");
    const localAppDataWithEndpoint = path.join(root, "local-with-endpoint");
    const localAppDataEmpty = path.join(root, "local-empty");
    const discoveredEndpointsFile = path.join(localAppDataWithEndpoint, "Pulse", "endpoints.json");

    await fs.mkdir(fakeHomeDir, { recursive: true });
    await writeEndpointDiscovery(discoveredEndpointsFile, {
      app: "premiere",
      host: "127.0.0.1",
      port: 29421,
      pid: 9999,
      updatedAt: Date.now(),
    });

    const bundle = await createPairingBundle({
      app: "premiere",
      clientId: "autodiscover-client",
    });

    // 1. When endpoints.json has a discovered port for the app, pass discovered port + path
    const capturedWithDiscovery: Array<{ port?: number; discoveryFilePath?: string }> = [];
    const stdout1: string[] = [];
    const stderr1: string[] = [];
    const exit1 = await runCli(
      ["pair", "--key", bundle.pairingKey, "--pin", bundle.pin, "--verify"],
      {
        stdout: (c) => stdout1.push(c),
        stderr: (c) => stderr1.push(c),
        homeDir: fakeHomeDir,
        platform: "win32",
        env: { LOCALAPPDATA: localAppDataWithEndpoint },
        secretStore: new MemorySecretStore(),
        verifyClientFactory: (opts) => {
          capturedWithDiscovery.push({
            port: opts.port,
            discoveryFilePath: opts.discoveryFilePath,
          });
          return {
            connect: async () => undefined,
            request: vi.fn().mockResolvedValue({ ok: true }),
            disconnect: async () => undefined,
          };
        },
      },
    );

    expect(exit1).toBe(0);
    expect(stderr1.join("")).toBe("");
    expect(capturedWithDiscovery).toEqual([
      {
        port: 29421,
        discoveryFilePath: discoveredEndpointsFile,
      },
    ]);

    // 2. When default endpoints.json is missing, fall back cleanly to DEFAULT_PORTS[app] without throwing
    const capturedFallback: Array<{ port?: number; discoveryFilePath?: string }> = [];
    const stdout2: string[] = [];
    const stderr2: string[] = [];
    const exit2 = await runCli(
      ["pair", "--key", bundle.pairingKey, "--pin", bundle.pin, "--verify"],
      {
        stdout: (c) => stdout2.push(c),
        stderr: (c) => stderr2.push(c),
        homeDir: fakeHomeDir,
        platform: "win32",
        env: { LOCALAPPDATA: localAppDataEmpty },
        secretStore: new MemorySecretStore(),
        verifyClientFactory: (opts) => {
          capturedFallback.push({
            port: opts.port,
            discoveryFilePath: opts.discoveryFilePath,
          });
          return {
            connect: async () => undefined,
            request: vi.fn().mockResolvedValue({ ok: true }),
            disconnect: async () => undefined,
          };
        },
      },
    );

    expect(exit2).toBe(0);
    expect(stderr2.join("")).toBe("");
    expect(capturedFallback).toEqual([
      {
        port: 19421,
        discoveryFilePath: undefined,
      },
    ]);
  });
});

describe("runDoctor (strictly read-only, winget FFmpeg hint, zero secret leakage)", () => {
  it("reports winget install Gyan.FFmpeg hint when ffmpeg is missing, lists only client slot names, and makes zero filesystem writes", async () => {
    const root = await makeTempDir("pulse-doctor-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtensionsDir = path.join(root, "extensions");
    const endpointsFile = path.join(root, "data", "endpoints.json");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.ae"), "after-effects");
    await writeEndpointDiscovery(endpointsFile, {
      app: "premiere",
      host: "127.0.0.1",
      port: 19421,
      pid: 4321,
      updatedAt: Date.now(),
    });

    const rawSecret = randomBytes(32);
    const store = new MemorySecretStore();
    await store.saveAgentSecret("premiere", "claude-main", rawSecret);
    const getSecretSpy = vi.spyOn(store, "getAgentSecret");

    const execFileMock = vi.fn<ExecFileFn>().mockImplementation(async (file, args) => {
      if (file === "reg.exe" && args[0] === "query") {
        return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
      }
      if (file === "ffmpeg" || file === "ffprobe") {
        const err = new Error(`spawn ${file} ENOENT`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (file === "python" || file === "python3") {
        throw new Error("ModuleNotFoundError: No module named 'faster_whisper'");
      }
      return { stdout: "", stderr: "" };
    });

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile,
      secretStore: store,
      platform: "win32",
      nodeVersion: "22.15.0",
      adobeSearchDirs: {
        premiere: [path.join(root, "nonexistent-ppro.exe")],
        afterEffects: [path.join(root, "nonexistent-ae.exe")],
      },
      execFileImpl: execFileMock,
    });

    expect(report.ok).toBe(false);
    const ffmpegCheck = report.checks.find((c) => c.id === "ffmpeg");
    expect(ffmpegCheck).toBeDefined();
    expect(ffmpegCheck?.status).toBe("fail");
    expect(ffmpegCheck?.hint).toContain("winget install Gyan.FFmpeg");

    const pairedCheck = report.checks.find((c) => c.id === "paired-clients");
    expect(pairedCheck?.status).toBe("pass");
    expect(pairedCheck?.message).toContain("claude-main");

    // Doctor MUST NEVER call getAgentSecret or print any secret bytes
    expect(getSecretSpy).not.toHaveBeenCalled();
    const reportJson = JSON.stringify(report);
    expect(reportJson).not.toContain(rawSecret.toString("hex"));
    expect(reportJson).not.toContain(rawSecret.toString("base64"));
    expect(reportJson).not.toContain(rawSecret.toString("base64url"));

    // Doctor MUST NOT create any files in projectDir or fakeHomeDir
    expect(await fs.readdir(projectDir)).toEqual([]);
    expect(await fs.readdir(fakeHomeDir)).toEqual([]);
  });

  it("checks CSXS.9-15 PlayerDebugMode strictly: fails on REG_DWORD 0x1, warns on missing key, passes on REG_SZ 1", async () => {
    const root = await makeTempDir("pulse-doctor-csxs-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtensionsDir = path.join(root, "extensions");
    const emptyLogDir = path.join(root, "empty-logs");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await fs.mkdir(emptyLogDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.ae"), "after-effects");

    const baseOpts = {
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: new MemorySecretStore(),
      platform: "win32" as const,
      nodeVersion: "22.15.0",
      env: { TEMP: emptyLogDir, TMP: emptyLogDir, APPDATA: path.join(root, "appdata") },
      adobeSearchDirs: { premiere: [], afterEffects: [] },
    };

    // 1. REG_DWORD 0x1 on CSXS.12 while others are REG_SZ 1 -> FAIL
    const dwordReport = await runDoctor({
      ...baseOpts,
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          if (args[1] === "HKCU\\Software\\Adobe\\CSXS.12") {
            return { stdout: "    PlayerDebugMode    REG_DWORD    0x1\r\n", stderr: "" };
          }
          return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });
    expect(dwordReport.ok).toBe(false);
    const dwordCheck = dwordReport.checks.find((c) => c.id === "csxs-debug-mode");
    expect(dwordCheck?.status).toBe("fail");
    expect(dwordCheck?.message).toContain("REG_DWORD");
    expect(dwordCheck?.message).toContain("CSXS.12");
    expect(dwordCheck?.hint).toContain("REG_SZ");

    // 2. Missing keys (no wrong-type entries) -> WARN (preserves Phase 3 signed-bundle compatibility)
    const missingReport = await runDoctor({
      ...baseOpts,
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          throw new Error("ERROR: The system was unable to find the specified registry key");
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });
    expect(missingReport.ok).toBe(true);
    const missingCheck = missingReport.checks.find((c) => c.id === "csxs-debug-mode");
    expect(missingCheck?.status).toBe("warn");

    // 3. REG_SZ 1 across all CSXS.9-15 -> PASS (and verify all 7 keys queried)
    const queriedKeys: string[] = [];
    const passReport = await runDoctor({
      ...baseOpts,
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          queriedKeys.push(args[1] ?? "");
          return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });
    expect(passReport.ok).toBe(true);
    expect(passReport.checks.find((c) => c.id === "csxs-debug-mode")?.status).toBe("pass");
    expect(queriedKeys).toEqual([
      "HKCU\\Software\\Adobe\\CSXS.9",
      "HKCU\\Software\\Adobe\\CSXS.10",
      "HKCU\\Software\\Adobe\\CSXS.11",
      "HKCU\\Software\\Adobe\\CSXS.12",
      "HKCU\\Software\\Adobe\\CSXS.13",
      "HKCU\\Software\\Adobe\\CSXS.14",
      "HKCU\\Software\\Adobe\\CSXS.15",
    ]);
  });

  it("detects Pulse signature verification failures in Windows %TEMP%\\CEP12-PPRO.log and ignores unrelated extensions", async () => {
    const root = await makeTempDir("pulse-doctor-winlogs-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtensionsDir = path.join(root, "extensions");
    const tempDir = path.join(root, "win-temp");
    const tmpDir = path.join(root, "win-tmp");
    const appDataDir = path.join(root, "appdata");
    const cepLogsDir = path.join(appDataDir, "Adobe", "CEP", "logs");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await fs.mkdir(tempDir, { recursive: true });
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.mkdir(cepLogsDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.ae"), "after-effects");

    // First verify unrelated extension signature failure does NOT fail doctor
    await fs.writeFile(
      path.join(tempDir, "CEP12-PPRO.log"),
      "2026-01-01 ERROR Signature verification failed for extension com.thirdparty.unrelated\n",
      "utf8",
    );

    const cleanScan = await scanCepSignatureFailureLogs({
      platform: "win32",
      homeDir: fakeHomeDir,
      env: { TEMP: tempDir, TMP: tmpDir, APPDATA: appDataDir },
    });
    expect(cleanScan.failures).toEqual([]);
    expect(cleanScan.scannedFiles).toContain(path.join(tempDir, "CEP12-PPRO.log"));

    // Now write Pulse signature failure into %TEMP%\CEP12-PPRO.log
    await fs.writeFile(
      path.join(tempDir, "CEP12-PPRO.log"),
      [
        "2026-01-01 INFO Loading extensions...",
        "2026-01-01 ERROR Signature verification failed for extension com.pulse.premiere",
      ].join("\n"),
      "utf8",
    );

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: new MemorySecretStore(),
      platform: "win32",
      nodeVersion: "22.15.0",
      env: { TEMP: tempDir, TMP: tmpDir, APPDATA: appDataDir },
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });

    expect(report.ok).toBe(false);
    const logCheck = report.checks.find((c) => c.id === "cep-signature-logs");
    expect(logCheck?.status).toBe("fail");
    expect(logCheck?.message).toContain("com.pulse.premiere");
    expect(logCheck?.hint).toContain("REG_SZ");
  });

  it("prioritizes host CEP startup logs over >20 newer CEPHtmlEngine logs in scanCepSignatureFailureLogs", async () => {
    const root = await makeTempDir("pulse-doctor-log-priority-");
    const logDir = path.join(root, "win-temp");
    await fs.mkdir(logDir, { recursive: true });

    const hostLog = path.join(logDir, "CEP12-PPRO.log");
    await fs.writeFile(
      hostLog,
      "2026-01-01 ERROR Signature verification failed for extension com.pulse.premiere\n",
      "utf8",
    );
    const oldTime = new Date("2026-01-01T00:00:00Z");
    await fs.utimes(hostLog, oldTime, oldTime);

    // Create 25 newer CEPHtmlEngine per-panel logs that would otherwise evict CEP12-PPRO.log
    for (let i = 0; i < 25; i += 1) {
      const panelLog = path.join(logDir, `CEPHtmlEngine12-PPRO-com.pulse.premiere-${i}.log`);
      await fs.writeFile(panelLog, "2026-01-02 INFO panel ok\n", "utf8");
      const newerTime = new Date(Date.UTC(2026, 0, 2, 0, i, 0));
      await fs.utimes(panelLog, newerTime, newerTime);
    }

    const scan = await scanCepSignatureFailureLogs({
      platform: "win32",
      logDirs: [logDir],
      maxFiles: 20,
    });

    expect(scan.scannedFiles).toHaveLength(20);
    expect(scan.scannedFiles[0]).toBe(hostLog);
    expect(scan.failures).toHaveLength(1);
    expect(scan.failures[0]?.extensionId).toBe("com.pulse.premiere");
  });

  it("runs Windows Registry discovery (Layer 2) via default shell:false execFile when discoverAdobeInstallPaths is called without execFileImpl", async () => {
    const root = await makeTempDir("pulse-adobe-default-exec-");
    const regPproPath = "C:\\DefaultExec\\Adobe Premiere Pro 2026\\Adobe Premiere Pro.exe";
    const capturedOpts: Array<Record<string, unknown> | undefined> = [];
    const execFileSpy = vi.fn(
      (
        file: string,
        args: readonly string[],
        options: Record<string, unknown> | undefined,
        callback: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        capturedOpts.push(options);
        if (file === "reg.exe" && args.join(" ").includes("App Paths\\Adobe Premiere Pro.exe")) {
          callback(null, `    (Default)    REG_SZ    ${regPproPath}\r\n`, "");
          return;
        }
        callback(new Error("not found"), "", "");
      },
    );

    vi.resetModules();
    vi.doMock("node:child_process", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:child_process")>();
      return {
        ...actual,
        execFile: execFileSpy,
      };
    });

    try {
      const isolatedPaths = await import("../src/paths.js");
      const discovered = await isolatedPaths.discoverAdobeInstallPaths({
        platform: "win32",
        env: {
          ProgramFiles: path.join(root, "pf"),
          "ProgramFiles(x86)": path.join(root, "pf86"),
        },
        secondaryAdobeRoots: [],
      });

      expect(execFileSpy).toHaveBeenCalled();
      expect(capturedOpts.length).toBeGreaterThan(0);
      expect(capturedOpts.every((opt) => opt?.shell === false)).toBe(true);
      expect(discovered.premiere).toContain(regPproPath);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("discovers Windows Adobe installations across 4 layers (Program Files, Registry, secondary drives, PATH/env) while respecting adobeSearchDirs override", async () => {
    const root = await makeTempDir("pulse-adobe-win4-");
    const pfDir = path.join(root, "pf");
    const secondaryAdobeRoot = path.join(root, "d-adobe");
    const envPproExe = path.join(root, "custom-ppro", "Adobe Premiere Pro.exe");
    const ppro2026Exe = path.join(
      pfDir,
      "Adobe",
      "Adobe Premiere Pro 2026",
      "Adobe Premiere Pro.exe",
    );
    const ae2024Exe = path.join(
      secondaryAdobeRoot,
      "Adobe After Effects 2024",
      "Support Files",
      "AfterFX.exe",
    );

    await fs.mkdir(path.dirname(ppro2026Exe), { recursive: true });
    await fs.mkdir(path.dirname(ae2024Exe), { recursive: true });
    await fs.mkdir(path.dirname(envPproExe), { recursive: true });
    await fs.writeFile(ppro2026Exe, "", "utf8");
    await fs.writeFile(ae2024Exe, "", "utf8");
    await fs.writeFile(envPproExe, "", "utf8");

    const regPproPath = "C:\\Registry\\Adobe Premiere Pro 2025\\Adobe Premiere Pro.exe";
    const regExec = vi.fn<ExecFileFn>().mockImplementation(async (file, args) => {
      if (file === "reg.exe" && args.join(" ").includes("App Paths\\Adobe Premiere Pro.exe")) {
        return { stdout: `    (Default)    REG_SZ    ${regPproPath}\r\n`, stderr: "" };
      }
      throw new Error("not found");
    });

    const discovered = await discoverAdobeInstallPaths({
      platform: "win32",
      env: {
        ProgramFiles: pfDir,
        "ProgramFiles(x86)": path.join(root, "pf86"),
        ADOBE_PREMIERE_PATH: envPproExe,
      },
      secondaryAdobeRoots: [secondaryAdobeRoot],
      execFileImpl: regExec,
    });

    expect(discovered.premiere).toContain(ppro2026Exe);
    expect(discovered.premiere).toContain(regPproPath);
    expect(discovered.premiere).toContain(envPproExe);
    expect(discovered.afterEffects).toContain(ae2024Exe);
    expect(regExec).toHaveBeenCalled();

    // When adobeSearchDirs override is passed to runDoctor, registry discovery MUST NOT run
    const overrideExec = vi.fn<ExecFileFn>().mockImplementation(async (file, args) => {
      if (file === "reg.exe" && args[0] === "query" && args[1]?.includes("CSXS.")) {
        return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
      }
      if (file === "ffmpeg" || file === "ffprobe") {
        return { stdout: `${file} version 7.1\n`, stderr: "" };
      }
      throw new Error("not installed");
    });
    const fakeExtDir = path.join(root, "ext");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");
    await runDoctor({
      projectDir: root,
      homeDir: path.join(root, "home"),
      extensionsDir: fakeExtDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: new MemorySecretStore(),
      platform: "win32",
      nodeVersion: "22.15.0",
      env: { TEMP: path.join(root, "no-logs"), TMP: path.join(root, "no-logs") },
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: overrideExec,
    });
    const appPathCalls = overrideExec.mock.calls.filter(
      ([file, args]) => file === "reg.exe" && args.join(" ").includes("App Paths"),
    );
    expect(appPathCalls).toEqual([]);
  });
});

describe("runSkillsList and runSkillsInstall", () => {
  it("lists skills and installs strictly into project scope by default", async () => {
    const root = await makeTempDir("pulse-skills-cmd-");
    const skillsRoot = path.join(root, "skills-src");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockSkillsRoot(skillsRoot);

    const listed = await runSkillsList({ skillsRoot });
    expect(listed.skills.map((s) => s.name)).toEqual(["pulse-premiere-coeditor"]);

    const installed = await runSkillsInstall({
      skillsRoot,
      projectDir,
      homeDir: fakeHomeDir,
      targets: ["claude", "codex"],
    });
    expect(installed.scope).toBe("project");
    expect(await fs.readdir(fakeHomeDir)).toEqual([]);
    await expect(
      fs.stat(path.join(projectDir, ".claude", "skills", "pulse-premiere-coeditor", "SKILL.md")),
    ).resolves.toBeDefined();
  });
});

describe("CLI argument parsing and dispatch", () => {
  it("parses setup, pair, doctor --json, skills list, and skills install", () => {
    const setupCmd = parseCliCommand([
      "setup",
      "--apps",
      "premiere",
      "--clients",
      "claude,codex",
      "--scope",
      "project",
      "--client-id",
      "studio-1",
      "--dry-run",
    ]);
    expect(setupCmd.kind).toBe("setup");
    if (setupCmd.kind === "setup") {
      expect(setupCmd.apps).toEqual(["premiere"]);
      expect(setupCmd.clients).toEqual(["claude", "codex"]);
      expect(setupCmd.scope).toBe("project");
      expect(setupCmd.clientId).toBe("studio-1");
      expect(setupCmd.dryRun).toBe(true);
    }

    const pairCmd = parseCliCommand([
      "pair",
      "--key",
      "pulse-pair-v1.abc",
      "--pin",
      "123456",
      "--verify",
    ]);
    expect(pairCmd.kind).toBe("pair");
    if (pairCmd.kind === "pair") {
      expect(pairCmd.pairingKey).toBe("pulse-pair-v1.abc");
      expect(pairCmd.pin).toBe("123456");
      expect(pairCmd.verify).toBe(true);
    }

    const doctorCmd = parseCliCommand(["doctor", "--json"]);
    expect(doctorCmd.kind).toBe("doctor");
    if (doctorCmd.kind === "doctor") {
      expect(doctorCmd.json).toBe(true);
    }

    const skillsListCmd = parseCliCommand(["skills", "list"]);
    expect(skillsListCmd.kind).toBe("skills-list");

    const skillsInstallCmd = parseCliCommand([
      "skills",
      "install",
      "--targets",
      "antigravity",
      "--overwrite",
      "--dry-run",
    ]);
    expect(skillsInstallCmd.kind).toBe("skills-install");
    if (skillsInstallCmd.kind === "skills-install") {
      expect(skillsInstallCmd.targets).toEqual(["antigravity"]);
      expect(skillsInstallCmd.scope).toBe("project");
      expect(skillsInstallCmd.overwrite).toBe(true);
      expect(skillsInstallCmd.dryRun).toBe(true);
    }
  });

  it("returns exit code 1 for unknown subcommands and prints error to stderr", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["nonexistent-command"], {
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
    });

    expect(exitCode).toBe(1);
    expect(stderr.join("")).toMatch(/unknown command/i);
  });

  it("outputs valid JSON for 'doctor --json'", async () => {
    const root = await makeTempDir("pulse-cli-doctor-");
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runCli(["doctor", "--json", "--project-dir", root], {
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
      homeDir: path.join(root, "fake-home"),
      extensionsDir: path.join(root, "extensions"),
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: new MemorySecretStore(),
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: async () => {
        throw new Error("not found");
      },
    });

    // Doctor exits 1 when fail checks exist, but stdout is valid structured JSON
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout.join("")) as { ok: boolean; checks: unknown[] };
    expect(parsed.ok).toBe(false);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(stderr.join("")).toBe("");
  });

  it("returns exit code 0 for 'doctor --json' when all required checks pass even if optional faster-whisper warns", async () => {
    const root = await makeTempDir("pulse-cli-doctor-ok-");
    const extensionsDir = path.join(root, "extensions");
    await createMockCepBundle(path.join(extensionsDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(extensionsDir, "com.pulse.ae"), "after-effects");

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["doctor", "--json", "--project-dir", root], {
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
      homeDir: path.join(root, "fake-home"),
      extensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: new MemorySecretStore(),
      platform: "win32",
      nodeVersion: "22.15.0",
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.join("")) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.find((c) => c.id === "faster-whisper")?.status).toBe("warn");
    expect(stderr.join("")).toBe("");
  });

  it("rejects malformed --port values and supports --help / --version", async () => {
    expect(() =>
      parseCliCommand(["pair", "--key", "pulse-pair-v1.x", "--pin", "123456", "--port", "123abc"]),
    ).toThrow(/Invalid --port/i);

    const helpOut: string[] = [];
    expect(await runCli(["--help"], { stdout: (c) => helpOut.push(c) })).toBe(0);
    expect(helpOut.join("")).toContain("pulse setup");

    const verOut: string[] = [];
    expect(await runCli(["--version"], { stdout: (c) => verOut.push(c) })).toBe(0);
    expect(verOut.join("")).toContain("@pulse/cli");
  });
});

describe("paths, CEP deploy edge cases, and AE pairing", () => {
  it("resolves project and user MCP config paths and cross-platform data/CEP dirs", () => {
    const proj = path.resolve("tmp-proj");
    const home = path.resolve("tmp-home");

    expect(resolveMcpConfigPath("claude", "project", proj, home)).toBe(
      path.join(proj, ".mcp.json"),
    );
    expect(resolveMcpConfigPath("antigravity", "project", proj, home)).toBe(
      path.join(proj, ".antigravity", "mcp.json"),
    );
    expect(resolveMcpConfigPath("codex", "project", proj, home)).toBe(
      path.join(proj, ".codex", "config.toml"),
    );

    expect(resolveMcpConfigPath("claude", "user", proj, home)).toBe(
      path.join(home, ".claude.json"),
    );
    expect(resolveMcpConfigPath("antigravity", "user", proj, home)).toBe(
      path.join(home, ".gemini", "config", "mcp_config.json"),
    );
    expect(resolveMcpConfigPath("codex", "user", proj, home)).toBe(
      path.join(home, ".codex", "config.toml"),
    );

    expect(resolveCepExtensionsDir("win32", { APPDATA: "C:\\Fake\\Roaming" }, home)).toBe(
      path.join(path.resolve("C:\\Fake\\Roaming"), "Adobe", "CEP", "extensions"),
    );
    expect(resolvePulseDataDir("win32", { LOCALAPPDATA: "C:\\Fake\\Local" }, home)).toBe(
      path.join(path.resolve("C:\\Fake\\Local"), "Pulse"),
    );
    expect(resolveCepExtensionsDir("darwin", {}, home)).toContain("Application Support");
    expect(resolvePulseDataDir("linux", {}, home)).toContain(".local");
  });

  it("validates incomplete CEP bundles and safely redeploys symlinked CEP bundles without deleting source", async () => {
    const root = await makeTempDir("pulse-cep-deploy-");
    const sourceDir = path.join(root, "dist-cep");
    const extensionsDir = path.join(root, "extensions");

    await fs.mkdir(path.join(sourceDir, "CSXS"), { recursive: true });
    await fs.writeFile(path.join(sourceDir, "CSXS", "manifest.xml"), "<m/>", "utf8");

    // Incomplete bundle (missing panel-runtime.cjs and host jsx) must fail
    await expect(deployCepExtension({ app: "premiere", sourceDir, extensionsDir })).rejects.toThrow(
      /incomplete/i,
    );

    await createMockCepBundle(sourceDir, "premiere");
    const first = await deployCepExtension({
      app: "premiere",
      sourceDir,
      extensionsDir,
      symlink: true,
    });
    expect(first.mode).toBe("symlink");

    // Re-deploying over an existing symlink must NOT delete sourceDir contents
    const second = await deployCepExtension({
      app: "premiere",
      sourceDir,
      extensionsDir,
      symlink: false,
    });
    expect(second.mode).toBe("copy");
    await expect(fs.stat(path.join(sourceDir, "panel-runtime.cjs"))).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(extensionsDir, "com.pulse.premiere", "panel-runtime.cjs")),
    ).resolves.toBeDefined();
  });

  it("never writes .bak or marker files inside CEP/extensions, prunes stale files in place, preserves same-repo symlinks, and stops CEPHtmlEngine.exe only when requested", async () => {
    const root = await makeTempDir("pulse-cep-clean-deploy-");
    const sourceDir = path.join(root, "dist-cep");
    const otherSourceDir = path.join(root, "other-dist-cep");
    const extensionsDir = path.join(root, "extensions");
    await createMockCepBundle(sourceDir, "premiere");
    await createMockCepBundle(otherSourceDir, "premiere");

    // 1. Copy deploy + refresh with stale file inside destDir -> zero .bak/.tmp/markers in extensionsDir
    await deployCepExtension({ app: "premiere", sourceDir, extensionsDir, symlink: false });
    const destDir = path.join(extensionsDir, "com.pulse.premiere");
    await fs.writeFile(path.join(destDir, "stale-old-chunk.js"), "// stale\n", "utf8");
    const execMock = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });

    await deployCepExtension({
      app: "premiere",
      sourceDir,
      extensionsDir,
      symlink: false,
      execFileImpl: execMock,
    });
    // Default stopHtmlEngine is false: must NOT spawn taskkill/pkill
    expect(execMock).not.toHaveBeenCalled();

    const extEntries = await fs.readdir(extensionsDir);
    expect(extEntries).toEqual(["com.pulse.premiere"]);
    const destEntries = await fs.readdir(destDir);
    expect(destEntries).not.toContain("stale-old-chunk.js");
    expect(destEntries.some((name) => name.endsWith(".bak") || name.endsWith(".tmp"))).toBe(false);

    // 2. Explicit stopHtmlEngine=true on win32 uses exact-match CEPHtmlEngine.exe
    await deployCepExtension({
      app: "premiere",
      sourceDir,
      extensionsDir,
      symlink: false,
      stopHtmlEngine: true,
      platform: "win32",
      execFileImpl: execMock,
    });
    expect(execMock).toHaveBeenCalledWith(
      "taskkill.exe",
      ["/IM", "CEPHtmlEngine.exe", "/F"],
      expect.objectContaining({ windowsHide: true }),
    );

    // Non-fatal stopCepHtmlEngine when process is not running
    const failingExec = vi
      .fn<ExecFileFn>()
      .mockRejectedValue(new Error("ERROR: process not found"));
    const stopRes = await stopCepHtmlEngine({ platform: "win32", execFileImpl: failingExec });
    expect(stopRes.attempted).toBe(true);
    expect(stopRes.stopped).toBe(false);

    // 3. Same-repo symlink preservation on redeploy in symlink mode
    await deployCepExtension({ app: "premiere", sourceDir, extensionsDir, symlink: true });
    const lstatBefore = await fs.lstat(destDir);
    expect(lstatBefore.isSymbolicLink()).toBe(true);
    const linkTargetBefore = await fs.readlink(destDir);

    // Spy on fs.unlink to prove same-target symlink is left intact
    const unlinkSpy = vi.spyOn(fs, "unlink");
    try {
      await deployCepExtension({ app: "premiere", sourceDir, extensionsDir, symlink: true });
      expect(unlinkSpy).not.toHaveBeenCalled();
    } finally {
      unlinkSpy.mockRestore();
    }
    expect(await fs.readlink(destDir)).toBe(linkTargetBefore);

    // Deploying a DIFFERENT sourceDir in symlink mode DOES retarget the symlink
    await deployCepExtension({
      app: "premiere",
      sourceDir: otherSourceDir,
      extensionsDir,
      symlink: true,
    });
    const retargetedReal = await fs.realpath(destDir);
    const otherReal = await fs.realpath(otherSourceDir);
    expect(retargetedReal.toLowerCase()).toBe(otherReal.toLowerCase());
    expect(await fs.readdir(extensionsDir)).toEqual(["com.pulse.premiere"]);
  });

  it("verifies AE health_check on runPair and never leaks wrong PIN in error messages", async () => {
    const bundle = await createPairingBundle({
      app: "after-effects",
      clientId: "codex-ae",
    });
    const store = new MemorySecretStore();
    const wrongPin = bundle.pin === "000000" ? "999999" : "000000";

    await expect(
      runPair({ pairingKey: bundle.pairingKey, pin: wrongPin, secretStore: store }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(wrongPin) && !msg.includes(bundle.pairingKey);
    });

    const requestMock = vi.fn().mockResolvedValue({ ok: true });
    const result = await runPair({
      pairingKey: bundle.pairingKey,
      pin: bundle.pin,
      secretStore: store,
      verify: true,
      verifyClientFactory: () => ({
        connect: async () => undefined,
        request: requestMock,
        disconnect: async () => undefined,
      }),
    });
    expect(result.app).toBe("after-effects");
    expect(result.defaultPort).toBe(19422);
    expect(requestMock).toHaveBeenCalledWith(
      AE_METHODS.HEALTH_CHECK,
      {},
      expect.objectContaining({ tier: "read" }),
    );
  });

  it("explicitly supports --scope user isolated to fakeHomeDir", async () => {
    const root = await makeTempDir("pulse-setup-user-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const skillsRoot = path.join(repoRoot, ".agents", "skills");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockSkillsRoot(skillsRoot);

    const res = await runSetup({
      scope: "user",
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      skillsRoot,
      skipCep: true,
      clients: ["claude", "antigravity", "codex"],
      nodeExecPath: "node",
    });

    expect(res.scope).toBe("user");
    await expect(fs.stat(path.join(fakeHomeDir, ".claude.json"))).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(fakeHomeDir, ".gemini", "config", "mcp_config.json")),
    ).resolves.toBeDefined();
    await expect(fs.stat(path.join(fakeHomeDir, ".codex", "config.toml"))).resolves.toBeDefined();
    await expect(
      fs.stat(
        path.join(
          fakeHomeDir,
          ".gemini",
          "config",
          "skills",
          "pulse-premiere-coeditor",
          "SKILL.md",
        ),
      ),
    ).resolves.toBeDefined();
    expect(await fs.readdir(projectDir)).toEqual([]);
  });
});

describe("pulse diagnostics & fail-closed secret redaction (Review Focus #5)", () => {
  it("parses 'diagnostics' CLI flags and advertises 'pulse diagnostics [--json]' in help text", async () => {
    const parsed = parseCliCommand([
      "diagnostics",
      "--json",
      "--scope",
      "user",
      "--clients",
      "claude,codex",
      "--project-dir",
      "/tmp/proj",
      "--repo-root",
      "/tmp/repo",
    ]);
    expect(parsed).toEqual({
      kind: "diagnostics",
      scope: "user",
      clients: ["claude", "codex"],
      projectDir: "/tmp/proj",
      repoRoot: "/tmp/repo",
      json: true,
    });

    expect(() => parseCliCommand(["diagnostics", "--bogus-flag"])).toThrow(/unknown option/i);

    const helpOut: string[] = [];
    expect(await runCli(["--help"], { stdout: (c) => helpOut.push(c) })).toBe(0);
    expect(helpOut.join("")).toContain("pulse diagnostics [--json]");
  });

  it("recursively redacts sensitive keys, string patterns, 40+ hex secrets, PEM blocks, and circular refs", () => {
    const synthBearer = "sk_live_synthetic_bearer_999";
    const synthPairingKey = "pulse-pair-v1.synth_payload_abc123";
    const synthPin = "849201";
    const synthToken = "tok_synth_xyz789";
    const synthSecret = "super_secret_val_42";
    const synthPassword = "hunter2_synth_password";
    const synthHex64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const synthPemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQsynthetic";
    const synthPem = `-----BEGIN PRIVATE KEY-----\n${synthPemBody}\n-----END PRIVATE KEY-----`;

    const rawLine = [
      `Authorization: Bearer ${synthBearer}`,
      `pairingKey=${synthPairingKey}`,
      `pin=${synthPin}`,
      `token=${synthToken}`,
      `secret="${synthSecret}"`,
      `password='${synthPassword}'`,
      `digest=${synthHex64}`,
      synthPem,
    ].join(" ");

    const redactedLine = redactDiagnosticsString(rawLine);
    expect(redactedLine).toContain(`Bearer ${REDACTED_PLACEHOLDER}`);
    expect(redactedLine).toContain(`pairingKey=${REDACTED_PLACEHOLDER}`);
    expect(redactedLine).toContain(`pin=${REDACTED_PLACEHOLDER}`);
    expect(redactedLine).toContain(`token=${REDACTED_PLACEHOLDER}`);
    expect(redactedLine).toContain(`secret=${REDACTED_PLACEHOLDER}`);
    expect(redactedLine).toContain(`password=${REDACTED_PLACEHOLDER}`);
    for (const leaked of [
      synthBearer,
      synthPairingKey,
      synthPin,
      synthToken,
      synthSecret,
      synthPassword,
      synthHex64,
      synthPemBody,
    ]) {
      expect(redactedLine).not.toContain(leaked);
    }
    // Idempotency check: re-running must not corrupt [REDACTED] into [REDACTED]]
    expect(redactDiagnosticsString(redactedLine)).toBe(redactedLine);

    // Regression: prefixed/compound env vars, kebab headers, camelCase PINs, and non-Bearer Authorization schemes
    const prefixedSamples = [
      { input: "PULSE_SECRET=my_prefixed_secret_1", leaked: "my_prefixed_secret_1" },
      { input: "ANTHROPIC_API_KEY=sk-ant-synth-12345", leaked: "sk-ant-synth-12345" },
      { input: "PULSE_AUTH_TOKEN=tok_prefixed_abc", leaked: "tok_prefixed_abc" },
      { input: "user_pin=849201", leaked: "849201" },
      { input: "x-api-key: sk_live_kebab_123", leaked: "sk_live_kebab_123" },
      { input: "pairingPin=741852", leaked: "741852" },
      { input: "pinCode=963258", leaked: "963258" },
      { input: "Authorization: Basic dXNlcjpwYXNzX3N5bnRo", leaked: "dXNlcjpwYXNzX3N5bnRo" },
      { input: "Authorization: Token tok_scheme_secret_123", leaked: "tok_scheme_secret_123" },
      { input: "Authorization: ApiKey ak_scheme_secret_456", leaked: "ak_scheme_secret_456" },
      {
        input: "Authorization: Digest digest_scheme_secret_789",
        leaked: "digest_scheme_secret_789",
      },
      {
        input:
          'Authorization: Digest username="Mufasa", realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", response="6629fae49393a05397450978507c4ef1"',
        leaked: "6629fae49393a05397450978507c4ef1",
      },
      {
        input:
          "Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20270101, Signature=abc123def456",
        leaked: "abc123def456",
      },
      {
        input: "Authorization: CustomScheme my_custom_secret_42",
        leaked: "my_custom_secret_42",
      },
      {
        input: '"Authorization": "Basic dXNlcjpwYXNz"',
        leaked: "dXNlcjpwYXNz",
      },
    ];
    for (const { input, leaked } of prefixedSamples) {
      const once = redactDiagnosticsString(input);
      expect(once).not.toContain(leaked);
      expect(once).toContain(REDACTED_PLACEHOLDER);
      expect(redactDiagnosticsString(once)).toBe(once);
    }
    const multiParamDigest =
      'Authorization: Digest username="Mufasa", realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", response="6629fae49393a05397450978507c4ef1"';
    const redactedDigest = redactDiagnosticsString(multiParamDigest);
    expect(redactedDigest).toBe(`Authorization: Digest ${REDACTED_PLACEHOLDER}`);
    expect(redactedDigest).not.toContain("Mufasa");
    expect(redactedDigest).not.toContain("dcd98b7102dd2f0e8b11d0f600bfb0c093");
    expect(redactedDigest).not.toContain("6629fae49393a05397450978507c4ef1");
    expect(redactDiagnosticsString(redactedDigest)).toBe(redactedDigest);

    const aws4Header =
      "Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20270101, Signature=abc123def456";
    const redactedAws4 = redactDiagnosticsString(aws4Header);
    expect(redactedAws4).toBe(`Authorization: ${REDACTED_PLACEHOLDER}`);
    expect(redactedAws4).not.toContain("AKIAEXAMPLE");
    expect(redactedAws4).not.toContain("abc123def456");
    expect(redactDiagnosticsString(redactedAws4)).toBe(redactedAws4);

    const customAuth = redactDiagnosticsString("Authorization: CustomScheme my_custom_secret_42");
    expect(customAuth).toBe(`Authorization: ${REDACTED_PLACEHOLDER}`);
    expect(redactDiagnosticsString(customAuth)).toBe(customAuth);

    const quotedJsonAuth = redactDiagnosticsString(
      '{"Authorization": "Basic dXNlcjpwYXNz", "status": 200}',
    );
    expect(quotedJsonAuth).toBe(`{"Authorization": "${REDACTED_PLACEHOLDER}", "status": 200}`);
    expect(JSON.parse(quotedJsonAuth)).toEqual({
      Authorization: REDACTED_PLACEHOLDER,
      status: 200,
    });
    expect(redactDiagnosticsString(quotedJsonAuth)).toBe(quotedJsonAuth);

    expect(redactDiagnosticsString("Authorization: Basic dXNlcjpwYXNzX3N5bnRo; status=401")).toBe(
      `Authorization: Basic ${REDACTED_PLACEHOLDER}; status=401`,
    );
    expect(redactDiagnosticsString("Authorization: Basic dXNlcjpwYXNzX3N5bnRo")).toBe(
      `Authorization: Basic ${REDACTED_PLACEHOLDER}`,
    );
    expect(redactDiagnosticsString("Authorization: Token tok_scheme_secret_123")).toBe(
      `Authorization: Token ${REDACTED_PLACEHOLDER}`,
    );
    // Ensure non-secret identifiers containing 'pin' substring are NOT falsely redacted
    expect(redactDiagnosticsString("spinner=true mapping=active PULSE_CLIENT_ID=antigravity")).toBe(
      "spinner=true mapping=active PULSE_CLIENT_ID=antigravity",
    );

    const cyclic: Record<string, unknown> = {
      safeHost: "127.0.0.1",
      safePort: 19421,
      line: `Signature error Bearer ${synthBearer} key=${synthHex64}`,
      nested: {
        secret: synthSecret,
        token: synthToken,
        pin: synthPin,
        pairingKey: synthPairingKey,
        "pairing-key": "kebab_pairing_key_008",
        "x-api-key": "kebab_api_key_009",
        "session-key": "kebab_session_key_010",
        "private-key": "kebab_private_key_011",
        pairingPin: "112299",
        pinCode: "334488",
        sessionKey: "sess_synth_001",
        authToken: "auth_synth_002",
        authorization: `Bearer ${synthBearer}`,
        apiKey: "api_synth_003",
        privateKey: synthPem,
        hmac: "hmac_synth_004",
        dpapi: "dpapi_blob_synth_005",
        credential: { nestedSecret: "deep_synth_006" },
        passphrase: "passphrase_synth_007",
        user_pin: "554433",
        pin_code: "667788",
        rawBytes: new Uint8Array([1, 2, 3]),
        rawInt16: new Int16Array([4, 5]),
        rawView: new DataView(new ArrayBuffer(8)),
        rawBuffer: new ArrayBuffer(16),
        items: [{ message: `pin=${synthPin} secret=${synthSecret}` }],
      },
    };
    cyclic.self = cyclic;

    const redactedObj = redactDiagnosticsValue(cyclic) as Record<string, unknown>;
    expect(redactedObj.safeHost).toBe("127.0.0.1");
    expect(redactedObj.safePort).toBe(19421);
    expect(redactedObj.self).toBe("[Circular]");

    const nested = redactedObj.nested as Record<string, unknown>;
    for (const key of [
      "secret",
      "token",
      "pin",
      "pairingKey",
      "pairing-key",
      "x-api-key",
      "session-key",
      "private-key",
      "pairingPin",
      "pinCode",
      "sessionKey",
      "authToken",
      "authorization",
      "apiKey",
      "privateKey",
      "hmac",
      "dpapi",
      "credential",
      "passphrase",
      "user_pin",
      "pin_code",
      "rawBytes",
      "rawInt16",
      "rawView",
      "rawBuffer",
    ]) {
      expect(nested[key]).toBe(REDACTED_PLACEHOLDER);
    }

    const serialized = JSON.stringify(redactedObj);
    for (const leaked of [
      synthBearer,
      synthPairingKey,
      synthPin,
      synthToken,
      synthSecret,
      synthHex64,
      synthPemBody,
      "kebab_pairing_key_008",
      "kebab_api_key_009",
      "kebab_session_key_010",
      "kebab_private_key_011",
      "112299",
      "334488",
      "sess_synth_001",
      "auth_synth_002",
      "api_synth_003",
      "hmac_synth_004",
      "dpapi_blob_synth_005",
      "deep_synth_006",
      "passphrase_synth_007",
      "554433",
      "667788",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("never leaks synthetic secrets from env, secret store, or CEP logs in runDiagnostics, formatDiagnosticsReport, or CLI --json/text output", async () => {
    const root = await makeTempDir("pulse-diagnostics-redact-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtensionsDir = path.join(root, "extensions");
    const tempLogDir = path.join(root, "win-temp");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await fs.mkdir(tempLogDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtensionsDir, "com.pulse.ae"), "after-effects");

    const envSecret = "ENV_SYNTH_SECRET_VALUE_987654";
    const envApiKey = "sk-ant-synthetic-api-key-112233";
    const allowlistedLeakedToken = "ALLOWLISTED_LEAK_TOKEN_556677";
    const logBearer = "CEP_LOG_BEARER_SECRET_445566";
    const logPairingKey = "pulse-pair-v1.CEP_LOG_PAIRING_LEAK";
    const logPin = "918273";
    const logSecret = "CEP_LOG_INLINE_SECRET_334455";
    const logHex64 = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

    // Write a CEP log line that triggers cep-signature-logs failure AND embeds synthetic secrets
    await fs.writeFile(
      path.join(tempLogDir, "CEP12-PPRO.log"),
      `2026-01-01 ERROR Signature verification failed for extension com.pulse.premiere Bearer ${logBearer} pairingKey=${logPairingKey} pin=${logPin} secret=${logSecret} ${logHex64}\n`,
      "utf8",
    );

    const rawSecret = randomBytes(32);
    const store = new MemorySecretStore();
    await store.saveAgentSecret("premiere", "claude-main", rawSecret);

    const mockEnv: NodeJS.ProcessEnv = {
      TEMP: tempLogDir,
      TMP: tempLogDir,
      APPDATA: path.join(root, "appdata"),
      PULSE_CLIENT_ID: `antigravity token=${allowlistedLeakedToken}`,
      PULSE_PREMIERE_RUNTIME: "cep",
      CI: "true",
      NODE_ENV: "test",
      PULSE_SECRET: envSecret,
      ANTHROPIC_API_KEY: envApiKey,
    };

    const execFileMock = vi.fn<ExecFileFn>().mockImplementation(async (file, args) => {
      if (file === "reg.exe" && args[0] === "query") {
        return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
      }
      if (file === "ffmpeg" || file === "ffprobe") {
        return { stdout: `${file} version 7.1\n`, stderr: "" };
      }
      throw new Error("not installed");
    });

    const report = await runDiagnostics({
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: store,
      platform: "win32",
      nodeVersion: "22.15.0",
      env: mockEnv,
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: execFileMock,
    });

    expect(report.redacted).toBe(true);
    expect(report.cliVersion).toBe(PULSE_CLI_VERSION);
    expect(report.environment.cliVersion).toBe(PULSE_CLI_VERSION);
    expect(report.ok).toBe(false); // CEP signature failure log triggered fail
    expect(Object.keys(report.environment.safeEnv).sort()).toEqual([
      "CI",
      "NODE_ENV",
      "PULSE_CLIENT_ID",
      "PULSE_PREMIERE_RUNTIME",
    ]);
    expect(report.environment.safeEnv.PULSE_CLIENT_ID).toContain(REDACTED_PLACEHOLDER);

    const formatted = formatDiagnosticsReport(report);
    expect(formatted).toContain("[Redaction: enabled]");

    const jsonStdout: string[] = [];
    const jsonStderr: string[] = [];
    const jsonExit = await runCli(["diagnostics", "--json", "--project-dir", projectDir], {
      stdout: (c) => jsonStdout.push(c),
      stderr: (c) => jsonStderr.push(c),
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: store,
      platform: "win32",
      nodeVersion: "22.15.0",
      env: mockEnv,
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: execFileMock,
    });
    expect(jsonExit).toBe(1);
    expect(jsonStderr.join("")).toBe("");
    const parsedCliJson = JSON.parse(jsonStdout.join("")) as { redacted: boolean; ok: boolean };
    expect(parsedCliJson.redacted).toBe(true);
    expect(parsedCliJson.ok).toBe(false);

    const textStdout: string[] = [];
    const textExit = await runCli(["diagnostics", "--project-dir", projectDir], {
      stdout: (c) => textStdout.push(c),
      stderr: () => undefined,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: store,
      platform: "win32",
      nodeVersion: "22.15.0",
      env: mockEnv,
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: execFileMock,
    });
    expect(textExit).toBe(1);

    const allSecrets = [
      envSecret,
      envApiKey,
      allowlistedLeakedToken,
      logBearer,
      logPairingKey,
      logPin,
      logSecret,
      logHex64,
      rawSecret.toString("hex"),
      rawSecret.toString("base64"),
      rawSecret.toString("base64url"),
    ];

    const outputs = [JSON.stringify(report), formatted, jsonStdout.join(""), textStdout.join("")];
    for (const out of outputs) {
      for (const secret of allSecrets) {
        expect(out).not.toContain(secret);
      }
    }

    // When all required checks pass (clean log dir), CLI diagnostics exits 0
    const cleanLogDir = path.join(root, "clean-logs");
    await fs.mkdir(cleanLogDir, { recursive: true });
    const okOut: string[] = [];
    const okExit = await runCli(["diagnostics", "--json", "--project-dir", projectDir], {
      stdout: (c) => okOut.push(c),
      stderr: () => undefined,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: store,
      platform: "win32",
      nodeVersion: "22.15.0",
      env: { TEMP: cleanLogDir, TMP: cleanLogDir, APPDATA: path.join(root, "appdata") },
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: execFileMock,
    });
    expect(okExit).toBe(0);
    expect((JSON.parse(okOut.join("")) as { ok: boolean }).ok).toBe(true);
  });
});
