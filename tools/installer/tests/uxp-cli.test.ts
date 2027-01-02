import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PulseError, UXP_BRIDGE_PROTOCOL_VERSION } from "@pulse/protocol";
import { MemorySecretStore } from "@pulse/security";
import {
  readUxpBridgeSession,
  writeUxpBridgeSession,
  type PulseUxpBridgeStatus,
} from "@pulse/premiere-uxp-plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecFileFn } from "../src/cep-deploy.js";
import { getCliHelpText, parseCliCommand, runCli } from "../src/cli.js";
import { formatDoctorReport, runDoctor } from "../src/commands/doctor.js";
import { formatSetupResult, runSetup } from "../src/commands/setup.js";
import { formatUxpBridgeStatus, runUxpBridge } from "../src/commands/uxp-bridge.js";
import { UXP_BUNDLE_ID, resolveDefaultRepoRoot, resolvePulsePaths } from "../src/paths.js";
import {
  MIN_PREMIERE_UXP_VERSION,
  MIN_UDT_VERSION,
  compareSemver,
  deployUxpBundle,
  detectPremiereVersion,
  detectUxpDeveloperTool,
  inspectUxpBundle,
} from "../src/uxp-deploy.js";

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

async function createMockUxpBundle(
  bundleDir: string,
  manifestOverride?: Record<string, unknown>,
): Promise<void> {
  await fs.mkdir(bundleDir, { recursive: true });
  const manifest = {
    manifestVersion: 5,
    id: UXP_BUNDLE_ID,
    name: "Pulse — Premiere Pro (UXP)",
    version: "1.2.0",
    main: "index.html",
    host: {
      app: "premierepro",
      minVersion: MIN_PREMIERE_UXP_VERSION,
    },
    ...manifestOverride,
  };
  await fs.writeFile(
    path.join(bundleDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  await fs.writeFile(path.join(bundleDir, "index.html"), "<!doctype html><html></html>\n", "utf8");
  await fs.writeFile(path.join(bundleDir, "panel.css"), "body { background: #0d0f12; }\n", "utf8");
  await fs.writeFile(path.join(bundleDir, "panel.js"), "// mock uxp bundle\n", "utf8");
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

describe("CLI parsing for --runtime and uxp-bridge", () => {
  it("parses setup --runtime uxp, defaults setup runtime to cep, and rejects invalid runtime values", () => {
    const uxpCmd = parseCliCommand(["setup", "--runtime", "uxp"]);
    expect(uxpCmd.kind).toBe("setup");
    if (uxpCmd.kind === "setup") {
      expect(uxpCmd.runtime).toBe("uxp");
    }

    const eqUxpCmd = parseCliCommand(["setup", "--runtime=uxp"]);
    expect(eqUxpCmd.kind).toBe("setup");
    if (eqUxpCmd.kind === "setup") {
      expect(eqUxpCmd.runtime).toBe("uxp");
    }

    const defaultCmd = parseCliCommand(["setup"]);
    expect(defaultCmd.kind).toBe("setup");
    if (defaultCmd.kind === "setup") {
      expect(defaultCmd.runtime).toBe("cep");
    }

    let caught: unknown;
    try {
      parseCliCommand(["setup", "--runtime", "foo"]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PulseError);
    expect((caught as PulseError).code).toBe("ERR_INVALID_PARAMS");
  });

  it("parses uxp-bridge flags and rejects invalid port numbers", () => {
    const cmd = parseCliCommand([
      "uxp-bridge",
      "--port",
      "19521",
      "--bridge-port",
      "19523",
      "--session-file",
      "/tmp/pulse-uxp.json",
      "--discovery-file",
      "/tmp/endpoints.json",
      "--confirm-mutations",
      "--allow-destructive",
      "--json",
    ]);
    expect(cmd).toEqual({
      kind: "uxp-bridge",
      port: 19521,
      bridgePort: 19523,
      sessionFilePath: "/tmp/pulse-uxp.json",
      discoveryFilePath: "/tmp/endpoints.json",
      confirmMutations: true,
      allowDestructive: true,
      json: true,
    });

    for (const badArgs of [
      ["uxp-bridge", "--port", "99999"],
      ["uxp-bridge", "--port", "0"],
      ["uxp-bridge", "--bridge-port", "not-a-port"],
      ["uxp-bridge", "--unknown-flag"],
    ]) {
      let caught: unknown;
      try {
        parseCliCommand(badArgs);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PulseError);
      expect((caught as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }
  });

  it("documents --runtime <cep|uxp> and pulse uxp-bridge in CLI help text", () => {
    const help = getCliHelpText();
    expect(help).toContain("--runtime <cep|uxp>");
    expect(help).toContain("pulse uxp-bridge");
  });
});

describe("paths & semver & UXP bundle deployment helpers", () => {
  it("resolves uxpStagingDir and uxpBridgeSessionFile under <homeDir>/.pulse", () => {
    const home = path.resolve("tmp-uxp-home");
    const paths = resolvePulsePaths({ homeDir: home });
    expect(UXP_BUNDLE_ID).toBe("com.pulse.premiere.uxp");
    expect(paths.uxpStagingDir).toBe(path.join(home, ".pulse", "uxp"));
    expect(paths.uxpBridgeSessionFile).toBe(path.join(home, ".pulse", "uxp-bridge-session.json"));
  });

  it("compares semver strings safely while ignoring optional 4th build segment", () => {
    expect(MIN_PREMIERE_UXP_VERSION).toBe("25.6.0");
    expect(MIN_UDT_VERSION).toBe("2.2.1");
    expect(compareSemver("25.0.0.61", "25.6.0")).toBeLessThan(0);
    expect(compareSemver("25.6.0", "25.6.0")).toBe(0);
    expect(compareSemver("25.6.0.14", "25.6.0")).toBe(0);
    expect(compareSemver("25.10.1", "25.6.0")).toBeGreaterThan(0);
    expect(compareSemver("26.0.0", "25.6.0")).toBeGreaterThan(0);
    expect(() => compareSemver("invalid", "25.6.0")).toThrow(PulseError);
  });

  it("stages, inspects, dry-runs, and validates UXP bundles", async () => {
    const root = await makeTempDir("pulse-uxp-deploy-");
    const sourceDir = path.join(root, "dist-uxp");
    const stagingDir = path.join(root, "home", ".pulse", "uxp");

    await createMockUxpBundle(sourceDir);

    // Dry run does not write to disk
    const dryRes = await deployUxpBundle({ sourceDir, uxpStagingDir: stagingDir, dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.bundleId).toBe(UXP_BUNDLE_ID);
    expect(dryRes.destDir).toBe(path.join(stagingDir, UXP_BUNDLE_ID));
    expect((await inspectUxpBundle(stagingDir)).valid).toBe(false);

    // Real deploy copies all required files
    const res = await deployUxpBundle({ sourceDir, uxpStagingDir: stagingDir });
    expect(res.dryRun).toBe(false);
    expect(res.mode).toBe("copy");
    expect(res.manifest.manifestVersion).toBe(5);

    const inspected = await inspectUxpBundle(stagingDir);
    expect(inspected.valid).toBe(true);
    expect(inspected.missingFiles).toEqual([]);
    expect(inspected.manifest?.id).toBe(UXP_BUNDLE_ID);
    expect(inspected.manifest?.hostApp).toBe("premierepro");

    // Missing required file is rejected
    const missingDir = path.join(root, "missing-panel-js");
    await createMockUxpBundle(missingDir);
    await fs.unlink(path.join(missingDir, "panel.js"));
    await expect(
      deployUxpBundle({ sourceDir: missingDir, uxpStagingDir: stagingDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // Invalid manifest (wrong manifestVersion / wrong id / wrong host.app) is rejected
    const badManifestDir = path.join(root, "bad-manifest");
    await createMockUxpBundle(badManifestDir, { manifestVersion: 4 });
    await expect(
      deployUxpBundle({ sourceDir: badManifestDir, uxpStagingDir: stagingDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    const badHostDir = path.join(root, "bad-host");
    await createMockUxpBundle(badHostDir, { host: { app: "photoshop", minVersion: "25.6.0" } });
    await expect(
      deployUxpBundle({ sourceDir: badHostDir, uxpStagingDir: stagingDir }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // Symlink deploy followed by copy deploy does NOT delete source files
    const symlinkRes = await deployUxpBundle({
      sourceDir,
      uxpStagingDir: stagingDir,
      symlink: true,
    });
    expect(symlinkRes.mode).toBe("symlink");
    const copyOverSymlinkRes = await deployUxpBundle({
      sourceDir,
      uxpStagingDir: stagingDir,
      symlink: false,
    });
    expect(copyOverSymlinkRes.mode).toBe("copy");
    await expect(fs.stat(path.join(sourceDir, "panel.js"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(stagingDir, UXP_BUNDLE_ID, "panel.js"))).resolves.toBeDefined();
  });

  it("stages the real built UXP bundle from apps/pulse-premiere/uxp-plugin/dist/uxp-bundle", async () => {
    const root = await makeTempDir("pulse-uxp-real-bundle-");
    const stagingDir = path.join(root, ".pulse", "uxp");
    const repoPaths = resolvePulsePaths({ repoRoot: resolveDefaultRepoRoot() });

    const deployed = await deployUxpBundle({
      sourceDir: repoPaths.uxpSourceDir,
      uxpStagingDir: stagingDir,
    });
    expect(deployed.bundleId).toBe(UXP_BUNDLE_ID);
    expect(deployed.manifest.manifestVersion).toBe(5);
    expect(deployed.manifest.hostApp).toBe("premierepro");

    const inspected = await inspectUxpBundle(stagingDir);
    expect(inspected.valid).toBe(true);
    expect(inspected.missingFiles).toEqual([]);
  });

  it("rejects overlapping sourceDir/destDir and symlinked or non-directory uxpStagingDir", async () => {
    const root = await makeTempDir("pulse-uxp-overlap-");

    // 1. sourceDir inside destDir (destDir = <root>/stage/com.pulse.premiere.uxp)
    const stage1 = path.join(root, "stage1");
    const dest1 = path.join(stage1, UXP_BUNDLE_ID);
    const nestedSource = path.join(dest1, "nested-src");
    await createMockUxpBundle(nestedSource);
    await expect(
      deployUxpBundle({ sourceDir: nestedSource, uxpStagingDir: stage1 }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    // Source must remain intact (not wiped!)
    await expect(fs.stat(path.join(nestedSource, "panel.js"))).resolves.toBeDefined();

    // 2. destDir inside sourceDir (uxpStagingDir = <sourceDir>/sub)
    const outerSource = path.join(root, "outer-src");
    await createMockUxpBundle(outerSource);
    await expect(
      deployUxpBundle({ sourceDir: outerSource, uxpStagingDir: path.join(outerSource, "sub") }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // 3. uxpStagingDir is a regular file (non-directory)
    const validSource = path.join(root, "valid-src");
    await createMockUxpBundle(validSource);
    const fileAsStaging = path.join(root, "not-a-dir");
    await fs.writeFile(fileAsStaging, "sentinel", "utf8");
    await expect(
      deployUxpBundle({ sourceDir: validSource, uxpStagingDir: fileAsStaging }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // 4. uxpStagingDir is a symlink/junction pointing elsewhere
    const realTarget = path.join(root, "real-target");
    await fs.mkdir(realTarget, { recursive: true });
    const symlinkStaging = path.join(root, "symlink-staging");
    await fs.symlink(realTarget, symlinkStaging, process.platform === "win32" ? "junction" : "dir");
    await expect(
      deployUxpBundle({ sourceDir: validSource, uxpStagingDir: symlinkStaging }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    expect(await fs.readdir(realTarget)).toEqual([]);
  });

  it("detects Premiere version on Windows/macOS safely and detects UDT via injectable searchPaths", async () => {
    const root = await makeTempDir("pulse-uxp-detect-");

    // Windows version detection via execFileImpl — path with ASCII/Unicode curly quotes and $(...)
    const trickyWinPath =
      "C:\\Program Files\\Adobe\\O'Brien \u2018Premiere\u2019 $(calc.exe)\\Adobe Premiere Pro.exe";
    const winExec = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "25.6.0.12\r\n", stderr: "" });
    const winVer = await detectPremiereVersion(trickyWinPath, {
      platform: "win32",
      execFileImpl: winExec,
    });
    expect(winVer).toBe("25.6.0.12");
    expect(winExec).toHaveBeenCalledWith(
      "powershell.exe",
      expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]),
      expect.objectContaining({ windowsHide: true }),
    );
    const psArgs = winExec.mock.calls[0]?.[1] ?? [];
    const psCommand = psArgs[psArgs.length - 1] ?? "";
    const expectedB64 = Buffer.from(trickyWinPath, "utf8").toString("base64");
    expect(psCommand).toContain(`FromBase64String('${expectedB64}')`);
    expect(psCommand).not.toContain("$(calc.exe)");
    expect(psCommand).not.toContain("\u2018");
    expect(psCommand).not.toContain("\u2019");
    expect(psCommand).not.toContain("O'Brien");

    // Control characters in Windows path are rejected without spawning PowerShell
    const controlExec = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "25.6.0", stderr: "" });
    expect(
      await detectPremiereVersion("C:\\bad\u0000path\\Adobe Premiere Pro.exe", {
        platform: "win32",
        execFileImpl: controlExec,
      }),
    ).toBeNull();
    expect(
      await detectPremiereVersion("C:\\bad\npath\\Adobe Premiere Pro.exe", {
        platform: "win32",
        execFileImpl: controlExec,
      }),
    ).toBeNull();
    expect(controlExec).not.toHaveBeenCalled();

    // macOS plutil fallback resolves leading '-' paths to absolute paths
    const macExec = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "25.7.0\n", stderr: "" });
    const dashedMacVer = await detectPremiereVersion("-weird-bundle.app", {
      platform: "darwin",
      execFileImpl: macExec,
    });
    expect(dashedMacVer).toBe("25.7.0");
    const plutilArgs = macExec.mock.calls[0]?.[1] ?? [];
    const plistArg = plutilArgs[plutilArgs.length - 1] ?? "";
    expect(path.isAbsolute(plistArg)).toBe(true);
    expect(plistArg.startsWith("-")).toBe(false);

    // macOS Info.plist version detection
    const macBundle = path.join(root, "Adobe Premiere Pro 2025.app");
    await fs.mkdir(path.join(macBundle, "Contents"), { recursive: true });
    await fs.writeFile(
      path.join(macBundle, "Contents", "Info.plist"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<plist><dict>",
        "  <key>CFBundleShortVersionString</key>",
        "  <string>25.6.1</string>",
        "</dict></plist>",
      ].join("\n"),
      "utf8",
    );
    expect(await detectPremiereVersion(macBundle, { platform: "darwin" })).toBe("25.6.1");

    // Safe null fallback on error or unsupported platform
    expect(
      await detectPremiereVersion("C:\\missing.exe", {
        platform: "win32",
        execFileImpl: async () => {
          throw new Error("not found");
        },
      }),
    ).toBeNull();
    expect(await detectPremiereVersion("/usr/bin/premiere", { platform: "linux" })).toBeNull();

    // UDT detection
    const fakeUdt = path.join(root, "Adobe UXP Developer Tool.exe");
    await fs.writeFile(fakeUdt, "", "utf8");
    expect(await detectUxpDeveloperTool({ searchPaths: [fakeUdt] })).toEqual({
      found: true,
      path: fakeUdt,
    });
    expect(
      await detectUxpDeveloperTool({ searchPaths: [path.join(root, "nonexistent-udt")] }),
    ).toEqual({
      found: false,
      path: null,
    });
  });
});

describe("runSetup with --runtime uxp vs --runtime cep", () => {
  it("stages Premiere UXP bundle, skips Premiere CEP deploy, configures pulse-premiere MCP, and honors dryRun", async () => {
    const root = await makeTempDir("pulse-setup-uxp-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtDir = path.join(root, "cep-extensions");
    const skillsRoot = path.join(repoRoot, ".agents", "skills");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockUxpBundle(
      path.join(repoRoot, "apps", "pulse-premiere", "uxp-plugin", "dist", "uxp-bundle"),
    );
    await createMockSkillsRoot(skillsRoot);

    const execFileMock = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });

    // 1. Dry run leaves staging and projectDir untouched
    const dryRes = await runSetup({
      runtime: "uxp",
      apps: ["premiere"],
      clients: ["claude"],
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      skillsRoot,
      platform: "win32",
      nodeExecPath: "node",
      dryRun: true,
      execFileImpl: execFileMock,
    });
    expect(dryRes.runtime).toBe("uxp");
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.cepDeployments).toEqual([]);
    expect(dryRes.uxpDeployment?.dryRun).toBe(true);
    expect(await fs.readdir(fakeHomeDir)).toEqual([]);
    expect(await fs.readdir(projectDir)).toEqual([]);

    // 2. Real UXP setup stages bundle into <homeDir>/.pulse/uxp/com.pulse.premiere.uxp
    const res = await runSetup({
      runtime: "uxp",
      apps: ["premiere"],
      clients: ["claude"],
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      skillsRoot,
      platform: "win32",
      nodeExecPath: "node",
      execFileImpl: execFileMock,
    });

    expect(res.runtime).toBe("uxp");
    expect(res.cepDeployments).toEqual([]);
    expect(res.uxpDeployment).not.toBeNull();
    expect(res.uxpDeployment?.destDir).toBe(path.join(fakeHomeDir, ".pulse", "uxp", UXP_BUNDLE_ID));
    expect(execFileMock).not.toHaveBeenCalled();

    // Verify all 4 staged UXP files exist
    for (const file of ["manifest.json", "index.html", "panel.css", "panel.js"]) {
      await expect(
        fs.stat(path.join(fakeHomeDir, ".pulse", "uxp", UXP_BUNDLE_ID, file)),
      ).resolves.toBeDefined();
    }

    // Verify Premiere CEP bundle was NOT created
    await expect(fs.stat(path.join(fakeExtDir, "com.pulse.premiere"))).rejects.toThrow();

    // Verify pulse-premiere MCP config was still written in project scope
    const mcpRaw = await fs.readFile(path.join(projectDir, ".mcp.json"), "utf8");
    const mcpJson = JSON.parse(mcpRaw) as { mcpServers: Record<string, unknown> };
    expect(mcpJson.mcpServers["pulse-premiere"]).toBeDefined();
    expect(mcpJson.mcpServers["pulse-ae"]).toBeUndefined();

    // Verify formatSetupResult prints UXP guidance
    const formatted = formatSetupResult(res);
    expect(formatted).toContain(UXP_BUNDLE_ID);
    expect(formatted).toContain("25.6.0");
    expect(formatted).toContain("pulse uxp-bridge");
  });

  it("stages Premiere UXP AND deploys After Effects CEP when runtime=uxp and apps=[premiere, after-effects]", async () => {
    const root = await makeTempDir("pulse-setup-uxp-mixed-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtDir = path.join(root, "cep-extensions");
    const skillsRoot = path.join(repoRoot, ".agents", "skills");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockUxpBundle(
      path.join(repoRoot, "apps", "pulse-premiere", "uxp-plugin", "dist", "uxp-bundle"),
    );
    await createMockCepBundle(
      path.join(repoRoot, "apps", "pulse-ae", "cep-plugin", "dist", "cep"),
      "after-effects",
    );
    await createMockSkillsRoot(skillsRoot);

    const execFileMock = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });

    const res = await runSetup({
      runtime: "uxp",
      apps: ["premiere", "after-effects"],
      clients: ["claude"],
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      skillsRoot,
      platform: "win32",
      env: { LOCALAPPDATA: path.join(root, "fake-localappdata") },
      nodeExecPath: "node",
      execFileImpl: execFileMock,
    });

    expect(res.runtime).toBe("uxp");
    expect(res.uxpDeployment?.bundleId).toBe(UXP_BUNDLE_ID);
    expect(res.cepDeployments.map((d) => d.bundleId)).toEqual(["com.pulse.ae"]);
    expect(res.debugMode.applied).toBe(true);

    await expect(
      fs.stat(path.join(fakeHomeDir, ".pulse", "uxp", UXP_BUNDLE_ID, "manifest.json")),
    ).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(fakeExtDir, "com.pulse.ae", "CSXS", "manifest.xml")),
    ).resolves.toBeDefined();
    await expect(fs.stat(path.join(fakeExtDir, "com.pulse.premiere"))).rejects.toThrow();

    const mcpJson = JSON.parse(await fs.readFile(path.join(projectDir, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpJson.mcpServers["pulse-premiere"]).toBeDefined();
    expect(mcpJson.mcpServers["pulse-ae"]).toBeDefined();
  });

  it("preserves CEP 12 default behavior when runtime is cep (uxpDeployment: null)", async () => {
    const root = await makeTempDir("pulse-setup-cep-default-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtDir = path.join(root, "cep-extensions");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockCepBundle(
      path.join(repoRoot, "apps", "pulse-premiere", "cep-plugin", "dist", "cep"),
      "premiere",
    );

    const execFileMock = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });
    const res = await runSetup({
      runtime: "cep",
      apps: ["premiere"],
      clients: ["claude"],
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      skipSkills: true,
      platform: "win32",
      env: { LOCALAPPDATA: path.join(root, "fake-localappdata") },
      nodeExecPath: "node",
      execFileImpl: execFileMock,
    });

    expect(res.runtime).toBe("cep");
    expect(res.uxpDeployment).toBeNull();
    expect(res.cepDeployments.map((d) => d.bundleId)).toEqual(["com.pulse.premiere"]);
    expect(await fs.readdir(fakeHomeDir)).toEqual([]);
  });

  it("dispatches 'pulse setup --runtime uxp --apps premiere --json' via runCli", async () => {
    const root = await makeTempDir("pulse-cli-setup-uxp-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const uxpSourceDir = path.join(root, "uxp-src");
    const uxpStagingDir = path.join(fakeHomeDir, ".pulse", "uxp");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockUxpBundle(uxpSourceDir);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(
      [
        "setup",
        "--runtime",
        "uxp",
        "--apps",
        "premiere",
        "--clients",
        "claude",
        "--skip-skills",
        "--json",
        "--project-dir",
        projectDir,
      ],
      {
        stdout: (c) => stdout.push(c),
        stderr: (c) => stderr.push(c),
        homeDir: fakeHomeDir,
        uxpSourceDir,
        uxpStagingDir,
        nodeExecPath: "node",
      },
    );

    expect(exitCode).toBe(0);
    expect(stderr.join("")).toBe("");
    const parsed = JSON.parse(stdout.join("")) as {
      runtime: string;
      cepDeployments: unknown[];
      uxpDeployment: { bundleId: string; destDir: string } | null;
    };
    expect(parsed.runtime).toBe("uxp");
    expect(parsed.cepDeployments).toEqual([]);
    expect(parsed.uxpDeployment?.bundleId).toBe(UXP_BUNDLE_ID);
    expect(parsed.uxpDeployment?.destDir).toBe(path.join(uxpStagingDir, UXP_BUNDLE_ID));
  });
});

describe("runUxpBridge & pulse uxp-bridge CLI", () => {
  it("starts PulseUxpBridge, emits secret-free status, and removes uxp-bridge-session.json on AbortSignal", async () => {
    const root = await makeTempDir("pulse-uxp-bridge-cmd-");
    const sessionFilePath = path.join(root, "pulse-dir", "uxp-bridge-session.json");
    const discoveryFilePath = path.join(root, "data", "endpoints.json");
    const controller = new AbortController();

    let readyStatus: PulseUxpBridgeStatus | null = null;
    let sessionSecretWhileRunning = "";

    const returnedStatus = await runUxpBridge({
      port: 0,
      bridgePort: 0,
      sessionFilePath,
      discoveryFilePath,
      secretStore: new MemorySecretStore(),
      signal: controller.signal,
      onReady: (status) => {
        readyStatus = status;
        void (async () => {
          const session = await readUxpBridgeSession(sessionFilePath);
          sessionSecretWhileRunning = session?.secret ?? "";
          controller.abort();
        })();
      },
    });

    expect(readyStatus).not.toBeNull();
    expect(returnedStatus.panelPort).toBeGreaterThan(0);
    expect(returnedStatus.bridgePort).toBeGreaterThan(0);
    expect(returnedStatus.sessionFilePath).toBe(sessionFilePath);
    expect(sessionSecretWhileRunning.length).toBeGreaterThanOrEqual(32);

    // Status and formatted output MUST NOT contain raw bridge secret
    const output = `${JSON.stringify(returnedStatus)}\n${formatUxpBridgeStatus(returnedStatus)}`;
    expect(output).not.toContain(sessionSecretWhileRunning);

    // After AbortSignal stops bridge, session file MUST be cleaned up
    expect(await readUxpBridgeSession(sessionFilePath)).toBeNull();
  });

  it("skips onReady and stops cleanly when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const onReady = vi.fn();
    const stopMock = vi.fn().mockResolvedValue(undefined);

    await runUxpBridge({
      secretStore: new MemorySecretStore(),
      signal: controller.signal,
      onReady,
      bridgeFactory: () => ({
        start: async () => ({
          panelPort: 19421,
          bridgePort: 19423,
          sessionFilePath: "/tmp/s.json",
          uxpPanelConnected: false,
          hostVersion: null,
          connectedAgents: [],
        }),
        stop: stopMock,
        getStatus: () => ({
          panelPort: 0,
          bridgePort: 0,
          sessionFilePath: "/tmp/s.json",
          uxpPanelConnected: false,
          hostVersion: null,
          connectedAgents: [],
        }),
      }),
    });

    expect(onReady).not.toHaveBeenCalled();
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it("outputs valid secret-free JSON for 'pulse uxp-bridge --json' and exits 0 on abort", async () => {
    const root = await makeTempDir("pulse-uxp-bridge-cli-");
    const sessionFilePath = path.join(root, "pulse-dir", "uxp-bridge-session.json");
    const discoveryFilePath = path.join(root, "data", "endpoints.json");
    const controller = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runCli(
      [
        "uxp-bridge",
        "--session-file",
        sessionFilePath,
        "--discovery-file",
        discoveryFilePath,
        "--json",
      ],
      {
        stdout: (chunk) => {
          stdout.push(chunk);
          controller.abort();
        },
        stderr: (chunk) => stderr.push(chunk),
        secretStore: new MemorySecretStore(),
        uxpBridgeSignal: controller.signal,
        uxpBridgeFactory: () => ({
          start: async () => ({
            panelPort: 19421,
            bridgePort: 19423,
            sessionFilePath,
            uxpPanelConnected: false,
            hostVersion: null,
            connectedAgents: [],
          }),
          stop: async () => undefined,
          getStatus: () => ({
            panelPort: 19421,
            bridgePort: 19423,
            sessionFilePath,
            uxpPanelConnected: false,
            hostVersion: null,
            connectedAgents: [],
          }),
        }),
      },
    );

    expect(exitCode).toBe(0);
    expect(stderr.join("")).toBe("");
    const parsed = JSON.parse(stdout.join("")) as PulseUxpBridgeStatus;
    expect(parsed.panelPort).toBe(19421);
    expect(parsed.bridgePort).toBe(19423);
    expect(parsed.sessionFilePath).toBe(sessionFilePath);
  });
});

describe("runDoctor UXP diagnostics (non-blocking for CEP 12, zero secret leakage)", () => {
  it("keeps report.ok === true and exit code 0 on Premiere 25.0.0.61 without UDT, with all UXP checks warning and zero session secret leakage", async () => {
    const root = await makeTempDir("pulse-doctor-uxp-warn-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtDir = path.join(root, "extensions");
    const endpointsFile = path.join(root, "data", "endpoints.json");
    const uxpStagingDir = path.join(fakeHomeDir, ".pulse", "uxp");
    const uxpSessionFile = path.join(fakeHomeDir, ".pulse", "uxp-bridge-session.json");
    const fakePremiereExe = path.join(root, "Adobe Premiere Pro.exe");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await fs.writeFile(fakePremiereExe, "", "utf8");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");

    // Write an active uxp-bridge-session.json with a known secret to verify zero leakage
    const bridgeSecret = randomBytes(32).toString("base64url");
    await writeUxpBridgeSession(uxpSessionFile, {
      protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
      host: "127.0.0.1",
      bridgePort: 19423,
      panelPort: 19421,
      secret: bridgeSecret,
      pid: process.pid,
      updatedAt: Date.now(),
    });

    const execFileMock: ExecFileFn = async (file, args) => {
      if (file === "reg.exe" && args[0] === "query") {
        return { stdout: "    PlayerDebugMode    REG_SZ    1\r\n", stderr: "" };
      }
      if (file === "ffmpeg" || file === "ffprobe") {
        return { stdout: `${file} version 7.1\n`, stderr: "" };
      }
      throw new Error("not installed");
    };

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(["doctor", "--json", "--project-dir", projectDir], {
      stdout: (c) => stdout.push(c),
      stderr: (c) => stderr.push(c),
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      endpointsFile,
      uxpStagingDir,
      uxpSessionFile,
      udtSearchPaths: [path.join(root, "missing-udt.exe")],
      premiereVersionOverride: "25.0.0.61",
      secretStore: new MemorySecretStore(),
      platform: "win32",
      nodeVersion: "22.15.0",
      adobeSearchDirs: { premiere: [fakePremiereExe], afterEffects: [] },
      execFileImpl: execFileMock,
    });

    expect(exitCode).toBe(0);
    expect(stderr.join("")).toBe("");

    const rawJson = stdout.join("");
    expect(rawJson).not.toContain(bridgeSecret);

    const report = JSON.parse(rawJson) as {
      ok: boolean;
      checks: Array<{
        id: string;
        status: string;
        message: string;
        details?: Record<string, unknown>;
      }>;
    };
    expect(report.ok).toBe(true);

    const verCheck = report.checks.find((c) => c.id === "premiere-uxp-version");
    const udtCheck = report.checks.find((c) => c.id === "adobe-udt");
    const bundleCheck = report.checks.find((c) => c.id === "premiere-uxp-bundle");

    expect(verCheck?.status).toBe("warn");
    expect(verCheck?.message).toContain("25.0.0.61");
    expect(udtCheck?.status).toBe("warn");
    expect(bundleCheck?.status).toBe("warn");
    expect(JSON.stringify(bundleCheck)).not.toContain(bridgeSecret);
  });

  it("reports pass for all three UXP checks on Premiere 25.6.0 with UDT and staged UXP bundle", async () => {
    const root = await makeTempDir("pulse-doctor-uxp-pass-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtDir = path.join(root, "extensions");
    const endpointsFile = path.join(root, "data", "endpoints.json");
    const uxpSourceDir = path.join(root, "uxp-src");
    const uxpStagingDir = path.join(fakeHomeDir, ".pulse", "uxp");
    const uxpSessionFile = path.join(fakeHomeDir, ".pulse", "uxp-bridge-session.json");
    const fakeUdtExe = path.join(root, "Adobe UXP Developer Tool.exe");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await fs.writeFile(fakeUdtExe, "", "utf8");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");
    await createMockUxpBundle(uxpSourceDir);
    await deployUxpBundle({ sourceDir: uxpSourceDir, uxpStagingDir });

    const bridgeSecret = randomBytes(32).toString("base64url");
    await writeUxpBridgeSession(uxpSessionFile, {
      protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
      host: "127.0.0.1",
      bridgePort: 19423,
      panelPort: 19421,
      secret: bridgeSecret,
      pid: process.pid,
      updatedAt: Date.now(),
    });

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      endpointsFile,
      uxpStagingDir,
      uxpSessionFile,
      udtSearchPaths: [fakeUdtExe],
      premiereVersionOverride: "25.6.0",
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

    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.id === "premiere-uxp-version")?.status).toBe("pass");
    expect(report.checks.find((c) => c.id === "adobe-udt")?.status).toBe("pass");
    const bundleCheck = report.checks.find((c) => c.id === "premiere-uxp-bundle");
    expect(bundleCheck?.status).toBe("pass");
    expect(bundleCheck?.message).toContain("19423");

    const serialized = `${JSON.stringify(report)}\n${formatDoctorReport(report)}`;
    expect(serialized).not.toContain(bridgeSecret);
  });

  it("includes manifest validation error in premiere-uxp-bundle warning when files exist but manifest.json is invalid", async () => {
    const root = await makeTempDir("pulse-doctor-uxp-bad-manifest-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeExtDir = path.join(root, "extensions");
    const uxpStagingDir = path.join(fakeHomeDir, ".pulse", "uxp");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");
    await createMockUxpBundle(path.join(uxpStagingDir, UXP_BUNDLE_ID), { manifestVersion: 4 });

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtDir,
      endpointsFile: path.join(root, "endpoints.json"),
      uxpStagingDir,
      uxpSessionFile: path.join(fakeHomeDir, ".pulse", "uxp-bridge-session.json"),
      udtSearchPaths: [],
      premiereVersionOverride: "25.6.0",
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

    expect(report.ok).toBe(true);
    const bundleCheck = report.checks.find((c) => c.id === "premiere-uxp-bundle");
    expect(bundleCheck?.status).toBe("warn");
    expect(bundleCheck?.message).toContain("manifestVersion 5");
    expect(bundleCheck?.details?.error).toContain("manifestVersion 5");
  });
});
