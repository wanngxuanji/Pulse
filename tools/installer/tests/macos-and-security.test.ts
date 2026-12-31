import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PulseError } from "@pulse/protocol";
import { createPairingBundle } from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CSXS_MACOS_DOMAINS,
  enableMacOsCsxsDebugMode,
  stopCepHtmlEngine,
  type ExecFileFn,
} from "../src/cep-deploy.js";
import { runDoctor } from "../src/commands/doctor.js";
import { runPair } from "../src/commands/pair.js";
import { runSetup } from "../src/commands/setup.js";
import { discoverAdobeInstallPaths, resolveDefaultRepoRoot } from "../src/paths.js";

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

async function createDirLink(targetDir: string, linkPath: string): Promise<void> {
  if (process.platform === "win32") {
    await fs.symlink(targetDir, linkPath, "junction");
  } else {
    await fs.symlink(targetDir, linkPath, "dir");
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("macOS CEP deploy, debug mode, and doctor parity", () => {
  it("runSetup on darwin deploys CEP bundles into ~/Library/Application Support/Adobe/CEP/extensions and runs defaults write for CSXS.11/12", async () => {
    const root = await makeTempDir("pulse-mac-setup-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-mac-home");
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
      skillsRoot,
      platform: "darwin",
      clientId: "mac-studio-client",
      nodeExecPath: "/usr/local/bin/node",
      execFileImpl: execFileMock,
    });

    const expectedExtDir = path.join(
      fakeHomeDir,
      "Library",
      "Application Support",
      "Adobe",
      "CEP",
      "extensions",
    );

    expect(result.cepDeployments.map((d) => d.destDir)).toEqual([
      path.join(expectedExtDir, "com.pulse.premiere"),
      path.join(expectedExtDir, "com.pulse.ae"),
    ]);

    await expect(
      fs.stat(path.join(expectedExtDir, "com.pulse.premiere", "CSXS", "manifest.xml")),
    ).resolves.toBeDefined();
    await expect(
      fs.stat(path.join(expectedExtDir, "com.pulse.ae", "host", "pulse-ae-host.jsx")),
    ).resolves.toBeDefined();

    // Must invoke macOS `defaults write` with `-string 1` for CSXS.9-15 (never reg.exe)
    expect(result.debugMode.applied).toBe(true);
    expect(result.debugMode.keys).toEqual([
      "com.adobe.CSXS.9",
      "com.adobe.CSXS.10",
      "com.adobe.CSXS.11",
      "com.adobe.CSXS.12",
      "com.adobe.CSXS.13",
      "com.adobe.CSXS.14",
      "com.adobe.CSXS.15",
    ]);
    expect(CSXS_MACOS_DOMAINS).toEqual(result.debugMode.keys);
    expect(execFileMock).toHaveBeenCalledTimes(7);
    for (let i = 0; i < CSXS_MACOS_DOMAINS.length; i += 1) {
      expect(execFileMock).toHaveBeenNthCalledWith(
        i + 1,
        "defaults",
        ["write", CSXS_MACOS_DOMAINS[i], "PlayerDebugMode", "-string", "1"],
        expect.any(Object),
      );
    }
  });

  it("runDoctor on darwin checks /Applications Adobe bundles, reads defaults for CSXS.11/12, and reads Keychain index without touching secrets", async () => {
    const root = await makeTempDir("pulse-mac-doctor-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-mac-home");
    const fakeExtDir = path.join(
      fakeHomeDir,
      "Library",
      "Application Support",
      "Adobe",
      "CEP",
      "extensions",
    );
    const fakeSecretsDir = path.join(
      fakeHomeDir,
      "Library",
      "Application Support",
      "Pulse",
      "secrets",
    );

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeSecretsDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");
    await fs.writeFile(
      path.join(fakeSecretsDir, "index.json"),
      JSON.stringify({ version: 1, slots: { premiere: ["mac-claude"] } }),
      "utf8",
    );

    const execFileMock = vi.fn<ExecFileFn>().mockImplementation(async (file, args) => {
      if (file === "defaults" && args[0] === "read" && args[2] === "PlayerDebugMode") {
        return { stdout: "1\n", stderr: "" };
      }
      if (file === "ffmpeg" || file === "ffprobe") {
        return { stdout: `${file} version 7.1\n`, stderr: "" };
      }
      throw new Error("not installed");
    });

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "darwin",
      nodeVersion: "22.15.0",
      execFileImpl: execFileMock,
    });

    expect(report.ok).toBe(true);

    // Adobe checks default to /Applications/Adobe ... 2025.app paths on darwin
    const prCheck = report.checks.find((c) => c.id === "adobe-premiere");
    const aeCheck = report.checks.find((c) => c.id === "adobe-ae");
    expect(
      prCheck?.details?.path ?? (prCheck?.details?.searchedPaths as string[] | undefined)?.[0],
    ).toBe("/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app");
    expect(
      aeCheck?.details?.path ?? (aeCheck?.details?.searchedPaths as string[] | undefined)?.[0],
    ).toBe("/Applications/Adobe After Effects 2025/Adobe After Effects 2025.app");

    // CSXS debug mode must be checked via macOS `defaults read` across CSXS.9-15
    const csxsCheck = report.checks.find((c) => c.id === "csxs-debug-mode");
    expect(csxsCheck?.status).toBe("pass");
    for (const domain of CSXS_MACOS_DOMAINS) {
      expect(execFileMock).toHaveBeenCalledWith(
        "defaults",
        ["read", domain, "PlayerDebugMode"],
        expect.any(Object),
      );
    }

    // Paired clients read from Keychain index.json under fakeHomeDir without calling /usr/bin/security
    const pairedCheck = report.checks.find((c) => c.id === "paired-clients");
    expect(pairedCheck?.status).toBe("pass");
    expect(pairedCheck?.message).toContain("mac-claude");
  });

  it("runDoctor on darwin warns when CSXS PlayerDebugMode is unset and reports brew install ffmpeg hint when ffmpeg is missing", async () => {
    const root = await makeTempDir("pulse-mac-doctor-warn-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-mac-home");
    const fakeExtDir = path.join(
      fakeHomeDir,
      "Library",
      "Application Support",
      "Adobe",
      "CEP",
      "extensions",
    );

    await fs.mkdir(projectDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "darwin",
      nodeVersion: "22.15.0",
      execFileImpl: async (file, args) => {
        if (file === "defaults" && args[1] === "com.adobe.CSXS.11") {
          return { stdout: "1\n", stderr: "" };
        }
        if (file === "defaults" && args[1] === "com.adobe.CSXS.12") {
          return { stdout: "0\n", stderr: "" };
        }
        throw new Error("not found");
      },
    });

    expect(report.ok).toBe(false);
    const csxsCheck = report.checks.find((c) => c.id === "csxs-debug-mode");
    expect(csxsCheck?.status).toBe("warn");
    expect(csxsCheck?.message).toContain("com.adobe.CSXS.12");
    expect(csxsCheck?.hint).toContain("defaults write com.adobe.CSXS.12 PlayerDebugMode -string 1");
    expect(csxsCheck?.hint).not.toContain("com.adobe.CSXS.11");

    const ffmpegCheck = report.checks.find((c) => c.id === "ffmpeg");
    expect(ffmpegCheck?.status).toBe("fail");
    expect(ffmpegCheck?.hint).toContain("brew install ffmpeg");

    // When all CSXS.9-15 domains are unset, the hint lists defaults write -string 1 for all domains
    const bothMissingReport = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "darwin",
      nodeVersion: "22.15.0",
      execFileImpl: async (file) => {
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not found");
      },
    });
    const bothCsxsCheck = bothMissingReport.checks.find((c) => c.id === "csxs-debug-mode");
    expect(bothCsxsCheck?.status).toBe("warn");
    expect(bothCsxsCheck?.hint).toContain(
      "defaults write com.adobe.CSXS.11 PlayerDebugMode -string 1",
    );
    expect(bothCsxsCheck?.hint).toContain(
      "defaults write com.adobe.CSXS.12 PlayerDebugMode -string 1",
    );
  });

  it("enableMacOsCsxsDebugMode passes -string 1, detects macOS CEP12-PPRO.log signature failures, fails on non-string defaults type, discovers 2024-2026+ apps, and stops CEPHtmlEngine via pkill -x", async () => {
    const root = await makeTempDir("pulse-mac-hardening-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-mac-home");
    const fakeExtDir = path.join(
      fakeHomeDir,
      "Library",
      "Application Support",
      "Adobe",
      "CEP",
      "extensions",
    );
    const macLogDir = path.join(fakeHomeDir, "Library", "Logs", "CSXS");
    const fakeAppsDir = path.join(root, "Applications");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(macLogDir, { recursive: true });
    await fs.mkdir(
      path.join(fakeAppsDir, "Adobe Premiere Pro 2026", "Adobe Premiere Pro 2026.app"),
      {
        recursive: true,
      },
    );
    await fs.mkdir(
      path.join(fakeAppsDir, "Adobe Premiere Pro 2024", "Adobe Premiere Pro 2024.app"),
      {
        recursive: true,
      },
    );
    await fs.mkdir(
      path.join(fakeAppsDir, "Adobe After Effects 2026", "Adobe After Effects 2026.app"),
      {
        recursive: true,
      },
    );
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");

    // 1. enableMacOsCsxsDebugMode passes -string, "1" across CSXS.9-15
    const defaultsExec = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });
    const enableRes = await enableMacOsCsxsDebugMode({
      platform: "darwin",
      execFileImpl: defaultsExec,
    });
    expect(enableRes.applied).toBe(true);
    expect(defaultsExec).toHaveBeenCalledTimes(7);
    for (const domain of CSXS_MACOS_DOMAINS) {
      expect(defaultsExec).toHaveBeenCalledWith(
        "defaults",
        ["write", domain, "PlayerDebugMode", "-string", "1"],
        expect.any(Object),
      );
    }

    // 2. macOS ~/Library/Logs/CSXS/CEP12-PPRO.log signature failure + non-string defaults type
    await fs.writeFile(
      path.join(macLogDir, "CEP12-PPRO.log"),
      "2026-01-01 ERROR Signature verification failed for extension com.pulse.premiere\n",
      "utf8",
    );

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "darwin",
      nodeVersion: "22.15.0",
      execFileImpl: async (file, args) => {
        if (file === "defaults" && args[0] === "read") {
          return { stdout: "1\n", stderr: "" };
        }
        if (file === "defaults" && args[0] === "read-type" && args[1] === "com.adobe.CSXS.12") {
          return { stdout: "Type is integer\n", stderr: "" };
        }
        if (file === "defaults" && args[0] === "read-type") {
          return { stdout: "Type is string\n", stderr: "" };
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });

    expect(report.ok).toBe(false);
    const csxsCheck = report.checks.find((c) => c.id === "csxs-debug-mode");
    expect(csxsCheck?.status).toBe("fail");
    expect(csxsCheck?.hint).toContain("-string 1");

    const logCheck = report.checks.find((c) => c.id === "cep-signature-logs");
    expect(logCheck?.status).toBe("fail");
    expect(logCheck?.message).toContain("com.pulse.premiere");

    // 3. Multi-year macOS Adobe discovery (2024-2026+)
    const macApps = await discoverAdobeInstallPaths({
      platform: "darwin",
      macApplicationsDir: fakeAppsDir,
    });
    expect(macApps.premiere[0]).toBe(
      path.join(fakeAppsDir, "Adobe Premiere Pro 2026", "Adobe Premiere Pro 2026.app"),
    );
    expect(macApps.premiere).toContain(
      path.join(fakeAppsDir, "Adobe Premiere Pro 2024", "Adobe Premiere Pro 2024.app"),
    );
    expect(macApps.afterEffects[0]).toBe(
      path.join(fakeAppsDir, "Adobe After Effects 2026", "Adobe After Effects 2026.app"),
    );

    // 4. Exact-match pkill -x CEPHtmlEngine on darwin
    const pkillExec = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "", stderr: "" });
    const stopRes = await stopCepHtmlEngine({ platform: "darwin", execFileImpl: pkillExec });
    expect(stopRes).toEqual({ attempted: true, stopped: true });
    expect(pkillExec).toHaveBeenCalledWith("pkill", ["-x", "CEPHtmlEngine"], expect.any(Object));
  });

  it("runPair on unsupported platform (linux) fails fast with ERR_DEPENDENCY_MISSING without leaking secret material", async () => {
    const rawSecret = randomBytes(32);
    const bundle = await createPairingBundle({
      app: "premiere",
      clientId: "linux-test-client",
      secret: rawSecret,
    });

    let caught: unknown;
    try {
      await runPair({
        pairingKey: bundle.pairingKey,
        pin: bundle.pin,
        platform: "linux",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PulseError);
    expect((caught as PulseError).code).toBe("ERR_DEPENDENCY_MISSING");
    const serialized = `${(caught as Error).message}\n${JSON.stringify((caught as PulseError).details ?? {})}`;
    expect(serialized).not.toContain(rawSecret.toString("hex"));
    expect(serialized).not.toContain(rawSecret.toString("base64"));
    expect(serialized).not.toContain(rawSecret.toString("base64url"));
    expect(serialized).not.toContain(bundle.pairingKey);
    expect(serialized).not.toContain(bundle.pin);
  });

  it("runDoctor on linux degrades gracefully to warn for paired-clients when no native keystore exists", async () => {
    const root = await makeTempDir("pulse-linux-doctor-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-linux-home");
    const fakeExtDir = path.join(fakeHomeDir, ".adobe", "CEP", "extensions");

    await fs.mkdir(projectDir, { recursive: true });
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.premiere"), "premiere");
    await createMockCepBundle(path.join(fakeExtDir, "com.pulse.ae"), "after-effects");

    const report = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "linux",
      nodeVersion: "22.15.0",
      execFileImpl: async (file) => {
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });

    expect(report.ok).toBe(true);
    const pairedCheck = report.checks.find((c) => c.id === "paired-clients");
    expect(pairedCheck?.status).toBe("warn");
    expect(pairedCheck?.message).toMatch(/No native OS secret store/i);
  });
});

describe("pulse setup --scope project parent-symlink containment (Review Focus #5a)", () => {
  it("rejects with ERR_PERMISSION_DENIED when <projectDir>/.codex is a symlink/junction pointing outside projectDir, leaving external files untouched", async () => {
    const root = await makeTempDir("pulse-symlink-escape-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const outsideDir = path.join(root, "outside-secret-dir");
    const fakeHomeDir = path.join(root, "fake-home");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });

    const externalToml = path.join(outsideDir, "config.toml");
    const sentinelContent = 'sentinel = "do-not-touch"\n';
    await fs.writeFile(externalToml, sentinelContent, "utf8");

    // Plant escaping symlink/junction at <projectDir>/.codex -> <outsideDir>
    await createDirLink(outsideDir, path.join(projectDir, ".codex"));

    let caught: unknown;
    try {
      await runSetup({
        scope: "project",
        repoRoot,
        projectDir,
        homeDir: fakeHomeDir,
        clients: ["claude", "codex"],
        skipCep: true,
        skipSkills: true,
        nodeExecPath: "node",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PulseError);
    expect((caught as PulseError).code).toBe("ERR_PERMISSION_DENIED");

    // External target MUST remain completely untouched and have no .bak created
    expect(await fs.readFile(externalToml, "utf8")).toBe(sentinelContent);
    expect(await fs.readdir(outsideDir)).toEqual(["config.toml"]);
  });

  it("rejects with ERR_PERMISSION_DENIED when <projectDir>/.antigravity is a symlink/junction pointing outside projectDir", async () => {
    const root = await makeTempDir("pulse-symlink-ag-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const outsideDir = path.join(root, "outside-ag");
    const fakeHomeDir = path.join(root, "fake-home");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });

    const externalJson = path.join(outsideDir, "mcp.json");
    const sentinel = '{"sentinel":true}\n';
    await fs.writeFile(externalJson, sentinel, "utf8");

    await createDirLink(outsideDir, path.join(projectDir, ".antigravity"));

    let caught: unknown;
    try {
      await runSetup({
        scope: "project",
        repoRoot,
        projectDir,
        homeDir: fakeHomeDir,
        clients: ["antigravity"],
        skipCep: true,
        skipSkills: true,
        nodeExecPath: "node",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PulseError);
    expect((caught as PulseError).code).toBe("ERR_PERMISSION_DENIED");
    expect(await fs.readFile(externalJson, "utf8")).toBe(sentinel);
    expect(await fs.readdir(outsideDir)).toEqual(["mcp.json"]);
  });
});

describe("macOS dev-deploy-mac.sh scripts", () => {
  it("ship POSIX bash scripts with LF line endings and required flags for both Premiere Pro and After Effects", async () => {
    const repoRoot = resolveDefaultRepoRoot();
    const scripts = [
      {
        file: path.join(repoRoot, "apps", "pulse-premiere", "scripts", "dev-deploy-mac.sh"),
        bundleId: "com.pulse.premiere",
      },
      {
        file: path.join(repoRoot, "apps", "pulse-ae", "scripts", "dev-deploy-mac.sh"),
        bundleId: "com.pulse.ae",
      },
    ];

    for (const item of scripts) {
      const content = await fs.readFile(item.file, "utf8");
      expect(content.startsWith("#!/usr/bin/env bash\n")).toBe(true);
      expect(content).not.toContain("\r");
      expect(content).toContain("set -euo pipefail");
      expect(content).toContain("--symlink");
      expect(content).toContain("--enable-debug-mode");
      expect(content).toContain("--skip-build");
      expect(content).toContain("Library/Application Support/Adobe/CEP/extensions");
      expect(content).toContain(item.bundleId);
      expect(content).toContain("defaults write com.adobe.CSXS.11 PlayerDebugMode 1");
      expect(content).toContain("defaults write com.adobe.CSXS.12 PlayerDebugMode 1");
    }
  });
});
