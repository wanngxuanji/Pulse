import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UXP_PACKER_PATH = path.join(REPO_ROOT, "scripts", "build-uxp-ccx.mjs");
const RELEASE_PACKER_PATH = path.join(REPO_ROOT, "scripts", "package-release-artifacts.mjs");
const SMOKE_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "smoke-consumer.mjs");
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "release.yml");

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

interface UxpPackerModule {
  verifyZipArchive: (zipBuffer: Buffer) => VerifyZipResult;
}

interface PackagedArtifactRecord {
  filename: string;
  path: string;
  kind: "cep-zip" | "cep-zxp" | "uxp-ccx" | "mcpb";
  sha256: string;
  byteLength: number;
  entryCount?: number;
  signed?: boolean;
}

interface PackageReleaseResult {
  version: string;
  outputDir: string;
  sha256SumsPath: string;
  sha256SumsText: string;
  artifacts: PackagedArtifactRecord[];
}

interface ReleasePackerModule {
  packageReleaseArtifacts: (options: {
    repoRoot?: string;
    outputDir: string;
    version?: string;
    cepPremiereDir?: string;
    cepAeDir?: string;
    uxpPremiereDir?: string;
    aeMcpDistDir?: string;
    premiereMcpDistDir?: string;
    signedZxpPaths?: { premiere?: string; ae?: string };
  }) => Promise<PackageReleaseResult>;
  main: (argv?: string[]) => Promise<number>;
}

interface TarballInspectionResult {
  ok: boolean;
  tgzPath: string;
  byteLength: number;
  entryCount: number;
  entries: string[];
  missingRequired: string[];
  forbiddenEntries: string[];
}

interface ServerSmokeResult {
  server: "ae" | "premiere";
  toolCount: number;
  expectedToolCount: number;
  requiredToolsPresent: boolean;
  missingTools: string[];
  toolNames: string[];
}

interface McpbSmokeResult extends ServerSmokeResult {
  mcpbPath: string;
  entryPoint: string;
  extractDirCleaned: boolean;
}

interface ConsumerSmokeResult {
  ok: boolean;
  skipPack: boolean;
  packedTarballs: TarballInspectionResult[];
  mcpServers: {
    ae: ServerSmokeResult;
    premiere: ServerSmokeResult;
  };
  mcpbBundles: {
    ae: McpbSmokeResult;
    premiere: McpbSmokeResult;
  };
  tempDirCleaned: boolean;
}

interface SmokeConsumerModule {
  parseTarEntryNames: (tarBuffer: Buffer) => string[];
  inspectPackedTarball: (
    tgzPath: string,
    options?: { requiredEntries?: string[] },
  ) => Promise<TarballInspectionResult>;
  smokeStandaloneMcpbBundle: (options: {
    server: "ae" | "premiere";
    mcpbPath: string;
    expectedToolCount: number;
    requiredTools: readonly string[];
    isolatedDiscoveryFile?: string;
    timeoutMs?: number;
    repoRoot?: string;
  }) => Promise<McpbSmokeResult>;
  runConsumerSmokeTest: (options?: {
    repoRoot?: string;
    skipPack?: boolean;
    mcpbDir?: string;
    timeoutMs?: number;
  }) => Promise<ConsumerSmokeResult>;
  main: (argv?: string[]) => Promise<number>;
}

async function loadUxpPacker(): Promise<UxpPackerModule> {
  return (await import(pathToFileURL(UXP_PACKER_PATH).href)) as UxpPackerModule;
}

async function loadReleasePacker(): Promise<ReleasePackerModule> {
  return (await import(pathToFileURL(RELEASE_PACKER_PATH).href)) as ReleasePackerModule;
}

async function loadSmokeConsumer(): Promise<SmokeConsumerModule> {
  return (await import(pathToFileURL(SMOKE_SCRIPT_PATH).href)) as SmokeConsumerModule;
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

function buildPaxRecord(keyword: string, value: string): Buffer {
  const body = Buffer.from(` ${keyword}=${value}\n`, "utf8");
  let len = body.length + 1;
  while (Buffer.byteLength(String(len), "ascii") + body.length !== len) {
    len = Buffer.byteLength(String(len), "ascii") + body.length;
  }
  return Buffer.concat([Buffer.from(String(len), "ascii"), body]);
}

function buildTarHeaderBlock(name: string, size: number, typeFlag: string, prefix = ""): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix.length > 0) {
    header.write(prefix, 345, 155, "utf8");
  }

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i] ?? 0;
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/**
 * Builds a minimal valid POSIX USTAR `.tar.gz` buffer in pure Node for testing
 * tarball hygiene verification without external tar libraries.
 */
function buildSyntheticTgz(
  entries: Array<{
    name: string;
    content: string;
    paxRecords?: Array<{ keyword: string; value: string }>;
  }>,
): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    if (entry.paxRecords && entry.paxRecords.length > 0) {
      const paxPayload = Buffer.concat(
        entry.paxRecords.map((rec) => buildPaxRecord(rec.keyword, rec.value)),
      );
      blocks.push(buildTarHeaderBlock("PaxHeaders.0/entry", paxPayload.length, "x"));
      blocks.push(paxPayload);
      const paxRem = paxPayload.length % 512;
      if (paxRem !== 0) {
        blocks.push(Buffer.alloc(512 - paxRem, 0));
      }
    }

    const data = Buffer.from(entry.content, "utf8");

    // Split name into USTAR prefix (155) + name (100) if needed
    let nameField = entry.name;
    let prefixField = "";
    if (Buffer.byteLength(entry.name, "utf8") > 100) {
      const slash = entry.name.lastIndexOf("/");
      if (slash > 0) {
        prefixField = entry.name.slice(0, slash);
        nameField = entry.name.slice(slash + 1);
      }
    }

    blocks.push(buildTarHeaderBlock(nameField, data.length, "0", prefixField));

    if (data.length > 0) {
      blocks.push(data);
      const remainder = data.length % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }

  // Two 512-byte zero blocks terminate a POSIX tar archive
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

/**
 * Extracts a single named file from a deterministic ZIP buffer (for manifest inspection).
 */
function readZipEntryBuffer(zipBuffer: Buffer, targetName: string): Buffer {
  const eocdOffset = zipBuffer.length - 22;
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const lfhOffset = zipBuffer.readUInt32LE(cursor + 42);
    const name = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    if (name === targetName) {
      const lfhNameLen = zipBuffer.readUInt16LE(lfhOffset + 26);
      const lfhExtraLen = zipBuffer.readUInt16LE(lfhOffset + 28);
      const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
      const payload = zipBuffer.subarray(dataStart, dataStart + compressedSize);
      return method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  throw new Error(`Entry '${targetName}' not found in ZIP`);
}

async function createMockReleaseFixtures(baseDir: string): Promise<{
  cepPremiereDir: string;
  cepAeDir: string;
  uxpPremiereDir: string;
  aeMcpDistDir: string;
  premiereMcpDistDir: string;
  signedPremiereZxp: string;
  signedAeZxp: string;
}> {
  const cepPremiereDir = path.join(baseDir, "cep-premiere");
  const cepAeDir = path.join(baseDir, "cep-ae");
  const uxpPremiereDir = path.join(baseDir, "uxp-premiere");
  const aeMcpDistDir = path.join(baseDir, "ae-mcp-dist");
  const premiereMcpDistDir = path.join(baseDir, "premiere-mcp-dist");

  await fs.mkdir(path.join(cepPremiereDir, "CSXS"), { recursive: true });
  await fs.mkdir(path.join(cepPremiereDir, "META-INF"), { recursive: true });
  await fs.writeFile(
    path.join(cepPremiereDir, "CSXS", "manifest.xml"),
    "<ExtensionManifest><Extension Id='com.pulse.premiere'/></ExtensionManifest>\n",
  );
  await fs.writeFile(
    path.join(cepPremiereDir, "META-INF", "signatures.xml"),
    "<signatures><Signature/></signatures>\n",
  );
  await fs.writeFile(path.join(cepPremiereDir, "index.html"), "<html>Premiere</html>\n");

  await fs.mkdir(path.join(cepAeDir, "CSXS"), { recursive: true });
  await fs.writeFile(
    path.join(cepAeDir, "CSXS", "manifest.xml"),
    "<ExtensionManifest><Extension Id='com.pulse.ae'/></ExtensionManifest>\n",
  );
  await fs.writeFile(path.join(cepAeDir, "index.html"), "<html>AE</html>\n");

  await fs.mkdir(uxpPremiereDir, { recursive: true });
  await fs.writeFile(
    path.join(uxpPremiereDir, "manifest.json"),
    JSON.stringify({
      manifestVersion: 5,
      id: "com.pulse.premiere.uxp",
      version: "1.5.0",
      name: "Pulse UXP",
    }),
  );
  await fs.writeFile(path.join(uxpPremiereDir, "index.html"), "<html>UXP</html>\n");
  await fs.writeFile(path.join(uxpPremiereDir, "panel.css"), "body { color: #fff; }\n");
  await fs.writeFile(path.join(uxpPremiereDir, "panel.js"), "console.log('uxp');\n");

  await fs.mkdir(aeMcpDistDir, { recursive: true });
  await fs.writeFile(
    path.join(aeMcpDistDir, "cli.js"),
    "#!/usr/bin/env node\nconsole.log('ae');\n",
  );
  await fs.writeFile(path.join(aeMcpDistDir, "index.js"), "export const app = 'ae';\n");

  await fs.mkdir(premiereMcpDistDir, { recursive: true });
  await fs.writeFile(
    path.join(premiereMcpDistDir, "cli.js"),
    "#!/usr/bin/env node\nconsole.log('premiere');\n",
  );
  await fs.writeFile(path.join(premiereMcpDistDir, "index.js"), "export const app = 'premiere';\n");

  const signedPremiereZxp = path.join(baseDir, "signed-premiere.zxp");
  const signedAeZxp = path.join(baseDir, "signed-ae.zxp");
  await fs.writeFile(
    signedPremiereZxp,
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x01, 0x02]),
  );
  await fs.writeFile(signedAeZxp, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x03, 0x04]));

  return {
    cepPremiereDir,
    cepAeDir,
    uxpPremiereDir,
    aeMcpDistDir,
    premiereMcpDistDir,
    signedPremiereZxp,
    signedAeZxp,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("packageReleaseArtifacts (scripts/package-release-artifacts.mjs)", () => {
  it("produces deterministic CEP .zip, UXP .ccx, MCP .mcpb, optional .zxp, and verified SHA256SUMS.txt", async () => {
    const { packageReleaseArtifacts } = await loadReleasePacker();
    const { verifyZipArchive } = await loadUxpPacker();

    const fixtureRoot = await makeTempDir("pulse-release-fixtures-");
    const fixtures = await createMockReleaseFixtures(fixtureRoot);
    const outDirA = await makeTempDir("pulse-release-out-a-");
    const outDirB = await makeTempDir("pulse-release-out-b-");

    const resultA = await packageReleaseArtifacts({
      repoRoot: REPO_ROOT,
      outputDir: outDirA,
      version: "1.5.0",
      cepPremiereDir: fixtures.cepPremiereDir,
      cepAeDir: fixtures.cepAeDir,
      uxpPremiereDir: fixtures.uxpPremiereDir,
      aeMcpDistDir: fixtures.aeMcpDistDir,
      premiereMcpDistDir: fixtures.premiereMcpDistDir,
      signedZxpPaths: {
        premiere: fixtures.signedPremiereZxp,
        ae: fixtures.signedAeZxp,
      },
    });

    const resultB = await packageReleaseArtifacts({
      repoRoot: REPO_ROOT,
      outputDir: outDirB,
      version: "1.5.0",
      cepPremiereDir: fixtures.cepPremiereDir,
      cepAeDir: fixtures.cepAeDir,
      uxpPremiereDir: fixtures.uxpPremiereDir,
      aeMcpDistDir: fixtures.aeMcpDistDir,
      premiereMcpDistDir: fixtures.premiereMcpDistDir,
      signedZxpPaths: {
        premiere: fixtures.signedPremiereZxp,
        ae: fixtures.signedAeZxp,
      },
    });

    // Bit-for-bit identical SHA256SUMS.txt across repeated runs
    expect(resultA.sha256SumsText).toBe(resultB.sha256SumsText);

    const expectedFiles = [
      "pulse-ae-cep-v1.5.0.zip",
      "pulse-ae-cep-v1.5.0.zxp",
      "pulse-ae-mcp-v1.5.0.mcpb",
      "pulse-premiere-cep-v1.5.0.zip",
      "pulse-premiere-cep-v1.5.0.zxp",
      "pulse-premiere-mcp-v1.5.0.mcpb",
      "pulse-premiere-uxp-v1.5.0.ccx",
    ];

    const filenames = resultA.artifacts.map((a) => a.filename).sort();
    expect(filenames).toEqual(expectedFiles);

    // Verify SHA256SUMS.txt formatting, sorting, and exact SHA-256 match
    const sumsDisk = await fs.readFile(resultA.sha256SumsPath, "utf8");
    expect(sumsDisk).toBe(resultA.sha256SumsText);
    const lines = sumsDisk.trimEnd().split("\n");
    expect(lines).toHaveLength(expectedFiles.length);

    for (let i = 0; i < expectedFiles.length; i += 1) {
      const expectedFilename = expectedFiles[i]!;
      const line = lines[i]!;
      const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
      expect(match).not.toBeNull();
      expect(match![2]).toBe(expectedFilename);

      const fileBytesA = await fs.readFile(path.join(outDirA, expectedFilename));
      const fileBytesB = await fs.readFile(path.join(outDirB, expectedFilename));
      expect(fileBytesA.equals(fileBytesB)).toBe(true);
      expect(sha256Hex(fileBytesA)).toBe(match![1]);
    }

    // Verify all generated ZIP-based archives (.zip, .ccx, .mcpb) pass verifyZipArchive
    for (const filename of [
      "pulse-premiere-cep-v1.5.0.zip",
      "pulse-ae-cep-v1.5.0.zip",
      "pulse-premiere-uxp-v1.5.0.ccx",
      "pulse-premiere-mcp-v1.5.0.mcpb",
      "pulse-ae-mcp-v1.5.0.mcpb",
    ]) {
      const bytes = await fs.readFile(path.join(outDirA, filename));
      const verified = verifyZipArchive(bytes);
      expect(verified.entryCount).toBeGreaterThan(0);
    }

    // Verify META-INF/signatures.xml is preserved inside signed CEP .zip
    const premiereCepZip = await fs.readFile(path.join(outDirA, "pulse-premiere-cep-v1.5.0.zip"));
    const verifiedPremiereCep = verifyZipArchive(premiereCepZip);
    expect(verifiedPremiereCep.entries.map((e) => e.name)).toContain("META-INF/signatures.xml");
    expect(verifiedPremiereCep.entries.map((e) => e.name)).toContain("CSXS/manifest.xml");

    // Verify .mcpb manifest.json schema, standalone server/cli.cjs bundle, and LICENSE inclusion
    const aeMcpbBytes = await fs.readFile(path.join(outDirA, "pulse-ae-mcp-v1.5.0.mcpb"));
    const verifiedAeMcpb = verifyZipArchive(aeMcpbBytes);
    const aeMcpbNames = verifiedAeMcpb.entries.map((e) => e.name);
    expect(aeMcpbNames).toContain("manifest.json");
    expect(aeMcpbNames).toContain("server/cli.cjs");
    expect(aeMcpbNames).not.toContain("server/cli.js");
    expect(aeMcpbNames).toContain("LICENSE");

    const manifestJson = JSON.parse(
      readZipEntryBuffer(aeMcpbBytes, "manifest.json").toString("utf8"),
    ) as {
      dxt_version: string;
      manifest_version: string;
      name: string;
      version: string;
      license: string;
      server: {
        type: string;
        entry_point: string;
        mcp_config: { command: string; args: string[] };
      };
    };
    expect(manifestJson.dxt_version).toBe("0.1");
    expect(manifestJson.manifest_version).toBe("0.1");
    expect(manifestJson.name).toBe("pulse-ae-mcp");
    expect(manifestJson.version).toBe("1.5.0");
    expect(manifestJson.license).toBe("SEE LICENSE IN LICENSE");
    expect(manifestJson.server.type).toBe("node");
    expect(manifestJson.server.entry_point).toBe("server/cli.cjs");
    expect(manifestJson.server.mcp_config).toEqual({
      command: "node",
      args: ["${__dirname}/server/cli.cjs"],
    });
  });

  it("rejects forbidden docs/superpowers internal files inside packaged directories", async () => {
    const { packageReleaseArtifacts } = await loadReleasePacker();
    const fixtureRoot = await makeTempDir("pulse-release-forbidden-");
    const fixtures = await createMockReleaseFixtures(fixtureRoot);
    const outDir = await makeTempDir("pulse-release-forbidden-out-");

    await fs.mkdir(path.join(fixtures.cepPremiereDir, "docs", "superpowers"), { recursive: true });
    await fs.writeFile(
      path.join(fixtures.cepPremiereDir, "docs", "superpowers", "internal-plan.md"),
      "internal\n",
    );

    await expect(
      packageReleaseArtifacts({
        repoRoot: REPO_ROOT,
        outputDir: outDir,
        version: "1.5.0",
        cepPremiereDir: fixtures.cepPremiereDir,
        cepAeDir: fixtures.cepAeDir,
        uxpPremiereDir: fixtures.uxpPremiereDir,
        aeMcpDistDir: fixtures.aeMcpDistDir,
        premiereMcpDistDir: fixtures.premiereMcpDistDir,
      }),
    ).rejects.toThrow(/forbidden.*docs\/superpowers/i);
  });

  it("rejects invalid semver versions and missing CSXS/manifest.xml", async () => {
    const { packageReleaseArtifacts } = await loadReleasePacker();
    const fixtureRoot = await makeTempDir("pulse-release-invalid-");
    const fixtures = await createMockReleaseFixtures(fixtureRoot);
    const outDir = await makeTempDir("pulse-release-invalid-out-");

    await expect(
      packageReleaseArtifacts({
        repoRoot: REPO_ROOT,
        outputDir: outDir,
        version: "../bad",
        cepPremiereDir: fixtures.cepPremiereDir,
        cepAeDir: fixtures.cepAeDir,
        uxpPremiereDir: fixtures.uxpPremiereDir,
        aeMcpDistDir: fixtures.aeMcpDistDir,
        premiereMcpDistDir: fixtures.premiereMcpDistDir,
      }),
    ).rejects.toThrow(/semver|version/i);

    await fs.rm(path.join(fixtures.cepAeDir, "CSXS", "manifest.xml"));
    await expect(
      packageReleaseArtifacts({
        repoRoot: REPO_ROOT,
        outputDir: outDir,
        version: "1.5.0",
        cepPremiereDir: fixtures.cepPremiereDir,
        cepAeDir: fixtures.cepAeDir,
        uxpPremiereDir: fixtures.uxpPremiereDir,
        aeMcpDistDir: fixtures.aeMcpDistDir,
        premiereMcpDistDir: fixtures.premiereMcpDistDir,
      }),
    ).rejects.toThrow(/CSXS\/manifest\.xml/i);
  });
});

describe("consumer smoke test & tarball hygiene (scripts/smoke-consumer.mjs)", () => {
  it("inspectPackedTarball passes on a clean .tgz and catches forbidden leaks", async () => {
    const { inspectPackedTarball } = await loadSmokeConsumer();
    const tempDir = await makeTempDir("pulse-tgz-hygiene-");

    const cleanPath = path.join(tempDir, "clean.tgz");
    await fs.writeFile(
      cleanPath,
      buildSyntheticTgz([
        { name: "package/package.json", content: '{"name":"@pulse/ae-mcp","version":"1.5.0"}\n' },
        { name: "package/dist/cli.js", content: "#!/usr/bin/env node\n" },
        { name: "package/LICENSE", content: "Pulse Source-Available License\n" },
      ]),
    );

    const cleanResult = await inspectPackedTarball(cleanPath);
    expect(cleanResult.ok).toBe(true);
    expect(cleanResult.missingRequired).toEqual([]);
    expect(cleanResult.forbiddenEntries).toEqual([]);
    expect(cleanResult.entries).toContain("package/dist/cli.js");
    expect(cleanResult.entries).toContain("package/package.json");

    const dirtyPath = path.join(tempDir, "dirty.tgz");
    await fs.writeFile(
      dirtyPath,
      buildSyntheticTgz([
        { name: "package/package.json", content: '{"name":"@pulse/ae-mcp"}\n' },
        { name: "package/dist/cli.js", content: "#!/usr/bin/env node\n" },
        { name: "package/research/competitor-notes.md", content: "secret\n" },
        { name: "package/.env", content: "TOKEN=123\n" },
        { name: "package/.superpowers/sdd/brief.md", content: "internal\n" },
        { name: "package/docs/superpowers/plan.md", content: "internal\n" },
        { name: "package/signing/cert.p12", content: "pkcs12\n" },
      ]),
    );

    const dirtyResult = await inspectPackedTarball(dirtyPath);
    expect(dirtyResult.ok).toBe(false);
    expect(dirtyResult.forbiddenEntries).toEqual(
      expect.arrayContaining([
        "package/research/competitor-notes.md",
        "package/.env",
        "package/.superpowers/sdd/brief.md",
        "package/docs/superpowers/plan.md",
        "package/signing/cert.p12",
      ]),
    );
  });

  it("parseTarEntryNames and inspectPackedTarball parse multi-byte UTF-8 PAX headers using byte offsets", async () => {
    const { inspectPackedTarball } = await loadSmokeConsumer();
    const tempDir = await makeTempDir("pulse-tgz-pax-utf8-");

    const paxPath = path.join(tempDir, "pax-utf8.tgz");
    await fs.writeFile(
      paxPath,
      buildSyntheticTgz([
        { name: "package/package.json", content: '{"name":"@pulse/ae-mcp"}\n' },
        { name: "package/dist/cli.js", content: "#!/usr/bin/env node\n" },
        {
          // Placeholder USTAR name overridden by PAX path= following a multi-byte uname= record
          name: "package/placeholder.txt",
          content: "leaked secret\n",
          paxRecords: [
            { keyword: "uname", value: "日本語ユーザー-🔥" },
            { keyword: "path", value: "package/research/秘密-メモ.md" },
            { keyword: "comment", value: "trailing-metadata-must-not-bleed" },
          ],
        },
        {
          name: "package/clean-placeholder.txt",
          content: "clean utf8 asset\n",
          paxRecords: [
            { keyword: "gname", value: "éàü-グループ" },
            { keyword: "path", value: "package/dist/tiếng-việt-🚀.txt" },
            { keyword: "comment", value: "after-clean-path" },
          ],
        },
      ]),
    );

    const result = await inspectPackedTarball(paxPath);
    expect(result.entries).toContain("package/research/秘密-メモ.md");
    expect(result.entries).toContain("package/dist/tiếng-việt-🚀.txt");
    expect(result.entries).not.toContain("package/placeholder.txt");
    expect(result.ok).toBe(false);
    expect(result.forbiddenEntries).toEqual(["package/research/秘密-メモ.md"]);
  });

  it("runConsumerSmokeTest completes live StdioClientTransport MCP handshakes for workspace dist and standalone extracted .mcpb bundles (AE 28 tools, Premiere 33 tools)", async () => {
    const { packageReleaseArtifacts } = await loadReleasePacker();
    const { runConsumerSmokeTest } = await loadSmokeConsumer();

    // Package real built MCP servers into standalone .mcpb archives in an isolated output dir
    const releaseOutDir = await makeTempDir("pulse-real-mcpb-release-");
    await packageReleaseArtifacts({
      repoRoot: REPO_ROOT,
      outputDir: releaseOutDir,
      version: "1.4.0",
    });

    const result = await runConsumerSmokeTest({
      repoRoot: REPO_ROOT,
      skipPack: true,
      mcpbDir: releaseOutDir,
      timeoutMs: 20_000,
    });

    expect(result.ok).toBe(true);
    expect(result.tempDirCleaned).toBe(true);

    expect(result.mcpServers.ae.toolCount).toBe(28);
    expect(result.mcpServers.ae.requiredToolsPresent).toBe(true);
    expect(result.mcpServers.ae.missingTools).toEqual([]);
    expect(result.mcpServers.ae.toolNames).toEqual(
      expect.arrayContaining([
        "ae_health_check",
        "ae_layout",
        "ae_shape_ops",
        "ae_scene_3d",
        "ae_list_fonts",
        "ae_sample_comp",
        "ae_capture_clip",
        "ae_essential_graphics",
      ]),
    );

    expect(result.mcpServers.premiere.toolCount).toBe(33);
    expect(result.mcpServers.premiere.requiredToolsPresent).toBe(true);
    expect(result.mcpServers.premiere.missingTools).toEqual([]);
    expect(result.mcpServers.premiere.toolNames).toEqual(
      expect.arrayContaining([
        "premiere_health_check",
        "premiere_duck_music",
        "premiere_capture_clip",
        "premiere_batch_execute",
      ]),
    );

    // Standalone .mcpb bundles extracted outside the repo (zero parent node_modules)
    expect(result.mcpbBundles.ae.toolCount).toBe(28);
    expect(result.mcpbBundles.ae.entryPoint).toBe("server/cli.cjs");
    expect(result.mcpbBundles.ae.requiredToolsPresent).toBe(true);
    expect(result.mcpbBundles.ae.extractDirCleaned).toBe(true);

    expect(result.mcpbBundles.premiere.toolCount).toBe(33);
    expect(result.mcpbBundles.premiere.entryPoint).toBe("server/cli.cjs");
    expect(result.mcpbBundles.premiere.requiredToolsPresent).toBe(true);
    expect(result.mcpbBundles.premiere.extractDirCleaned).toBe(true);
  }, 45_000);
});

describe("GitHub Release workflow (.github/workflows/release.yml)", () => {
  it("defines tag/manual triggers, least-privilege permissions, full verification, signing, packaging, smoke test, and release publishing", async () => {
    const yaml = await fs.readFile(RELEASE_WORKFLOW_PATH, "utf8");

    // Triggers
    expect(yaml).toMatch(/tags:\s*\n\s*-\s*["']?v\*["']?/);
    expect(yaml).toContain("workflow_dispatch:");
    expect(yaml).toContain("allow_unsigned_dry_run:");

    // Least-privilege top-level permissions (`contents: read`), `contents: write` only in publish job
    const jobsIndex = yaml.indexOf("\njobs:");
    expect(jobsIndex).toBeGreaterThan(0);
    const headerSection = yaml.slice(0, jobsIndex);
    expect(headerSection).toMatch(/permissions:\s*\n\s*contents:\s*read/);
    expect(headerSection).not.toContain("contents: write");

    const writeMatches = yaml.match(/contents:\s*write/g) ?? [];
    expect(writeMatches).toHaveLength(1);
    const publishIndex = yaml.indexOf("\n  publish:");
    expect(publishIndex).toBeGreaterThan(jobsIndex);
    expect(yaml.indexOf("contents: write")).toBeGreaterThan(publishIndex);

    // Verification gate, tag-vs-manifest version consistency, signing (PATH + URL + dry-run unset), packaging, smoke test, release publish
    expect(yaml).toContain("pnpm lint");
    expect(yaml).toContain("pnpm format:check");
    expect(yaml).toContain("pnpm typecheck");
    expect(yaml).toContain("pnpm build");
    expect(yaml).toContain("pnpm test");
    expect(yaml).toContain("apps/pulse-premiere/uxp-plugin/uxp-bundle/manifest.json");
    expect(yaml).toContain("ExtensionBundleVersion");
    expect(yaml).toContain("PULSE_ZXPSIGNCMD_URL");
    expect(yaml).toContain("chmod +x");
    expect(yaml).toContain(
      "unset PULSE_CEP_CERT_P12_BASE64 PULSE_CEP_CERT_PASSWORD PULSE_ZXPSIGNCMD_PATH PULSE_ZXPSIGNCMD_URL PULSE_ZXPSIGNCMD_SHA256 PULSE_CEP_TSA_URL",
    );
    expect(yaml).toContain("scripts/sign-cep.mjs");
    expect(yaml).toContain("scripts/verify-cep-signature.mjs");
    expect(yaml).toContain("scripts/package-release-artifacts.mjs");
    expect(yaml).toContain("scripts/smoke-consumer.mjs");
    expect(yaml).toContain("--mcpb-dir dist-release");
    expect(yaml).toContain("softprops/action-gh-release@v2");
    expect(yaml).toContain("contains(github.ref_name, '-')");
    expect(yaml).toContain("startsWith(github.ref, 'refs/tags/v')");
  });
});
