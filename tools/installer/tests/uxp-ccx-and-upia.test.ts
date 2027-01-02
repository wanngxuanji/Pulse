import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PulseError } from "@pulse/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UPIA_SEARCH_PATHS,
  detectUpiaBinary,
  installUxpCcxWithUpia,
  type ExecFileFn,
} from "../src/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PACKER_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "build-uxp-ccx.mjs");
const REAL_UXP_BUNDLE_DIR = path.join(
  REPO_ROOT,
  "apps",
  "pulse-premiere",
  "uxp-plugin",
  "dist",
  "uxp-bundle",
);

interface ZipEntryInput {
  name: string;
  data: Buffer | Uint8Array;
  mode?: number;
}

interface VerifiedZipEntry {
  name: string;
  uncompressedSize: number;
  crc32: number;
  mode: number;
  compressionMethod: number;
}

interface VerifyZipResult {
  entryCount: number;
  entries: VerifiedZipEntry[];
}

interface BuildUxpCcxResult {
  outputCcxPath: string;
  sha256: string;
  byteLength: number;
  entryCount: number;
  entries: string[];
  manifest: {
    id: string;
    version: string;
    name: string;
  };
}

interface BuildUxpCcxModule {
  FIXED_DOS_TIME: number;
  FIXED_DOS_DATE: number;
  REQUIRED_UXP_FILES: readonly string[];
  computeCrc32: (buffer: Uint8Array) => number;
  createDeterministicZip: (entries: ZipEntryInput[]) => Buffer;
  verifyZipArchive: (zipBuffer: Buffer) => VerifyZipResult;
  buildUxpCcx: (options: {
    sourceDir: string;
    outputCcxPath: string;
  }) => Promise<BuildUxpCcxResult>;
  main: (argv?: string[]) => Promise<number>;
}

async function loadPacker(): Promise<BuildUxpCcxModule> {
  return (await import(pathToFileURL(PACKER_SCRIPT_PATH).href)) as BuildUxpCcxModule;
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function createSymlinkOrJunction(
  target: string,
  linkPath: string,
  type: "file" | "dir",
): Promise<boolean> {
  try {
    await fs.symlink(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === "win32" && getErrorCode(err) === "EPERM") {
      if (type === "dir") {
        await fs.symlink(target, linkPath, "junction");
        return true;
      }
      return false;
    }
    throw err;
  }
}

async function createMockUxpBundle(
  bundleDir: string,
  options: {
    reverseWriteOrder?: boolean;
    manifestOverride?: Record<string, unknown> | string;
    includeAssets?: boolean;
    timestamp?: Date;
  } = {},
): Promise<void> {
  await fs.mkdir(bundleDir, { recursive: true });
  const manifestContent =
    typeof options.manifestOverride === "string"
      ? options.manifestOverride
      : JSON.stringify(
          {
            manifestVersion: 5,
            id: "com.pulse.premiere.uxp",
            name: "Pulse — Premiere Pro (UXP)",
            version: "1.5.0",
            main: "index.html",
            host: {
              app: "premierepro",
              minVersion: "25.6.0",
            },
            ...(options.manifestOverride ?? {}),
          },
          null,
          2,
        );

  const files: Array<{ rel: string; content: string }> = [
    { rel: "manifest.json", content: manifestContent },
    { rel: "index.html", content: "<!doctype html><html><body>Pulse UXP</body></html>\n" },
    { rel: "panel.css", content: "body { background: #101216; color: #f5f7fa; }\n" },
    {
      rel: "panel.js",
      content: `// Deterministic UXP panel\n${"console.log('pulse');\n".repeat(40)}`,
    },
  ];

  if (options.includeAssets) {
    files.push(
      { rel: "assets/icon.svg", content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n' },
      { rel: "scripts/helper.sh", content: "#!/usr/bin/env sh\necho pulse\n" },
      { rel: "assets/empty.txt", content: "" },
    );
  }

  const ordered = options.reverseWriteOrder ? [...files].reverse() : files;
  for (const file of ordered) {
    const absPath = path.join(bundleDir, ...file.rel.split("/"));
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, file.content, "utf8");
    if (options.timestamp) {
      await fs.utimes(absPath, options.timestamp, options.timestamp);
    }
  }
}

function runPackerCli(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [PACKER_SCRIPT_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const execErr = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: typeof execErr.status === "number" ? execErr.status : 1,
      stdout: execErr.stdout ?? "",
      stderr: execErr.stderr ?? "",
    };
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("scripts/build-uxp-ccx.mjs deterministic ZIP and .ccx packer", () => {
  it("computes standard IEEE 802.3 CRC-32 values", async () => {
    const packer = await loadPacker();
    expect(packer.FIXED_DOS_TIME).toBe(0x0000);
    expect(packer.FIXED_DOS_DATE).toBe(0x0021);
    expect(packer.REQUIRED_UXP_FILES).toEqual([
      "manifest.json",
      "index.html",
      "panel.css",
      "panel.js",
    ]);

    expect(packer.computeCrc32(Buffer.from("123456789", "utf8"))).toBe(0xcbf43926);
    expect(packer.computeCrc32(Buffer.alloc(0))).toBe(0x00000000);
  });

  it("creates deterministic ZIPs with lexical sorting, fixed DOS timestamps, normalized POSIX modes, and CRC-32 verification", async () => {
    const packer = await loadPacker();
    const inputEntries: ZipEntryInput[] = [
      { name: "z-file.txt", data: Buffer.from("repeated ".repeat(50), "utf8"), mode: 0o600 },
      { name: "bin/run.sh", data: Buffer.from("#!/bin/sh\necho hi\n", "utf8"), mode: 0o777 },
      { name: "a-empty.txt", data: Buffer.alloc(0) },
      { name: "b-tiny.bin", data: Buffer.from([1, 2, 3, 4]) },
    ];
    const originalNamesOrder = inputEntries.map((entry) => entry.name);

    const zipBuffer = packer.createDeterministicZip(inputEntries);

    // Caller's input array must not be mutated.
    expect(inputEntries.map((entry) => entry.name)).toEqual(originalNamesOrder);

    const verified = packer.verifyZipArchive(zipBuffer);
    expect(verified.entryCount).toBe(4);
    expect(verified.entries.map((entry) => entry.name)).toEqual([
      "a-empty.txt",
      "b-tiny.bin",
      "bin/run.sh",
      "z-file.txt",
    ]);

    // Check normalized POSIX modes (only 0o644 or 0o755) and compression methods.
    const byName = new Map(verified.entries.map((entry) => [entry.name, entry]));
    expect(byName.get("a-empty.txt")?.mode).toBe(0o644);
    expect(byName.get("a-empty.txt")?.compressionMethod).toBe(0);
    expect(byName.get("b-tiny.bin")?.mode).toBe(0o644);
    expect(byName.get("b-tiny.bin")?.compressionMethod).toBe(0);
    expect(byName.get("bin/run.sh")?.mode).toBe(0o755);
    expect(byName.get("z-file.txt")?.mode).toBe(0o644);
    expect(byName.get("z-file.txt")?.compressionMethod).toBe(8);

    // Inspect raw LFH and CD headers for fixed DOS time/date, UTF-8 flag, and UNIX versionMadeBy.
    const eocdOffset = zipBuffer.length - 22;
    expect(zipBuffer.readUInt32LE(eocdOffset)).toBe(0x06054b50);
    const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
    let cdCursor = cdOffset;
    for (let i = 0; i < 4; i += 1) {
      expect(zipBuffer.readUInt32LE(cdCursor)).toBe(0x02014b50);
      expect(zipBuffer.readUInt16LE(cdCursor + 4)).toBe((3 << 8) | 20);
      expect(zipBuffer.readUInt16LE(cdCursor + 6)).toBe(20);
      expect(zipBuffer.readUInt16LE(cdCursor + 8)).toBe(0x0800);
      expect(zipBuffer.readUInt16LE(cdCursor + 12)).toBe(packer.FIXED_DOS_TIME);
      expect(zipBuffer.readUInt16LE(cdCursor + 14)).toBe(packer.FIXED_DOS_DATE);

      const lfhOffset = zipBuffer.readUInt32LE(cdCursor + 42);
      expect(zipBuffer.readUInt32LE(lfhOffset)).toBe(0x04034b50);
      expect(zipBuffer.readUInt16LE(lfhOffset + 6)).toBe(0x0800);
      expect(zipBuffer.readUInt16LE(lfhOffset + 10)).toBe(packer.FIXED_DOS_TIME);
      expect(zipBuffer.readUInt16LE(lfhOffset + 12)).toBe(packer.FIXED_DOS_DATE);

      const nameLen = zipBuffer.readUInt16LE(cdCursor + 28);
      const extraLen = zipBuffer.readUInt16LE(cdCursor + 30);
      const commentLen = zipBuffer.readUInt16LE(cdCursor + 32);
      cdCursor += 46 + nameLen + extraLen + commentLen;
    }

    // 1-byte flip in stored payload must fail CRC-32 self-check.
    const storedTampered = Buffer.from(zipBuffer);
    const tinyIndex = storedTampered.indexOf(Buffer.from([1, 2, 3, 4]));
    expect(tinyIndex).toBeGreaterThan(0);
    storedTampered[tinyIndex] = storedTampered[tinyIndex]! ^ 0xff;
    expect(() => packer.verifyZipArchive(storedTampered)).toThrow(/CRC-32|mismatch/i);

    // 1-byte flip in deflated payload must fail decompression or CRC-32 self-check.
    const deflatedTampered = Buffer.from(zipBuffer);
    // Flip a byte inside the compressed stream of the last entry (before cdOffset).
    deflatedTampered[cdOffset - 2] = deflatedTampered[cdOffset - 2]! ^ 0x01;
    expect(() => packer.verifyZipArchive(deflatedTampered)).toThrow();

    // Empty archive round-trips cleanly; truncated buffer fails closed.
    const emptyZip = packer.createDeterministicZip([]);
    expect(packer.verifyZipArchive(emptyZip)).toEqual({ entryCount: 0, entries: [] });
    expect(() => packer.verifyZipArchive(emptyZip.subarray(0, 10))).toThrow(/truncated/i);
  });

  it("rejects unsafe or duplicate entry names in createDeterministicZip", async () => {
    const packer = await loadPacker();
    const invalidNames = [
      "",
      "/abs/path.txt",
      "../escape.txt",
      "dir/../escape.txt",
      "dir\\windows.txt",
      "nul\0byte.txt",
      "C:drive.txt",
    ];
    for (const badName of invalidNames) {
      expect(() =>
        packer.createDeterministicZip([{ name: badName, data: Buffer.from("x") }]),
      ).toThrow();
    }

    expect(() =>
      packer.createDeterministicZip([
        { name: "dup.txt", data: Buffer.from("a") },
        { name: "dup.txt", data: Buffer.from("b") },
      ]),
    ).toThrow(/duplicate/i);
  });

  it("produces bit-for-bit identical .ccx archives across different file mtimes and creation orders", async () => {
    const packer = await loadPacker();
    const root = await makeTempDir("pulse-ccx-repro-");
    const bundleA = path.join(root, "bundle-a");
    const bundleB = path.join(root, "bundle-b");
    const ccxA = path.join(root, "out-a", "pulse.ccx");
    const ccxB = path.join(root, "out-b", "pulse.ccx");

    await createMockUxpBundle(bundleA, {
      reverseWriteOrder: false,
      includeAssets: true,
      timestamp: new Date("2022-03-14T09:15:00.000Z"),
    });
    await createMockUxpBundle(bundleB, {
      reverseWriteOrder: true,
      includeAssets: true,
      timestamp: new Date("2026-11-28T21:45:33.000Z"),
    });

    const resultA = await packer.buildUxpCcx({ sourceDir: bundleA, outputCcxPath: ccxA });
    const resultB = await packer.buildUxpCcx({ sourceDir: bundleB, outputCcxPath: ccxB });

    const bytesA = await fs.readFile(ccxA);
    const bytesB = await fs.readFile(ccxB);

    expect(bytesA.equals(bytesB)).toBe(true);
    expect(resultA.sha256).toBe(resultB.sha256);
    expect(resultA.sha256).toBe(sha256Hex(bytesA));
    expect(resultA.byteLength).toBe(bytesA.length);
    expect(resultA.entryCount).toBe(7);
    expect(resultA.entries).toEqual([
      "assets/empty.txt",
      "assets/icon.svg",
      "index.html",
      "manifest.json",
      "panel.css",
      "panel.js",
      "scripts/helper.sh",
    ]);
    expect(resultA.manifest).toEqual({
      id: "com.pulse.premiere.uxp",
      version: "1.5.0",
      name: "Pulse — Premiere Pro (UXP)",
    });

    const verified = packer.verifyZipArchive(bytesA);
    const helperEntry = verified.entries.find((e) => e.name === "scripts/helper.sh");
    const panelEntry = verified.entries.find((e) => e.name === "panel.js");
    expect(helperEntry?.mode).toBe(0o755);
    expect(panelEntry?.mode).toBe(0o644);
  });

  it("rejects symbolic links and junctions fail-closed when packing .ccx", async () => {
    const packer = await loadPacker();
    const root = await makeTempDir("pulse-ccx-symlink-");
    const outsideDir = path.join(root, "outside-dir");
    const outsideFile = path.join(root, "outside.txt");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "secret", "utf8");
    await fs.writeFile(outsideFile, "secret", "utf8");

    // 1. Directory symlink / Windows junction inside bundle
    const bundleWithDirLink = path.join(root, "bundle-dir-link");
    await createMockUxpBundle(bundleWithDirLink);
    const dirLinkCreated = await createSymlinkOrJunction(
      outsideDir,
      path.join(bundleWithDirLink, "linked-dir"),
      "dir",
    );
    expect(dirLinkCreated).toBe(true);
    await expect(
      packer.buildUxpCcx({
        sourceDir: bundleWithDirLink,
        outputCcxPath: path.join(root, "dir-link.ccx"),
      }),
    ).rejects.toThrow(/symlink/i);

    // 2. File symlink inside bundle (when OS permits creating file symlinks)
    const bundleWithFileLink = path.join(root, "bundle-file-link");
    await createMockUxpBundle(bundleWithFileLink);
    const fileLinkCreated = await createSymlinkOrJunction(
      outsideFile,
      path.join(bundleWithFileLink, "linked-file.txt"),
      "file",
    );
    if (fileLinkCreated) {
      await expect(
        packer.buildUxpCcx({
          sourceDir: bundleWithFileLink,
          outputCcxPath: path.join(root, "file-link.ccx"),
        }),
      ).rejects.toThrow(/symlink/i);
    }
  });

  it("fails closed when required UXP files are missing or manifest.json is invalid", async () => {
    const packer = await loadPacker();
    const root = await makeTempDir("pulse-ccx-invalid-");

    // Missing panel.js
    const missingPanelDir = path.join(root, "missing-panel");
    await createMockUxpBundle(missingPanelDir);
    await fs.unlink(path.join(missingPanelDir, "panel.js"));
    await expect(
      packer.buildUxpCcx({
        sourceDir: missingPanelDir,
        outputCcxPath: path.join(root, "missing.ccx"),
      }),
    ).rejects.toThrow(/panel\.js/i);

    // Invalid manifestVersion
    const badVersionDir = path.join(root, "bad-manifest-version");
    await createMockUxpBundle(badVersionDir, { manifestOverride: { manifestVersion: 4 } });
    await expect(
      packer.buildUxpCcx({
        sourceDir: badVersionDir,
        outputCcxPath: path.join(root, "bad-version.ccx"),
      }),
    ).rejects.toThrow(/manifestVersion/i);

    // Malformed JSON
    const malformedDir = path.join(root, "malformed-manifest");
    await createMockUxpBundle(malformedDir, { manifestOverride: "{not-json" });
    await expect(
      packer.buildUxpCcx({
        sourceDir: malformedDir,
        outputCcxPath: path.join(root, "malformed.ccx"),
      }),
    ).rejects.toThrow(/manifest\.json/i);

    // Non-.ccx output path
    const validDir = path.join(root, "valid-bundle");
    await createMockUxpBundle(validDir);
    await expect(
      packer.buildUxpCcx({
        sourceDir: validDir,
        outputCcxPath: path.join(root, "output.zip"),
      }),
    ).rejects.toThrow(/\.ccx/i);

    // Output path inside sourceDir
    await expect(
      packer.buildUxpCcx({
        sourceDir: validDir,
        outputCcxPath: path.join(validDir, "nested.ccx"),
      }),
    ).rejects.toThrow(/must not be inside/i);

    // Empty manifest id / version
    const emptyIdDir = path.join(root, "empty-id");
    await createMockUxpBundle(emptyIdDir, { manifestOverride: { id: "   " } });
    await expect(
      packer.buildUxpCcx({
        sourceDir: emptyIdDir,
        outputCcxPath: path.join(root, "empty-id.ccx"),
      }),
    ).rejects.toThrow(/'id'/i);
  });

  it("packs the real built UXP bundle when apps/pulse-premiere/uxp-plugin/dist/uxp-bundle exists", async () => {
    const packer = await loadPacker();
    let hasRealBundle = false;
    try {
      const info = await fs.stat(REAL_UXP_BUNDLE_DIR);
      hasRealBundle = info.isDirectory();
    } catch {
      hasRealBundle = false;
    }

    const root = await makeTempDir("pulse-ccx-real-");
    const sourceDir = hasRealBundle ? REAL_UXP_BUNDLE_DIR : path.join(root, "fixture-bundle");
    if (!hasRealBundle) {
      await createMockUxpBundle(sourceDir);
    }

    const outputCcxPath = path.join(root, "pulse-premiere.ccx");
    const result = await packer.buildUxpCcx({ sourceDir, outputCcxPath });
    expect(result.manifest.id).toBe("com.pulse.premiere.uxp");
    expect(result.entries).toEqual(
      expect.arrayContaining(["manifest.json", "index.html", "panel.css", "panel.js"]),
    );

    const bytes = await fs.readFile(outputCcxPath);
    const verified = packer.verifyZipArchive(bytes);
    expect(verified.entryCount).toBe(result.entryCount);
  });

  it("handles CLI invocations with exit codes 0, 1, and 2", async () => {
    const root = await makeTempDir("pulse-ccx-cli-");
    const validBundle = path.join(root, "valid");
    const brokenBundle = path.join(root, "broken");
    const outCcx = path.join(root, "out", "pulse.ccx");

    await createMockUxpBundle(validBundle);
    await createMockUxpBundle(brokenBundle);
    await fs.unlink(path.join(brokenBundle, "index.html"));

    // Exit 0 on success with --json
    const okRun = runPackerCli(["--source", validBundle, "--out", outCcx, "--json"]);
    expect(okRun.status).toBe(0);
    const parsed = JSON.parse(okRun.stdout) as BuildUxpCcxResult;
    expect(parsed.outputCcxPath).toBe(path.resolve(outCcx));
    expect(parsed.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.entryCount).toBe(4);

    // Exit 1 on build/validation failure
    const buildFailRun = runPackerCli([
      "--source",
      brokenBundle,
      "--out",
      path.join(root, "broken.ccx"),
      "--json",
    ]);
    expect(buildFailRun.status).toBe(1);

    // Exit 2 on invalid CLI args
    const usageFailRun = runPackerCli(["--source", validBundle]);
    expect(usageFailRun.status).toBe(2);

    const unknownFlagRun = runPackerCli(["--unknown-flag"]);
    expect(unknownFlagRun.status).toBe(2);
  });
});

describe("zero-UDT UnifiedPluginInstallerAgent (UPIA) discovery and installer", () => {
  it("exports canonical Windows and macOS UPIA search paths", () => {
    expect(DEFAULT_UPIA_SEARCH_PATHS.win32).toEqual([
      "%ProgramFiles%\\Common Files\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
      "%ProgramFiles(x86)%\\Common Files\\Adobe\\Adobe Desktop Common\\RemoteComponents\\UPI\\UnifiedPluginInstallerAgent\\UnifiedPluginInstallerAgent.exe",
    ]);
    expect(DEFAULT_UPIA_SEARCH_PATHS.darwin).toEqual([
      "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent",
    ]);
  });

  it("detects UPIA binary via searchPaths or Windows env and skips directories", async () => {
    const root = await makeTempDir("pulse-upia-detect-");
    const fakeDir = path.join(root, "not-a-file");
    const fakeUpia = path.join(root, "UnifiedPluginInstallerAgent.exe");
    await fs.mkdir(fakeDir, { recursive: true });
    await fs.writeFile(fakeUpia, "fake-binary", "utf8");

    const found = await detectUpiaBinary({
      searchPaths: [fakeDir, path.join(root, "missing.exe"), fakeUpia],
    });
    expect(found).toEqual({ found: true, path: fakeUpia });

    const missing = await detectUpiaBinary({
      searchPaths: [fakeDir, path.join(root, "missing.exe")],
    });
    expect(missing).toEqual({ found: false, path: null });

    // Verify Windows env expansion (%ProgramFiles%)
    const pfRoot = path.join(root, "ProgramFiles");
    const expectedWinUpia = path.join(
      pfRoot,
      "Common Files",
      "Adobe",
      "Adobe Desktop Common",
      "RemoteComponents",
      "UPI",
      "UnifiedPluginInstallerAgent",
      "UnifiedPluginInstallerAgent.exe",
    );
    await fs.mkdir(path.dirname(expectedWinUpia), { recursive: true });
    await fs.writeFile(expectedWinUpia, "fake-upia", "utf8");

    const envFound = await detectUpiaBinary({
      platform: "win32",
      env: { ProgramFiles: pfRoot, "ProgramFiles(x86)": path.join(root, "missing-x86") },
    });
    expect(envFound).toEqual({ found: true, path: expectedWinUpia });

    // Verify %ProgramFiles(x86)% fallback when %ProgramFiles% does not contain UPIA
    const x86Found = await detectUpiaBinary({
      platform: "win32",
      env: { ProgramFiles: path.join(root, "missing-pf"), "ProgramFiles(x86)": pfRoot },
    });
    expect(x86Found).toEqual({ found: true, path: expectedWinUpia });
  });

  it("installs a .ccx via UPIA passing space-separated ['--install', resolvedCcxPath] and supports dryRun", async () => {
    const root = await makeTempDir("pulse-upia-install-");
    const ccxPath = path.join(root, "pulse-premiere.ccx");
    const upiaPath = path.join(root, "UnifiedPluginInstallerAgent.exe");
    await fs.writeFile(ccxPath, "fake-ccx", "utf8");
    await fs.writeFile(upiaPath, "fake-upia", "utf8");

    const execMock = vi.fn<ExecFileFn>(async () => ({
      stdout: "Plugin installed successfully",
      stderr: "",
    }));

    // dryRun validates inputs & UPIA presence without spawning
    const dryResult = await installUxpCcxWithUpia({
      ccxPath,
      searchPaths: [upiaPath],
      dryRun: true,
      execFileImpl: execMock,
    });
    expect(execMock).not.toHaveBeenCalled();
    expect(dryResult).toEqual({
      installed: false,
      dryRun: true,
      ccxPath: path.resolve(ccxPath),
      upiaPath,
      args: ["--install", path.resolve(ccxPath)],
      stdout: "",
      stderr: "",
    });

    // Real execution passes exact space-separated ["--install", resolvedCcxPath]
    const result = await installUxpCcxWithUpia({
      ccxPath,
      upiaPath,
      execFileImpl: execMock,
    });
    expect(execMock).toHaveBeenCalledTimes(1);
    const [calledFile, calledArgs] = execMock.mock.calls[0]!;
    expect(calledFile).toBe(path.resolve(upiaPath));
    expect(calledArgs).toEqual(["--install", path.resolve(ccxPath)]);
    expect(calledArgs.some((arg) => arg.startsWith("--install="))).toBe(false);
    expect(result).toEqual({
      installed: true,
      dryRun: false,
      ccxPath: path.resolve(ccxPath),
      upiaPath: path.resolve(upiaPath),
      args: ["--install", path.resolve(ccxPath)],
      stdout: "Plugin installed successfully",
      stderr: "",
    });
  });

  it("rejects missing, non-.ccx, symlinked .ccx files and throws ERR_DEPENDENCY_MISSING when UPIA is absent", async () => {
    const root = await makeTempDir("pulse-upia-errors-");
    const validCcx = path.join(root, "valid.ccx");
    const wrongExt = path.join(root, "valid.zip");
    const dirAsCcx = path.join(root, "folder.ccx");
    const upiaPath = path.join(root, "UnifiedPluginInstallerAgent.exe");
    await fs.writeFile(validCcx, "fake-ccx", "utf8");
    await fs.writeFile(wrongExt, "fake-zip", "utf8");
    await fs.mkdir(dirAsCcx, { recursive: true });
    await fs.writeFile(upiaPath, "fake-upia", "utf8");

    // Non-.ccx extension
    await expect(installUxpCcxWithUpia({ ccxPath: wrongExt, upiaPath })).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });

    // NUL byte
    await expect(
      installUxpCcxWithUpia({ ccxPath: `${validCcx}\0.ccx`, upiaPath }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // Missing .ccx
    await expect(
      installUxpCcxWithUpia({ ccxPath: path.join(root, "does-not-exist.ccx"), upiaPath }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // Directory with .ccx suffix
    await expect(installUxpCcxWithUpia({ ccxPath: dirAsCcx, upiaPath })).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });

    // Symlinked .ccx (junction fallback on Windows EPERM)
    const dirLinkCcx = path.join(root, "linked-dir.ccx");
    const dirLinkOk = await createSymlinkOrJunction(dirAsCcx, dirLinkCcx, "dir");
    expect(dirLinkOk).toBe(true);
    await expect(installUxpCcxWithUpia({ ccxPath: dirLinkCcx, upiaPath })).rejects.toThrow(
      /symlink/i,
    );

    const fileLinkCcx = path.join(root, "linked-file.ccx");
    const fileLinkOk = await createSymlinkOrJunction(validCcx, fileLinkCcx, "file");
    if (fileLinkOk) {
      await expect(installUxpCcxWithUpia({ ccxPath: fileLinkCcx, upiaPath })).rejects.toThrow(
        /symlink/i,
      );
    }

    // Missing UPIA binary -> ERR_DEPENDENCY_MISSING with Creative Cloud hint
    try {
      await installUxpCcxWithUpia({
        ccxPath: validCcx,
        searchPaths: [path.join(root, "missing-upia.exe")],
      });
      expect.unreachable("Expected ERR_DEPENDENCY_MISSING");
    } catch (err) {
      expect(err).toBeInstanceOf(PulseError);
      expect((err as PulseError).code).toBe("ERR_DEPENDENCY_MISSING");
      expect((err as PulseError).message).toMatch(/Creative Cloud/i);
    }

    // Explicit missing upiaPath -> ERR_DEPENDENCY_MISSING
    await expect(
      installUxpCcxWithUpia({
        ccxPath: validCcx,
        upiaPath: path.join(root, "nonexistent-upia.exe"),
      }),
    ).rejects.toMatchObject({ code: "ERR_DEPENDENCY_MISSING" });

    // UPIA subprocess failure -> ERR_HOST_EXECUTION
    const failingExec: ExecFileFn = async () => {
      throw new Error("exit code 160");
    };
    await expect(
      installUxpCcxWithUpia({
        ccxPath: validCcx,
        upiaPath,
        execFileImpl: failingExec,
      }),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });
  });
});
