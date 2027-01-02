import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { PulseError } from "@pulse/protocol";
import { MemorySecretStore } from "@pulse/security";
import { afterEach, describe, expect, it } from "vitest";
import { deployCepExtension } from "../src/cep-deploy.js";
import { readInstalledCepHashStore, writeInstalledCepHashStore } from "../src/cep-hash-store.js";
import {
  computeBundleContentHash,
  parseCepManifestVersion,
  verifyCepSignature,
} from "../src/cep-signature.js";
import { runDoctor } from "../src/commands/doctor.js";
import { runSetup } from "../src/commands/setup.js";
import { resolvePulsePaths } from "../src/paths.js";

const VERIFY_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/verify-cep-signature.mjs",
);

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

// ---------------------------------------------------------------------------
// Minimal pure-Node ASN.1 DER + self-signed RSA-SHA256 X.509 cert generator
// ---------------------------------------------------------------------------

function derLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  const needsZeroPad = bytes.length > 0 && (bytes[0]! & 0x80) !== 0;
  return derTag(0x02, needsZeroPad ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((n) => Number.parseInt(n, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i]!;
    const enc: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      enc.unshift(0x80 | (v & 0x7f));
      v >>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, "utf8"));
}

function derUtcTime(utc: string): Buffer {
  return derTag(0x17, Buffer.from(utc, "ascii"));
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

interface TestSigningIdentity {
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  certBase64: string;
  commonName: string;
  kind: "rsa" | "ec";
}

function createSelfSignedRsaCert(commonName = "Pulse Test Signer"): TestSigningIdentity {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  // sha256WithRSAEncryption = 1.2.840.113549.1.1.11
  const algId = derSequence([derOid("1.2.840.113549.1.1.11"), derNull()]);
  // CN = 2.5.4.3
  const name = derSequence([derSet([derSequence([derOid("2.5.4.3"), derUtf8String(commonName)])])]);
  const validity = derSequence([derUtcTime("250101000000Z"), derUtcTime("350101000000Z")]);
  const version = derTag(0xa0, derInteger(Buffer.from([2]))); // v3
  const serial = derInteger(Buffer.from([0x01, 0x23, 0x45, 0x67]));

  const tbsCertificate = derSequence([version, serial, algId, name, validity, name, spkiDer]);

  const certSig = cryptoSign("sha256", tbsCertificate, privateKey);
  const certDer = derSequence([tbsCertificate, algId, derBitString(certSig)]);

  return {
    privateKey,
    certBase64: certDer.toString("base64"),
    commonName,
    kind: "rsa",
  };
}

function createSelfSignedEcCert(commonName = "Pulse EC Test Signer"): TestSigningIdentity {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  // ecdsa-with-SHA256 = 1.2.840.10045.4.3.2 (no parameters per RFC 5758)
  const algId = derSequence([derOid("1.2.840.10045.4.3.2")]);
  const name = derSequence([derSet([derSequence([derOid("2.5.4.3"), derUtf8String(commonName)])])]);
  const validity = derSequence([derUtcTime("250101000000Z"), derUtcTime("350101000000Z")]);
  const version = derTag(0xa0, derInteger(Buffer.from([2])));
  const serial = derInteger(Buffer.from([0x02, 0x34, 0x56, 0x78]));

  const tbsCertificate = derSequence([version, serial, algId, name, validity, name, spkiDer]);

  const certSig = cryptoSign("sha256", tbsCertificate, privateKey);
  const certDer = derSequence([tbsCertificate, algId, derBitString(certSig)]);

  return {
    privateKey,
    certBase64: certDer.toString("base64"),
    commonName,
    kind: "ec",
  };
}

// ---------------------------------------------------------------------------
// Minimal pure-Node ZIP/ZXP builder (Store + Deflate) for test fixtures
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipFixtureEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
}

function buildZipBuffer(entries: ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const checksum = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(checksum, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(entry.data.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

async function packDirectoryToZxp(
  dirPath: string,
  outZxpPath: string,
  forceMethod?: 0 | 8,
): Promise<void> {
  const entries: ZipFixtureEntry[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    const items = await fs.readdir(current, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const full = path.join(current, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        await walk(full, rel);
      } else {
        entries.push({
          name: rel,
          data: await fs.readFile(full),
          method: forceMethod ?? (entries.length % 2 === 0 ? 8 : 0), // Exercise both Deflate & Store
        });
      }
    }
  }
  await walk(dirPath, "");
  await fs.writeFile(outZxpPath, buildZipBuffer(entries));
}

// ---------------------------------------------------------------------------
// Real XMLDSig + SHA-256 signed CEP bundle fixture builder
// ---------------------------------------------------------------------------

async function createCepBundle(
  bundleDir: string,
  app: "premiere" | "after-effects",
  options: {
    version?: string;
    signed?: boolean;
    identity?: TestSigningIdentity;
    extraFiles?: Record<string, string>;
    signatureMethodOverride?: string;
    ecdsaDsaEncoding?: "ieee-p1363" | "der";
  } = {},
): Promise<TestSigningIdentity | null> {
  const bundleId = app === "premiere" ? "com.pulse.premiere" : "com.pulse.ae";
  const version = options.version ?? "1.5.0";
  const jsxName = app === "premiere" ? "pulse-premiere-host.jsx" : "pulse-ae-host.jsx";

  await fs.mkdir(path.join(bundleDir, "CSXS"), { recursive: true });
  await fs.mkdir(path.join(bundleDir, "host"), { recursive: true });

  const files: Record<string, string> = {
    "CSXS/manifest.xml": [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<ExtensionManifest Version="12.0" ExtensionBundleId="${bundleId}" ExtensionBundleVersion="${version}">`,
      "</ExtensionManifest>",
    ].join("\n"),
    "panel-runtime.cjs": `// pulse runtime ${bundleId} v${version}\nmodule.exports = { version: "${version}" };\n`,
    [`host/${jsxName}`]: `// pulse host ${bundleId} v${version}\n`,
    "index.html": `<!doctype html><html><title>${bundleId}</title></html>\n`,
    ...(options.extraFiles ?? {}),
  };

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(bundleDir, ...relPath.split("/"));
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, "utf8");
  }

  if (!options.signed) {
    return null;
  }

  const identity = options.identity ?? createSelfSignedRsaCert();
  const signatureMethodUri =
    options.signatureMethodOverride ??
    (identity.kind === "ec"
      ? "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"
      : "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256");
  const sortedRelPaths = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const manifestRefsXml = sortedRelPaths
    .map((relPath) => {
      const digest = createHash("sha256")
        .update(Buffer.from(files[relPath]!, "utf8"))
        .digest("base64");
      const encodedUri = relPath.split("/").map(encodeURIComponent).join("/");
      return `<Reference URI="${encodedUri}"><DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></DigestMethod><DigestValue>${digest}</DigestValue></Reference>`;
    })
    .join("");

  // Canonicalized <Manifest> with exclusive C14N (explicit xmlns="http://www.w3.org/2000/09/xmldsig#")
  const manifestC14n = `<Manifest xmlns="http://www.w3.org/2000/09/xmldsig#" Id="packageContents">${manifestRefsXml}</Manifest>`;
  const manifestDigest = createHash("sha256")
    .update(Buffer.from(manifestC14n, "utf8"))
    .digest("base64");

  const signedInfoC14n =
    `<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#">` +
    `<CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></CanonicalizationMethod>` +
    `<SignatureMethod Algorithm="${signatureMethodUri}"></SignatureMethod>` +
    `<Reference URI="#packageContents">` +
    `<Transforms><Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></Transform></Transforms>` +
    `<DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></DigestMethod>` +
    `<DigestValue>${manifestDigest}</DigestValue>` +
    `</Reference>` +
    `</SignedInfo>`;

  const signKey =
    identity.kind === "ec"
      ? { key: identity.privateKey, dsaEncoding: options.ecdsaDsaEncoding ?? "ieee-p1363" }
      : identity.privateKey;
  const signatureValue = cryptoSign(
    "sha256",
    Buffer.from(signedInfoC14n, "utf8"),
    signKey,
  ).toString("base64");

  // Author XML with realistic formatting, self-closing tags, and inherited xmlns on <Signature>
  // to verify our C14N engine properly expands self-closing tags & propagates default xmlns!
  const manifestInnerForDoc = sortedRelPaths
    .map((relPath) => {
      const digest = createHash("sha256")
        .update(Buffer.from(files[relPath]!, "utf8"))
        .digest("base64");
      const encodedUri = relPath.split("/").map(encodeURIComponent).join("/");
      return `<Reference URI="${encodedUri}"><DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><DigestValue>${digest}</DigestValue></Reference>`;
    })
    .join("");

  const signaturesXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<signatures xmlns="http://www.adobe.com/products/air/signatures">',
    '  <Signature xmlns="http://www.w3.org/2000/09/xmldsig#" Id="PackageSignature">',
    "    <SignedInfo>" +
      '<CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>' +
      `<SignatureMethod Algorithm="${signatureMethodUri}"/>` +
      '<Reference URI="#packageContents">' +
      '<Transforms><Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/></Transforms>' +
      '<DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>' +
      `<DigestValue>${manifestDigest}</DigestValue>` +
      "</Reference>" +
      "</SignedInfo>",
    `    <SignatureValue>${signatureValue}</SignatureValue>`,
    "    <KeyInfo>",
    "      <X509Data>",
    `        <X509Certificate>${identity.certBase64}</X509Certificate>`,
    "      </X509Data>",
    "    </KeyInfo>",
    "    <Object>",
    `      <Manifest Id="packageContents">${manifestInnerForDoc}</Manifest>`,
    "    </Object>",
    "  </Signature>",
    "</signatures>",
    "",
  ].join("\n");

  await fs.mkdir(path.join(bundleDir, "META-INF"), { recursive: true });
  await fs.writeFile(path.join(bundleDir, "META-INF", "signatures.xml"), signaturesXml, "utf8");
  return identity;
}

function runVerifyCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [VERIFY_SCRIPT_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err) {
    const execErr = err as { status?: number | null; stdout?: string; stderr?: string };
    return {
      exitCode: typeof execErr.status === "number" ? execErr.status : -1,
      stdout: String(execErr.stdout ?? ""),
      stderr: String(execErr.stderr ?? ""),
    };
  }
}

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

describe("Pure-Node CEP signature, SHA-256 manifest, and ZIP/ZXP verifier", () => {
  it("parses ExtensionBundleVersion from CSXS/manifest.xml and ignores comments", () => {
    expect(
      parseCepManifestVersion(
        '<!-- <ExtensionManifest ExtensionBundleVersion="0.0.1"/> -->\n<ExtensionManifest Version="12.0" ExtensionBundleId="com.pulse.ae" ExtensionBundleVersion="1.5.2" />',
      ),
    ).toBe("1.5.2");
    expect(parseCepManifestVersion("<ExtensionManifest ExtensionBundleId='com.pulse.ae'/>")).toBe(
      null,
    );
  });

  it("verifies a real RSA-SHA256 XMLDSig signed CEP directory and matching .zxp archive with identical content hash", async () => {
    const root = await makeTempDir("pulse-cep-sig-valid-");
    const bundleDir = path.join(root, "com.pulse.premiere");
    const zxpPath = path.join(root, "com.pulse.premiere.zxp");

    await createCepBundle(bundleDir, "premiere", { version: "1.5.0", signed: true });
    await packDirectoryToZxp(bundleDir, zxpPath);

    const dirResult = await verifyCepSignature(bundleDir);
    expect(dirResult.valid).toBe(true);
    expect(dirResult.bundleVersion).toBe("1.5.0");
    expect(dirResult.verifiedFileCount).toBe(4);
    expect(dirResult.missingFiles).toEqual([]);
    expect(dirResult.mismatchedFiles).toEqual([]);
    expect(dirResult.unlistedFiles).toEqual([]);
    expect(dirResult.xmlDsigValid).toBe(true);
    expect(dirResult.certificateSubject).toContain("Pulse Test Signer");
    expect(dirResult.errors).toEqual([]);

    const zxpResult = await verifyCepSignature(zxpPath);
    expect(zxpResult.valid).toBe(true);
    expect(zxpResult.bundleVersion).toBe("1.5.0");
    expect(zxpResult.verifiedFileCount).toBe(4);
    expect(zxpResult.xmlDsigValid).toBe(true);
    expect(zxpResult.certificateSubject).toContain("Pulse Test Signer");
    expect(zxpResult.errors).toEqual([]);

    // Deterministic content hash must match identically between unpacked dir and .zxp archive
    const dirHash = await computeBundleContentHash(bundleDir);
    const zxpHash = await computeBundleContentHash(zxpPath);
    expect(dirHash).toMatch(/^[0-9a-f]{64}$/);
    expect(zxpHash).toBe(dirHash);
  });

  it("detects tampered file bytes, missing referenced files, and unlisted injected files outside META-INF/", async () => {
    const root = await makeTempDir("pulse-cep-sig-tamper-");

    // 1. Tampered file content
    const tamperedDir = path.join(root, "tampered");
    await createCepBundle(tamperedDir, "premiere", { signed: true });
    await fs.appendFile(path.join(tamperedDir, "panel-runtime.cjs"), "\n// tampered\n", "utf8");
    const tamperRes = await verifyCepSignature(tamperedDir);
    expect(tamperRes.valid).toBe(false);
    expect(tamperRes.mismatchedFiles).toContain("panel-runtime.cjs");

    // 2. Missing referenced file
    const missingDir = path.join(root, "missing");
    await createCepBundle(missingDir, "after-effects", { signed: true });
    await fs.unlink(path.join(missingDir, "host", "pulse-ae-host.jsx"));
    const missingRes = await verifyCepSignature(missingDir);
    expect(missingRes.valid).toBe(false);
    expect(missingRes.missingFiles).toContain("host/pulse-ae-host.jsx");

    // 3. Unlisted extra/injected file outside META-INF/
    const extraDir = path.join(root, "extra");
    await createCepBundle(extraDir, "premiere", { signed: true });
    await fs.writeFile(path.join(extraDir, "injected-marker.json"), '{"bad":true}', "utf8");
    const extraRes = await verifyCepSignature(extraDir);
    expect(extraRes.valid).toBe(false);
    expect(extraRes.unlistedFiles).toContain("injected-marker.json");
  });

  it("detects forged XMLDSig SignatureValue, unsigned Manifest edits, and weak SHA-1 algorithms", async () => {
    const root = await makeTempDir("pulse-cep-sig-crypto-");

    // 1. Flipped bit in SignatureValue
    const badSigDir = path.join(root, "bad-sig");
    await createCepBundle(badSigDir, "premiere", { signed: true });
    const sigXmlPath = path.join(badSigDir, "META-INF", "signatures.xml");
    const origXml = await fs.readFile(sigXmlPath, "utf8");
    const corruptedSigXml = origXml.replace(
      /<SignatureValue>([^<]+)<\/SignatureValue>/,
      (_m, val: string) => {
        const bytes = Buffer.from(val.trim(), "base64");
        bytes[0] = (bytes[0]! ^ 0xff) & 0xff;
        return `<SignatureValue>${bytes.toString("base64")}</SignatureValue>`;
      },
    );
    await fs.writeFile(sigXmlPath, corruptedSigXml, "utf8");
    const badSigRes = await verifyCepSignature(badSigDir);
    expect(badSigRes.valid).toBe(false);
    expect(badSigRes.xmlDsigValid).toBe(false);

    // 2. Attacker modifies file AND updates <Manifest> digest without holding signing key
    const forgedManifestDir = path.join(root, "forged-manifest");
    await createCepBundle(forgedManifestDir, "premiere", { signed: true });
    const newRuntime = "// attacker payload\n";
    await fs.writeFile(path.join(forgedManifestDir, "panel-runtime.cjs"), newRuntime, "utf8");
    const newDigest = createHash("sha256").update(newRuntime).digest("base64");
    const mfXmlPath = path.join(forgedManifestDir, "META-INF", "signatures.xml");
    const mfXml = await fs.readFile(mfXmlPath, "utf8");
    const updatedMfXml = mfXml.replace(
      /(<Reference URI="panel-runtime\.cjs"><DigestMethod [^>]+\/><DigestValue>)([^<]+)(<\/DigestValue>)/,
      `$1${newDigest}$3`,
    );
    await fs.writeFile(mfXmlPath, updatedMfXml, "utf8");
    const forgedRes = await verifyCepSignature(forgedManifestDir);
    expect(forgedRes.valid).toBe(false);
    expect(forgedRes.xmlDsigValid).toBe(false);
    expect(forgedRes.mismatchedFiles).toEqual([]); // File matched forged manifest, but XMLDSig caught it!

    // 3. Rejects weak SHA-1 DigestMethod / SignatureMethod
    const weakDir = path.join(root, "weak-alg");
    await createCepBundle(weakDir, "premiere", { signed: true });
    const weakXmlPath = path.join(weakDir, "META-INF", "signatures.xml");
    const weakXml = (await fs.readFile(weakXmlPath, "utf8")).replace(
      /http:\/\/www\.w3\.org\/2001\/04\/xmlenc#sha256/g,
      "http://www.w3.org/2000/09/xmldsig#sha1",
    );
    await fs.writeFile(weakXmlPath, weakXml, "utf8");
    const weakRes = await verifyCepSignature(weakDir);
    expect(weakRes.valid).toBe(false);
    expect(weakRes.errors.join(" ")).toMatch(/algorithm|sha1/i);
  });

  it("rejects ZIP path traversal entries and enforces zip-bomb uncompressed size cap", async () => {
    const root = await makeTempDir("pulse-cep-zip-sec-");

    // 1. Path traversal entry in ZIP
    const traversalZxp = path.join(root, "traversal.zxp");
    await fs.writeFile(
      traversalZxp,
      buildZipBuffer([
        { name: "../escape.txt", data: Buffer.from("evil", "utf8") },
        { name: "CSXS/manifest.xml", data: Buffer.from("<ExtensionManifest/>", "utf8") },
      ]),
    );
    const traversalRes = await verifyCepSignature(traversalZxp);
    expect(traversalRes.valid).toBe(false);
    expect(traversalRes.errors.join(" ")).toMatch(/traversal|unsafe|invalid/i);

    // 2. Duplicate ZIP entry names (smuggling attack)
    const dupZxp = path.join(root, "duplicate.zxp");
    await fs.writeFile(
      dupZxp,
      buildZipBuffer([
        { name: "CSXS/manifest.xml", data: Buffer.from("<ExtensionManifest/>", "utf8") },
        { name: "CSXS/manifest.xml", data: Buffer.from("<ExtensionManifest/>", "utf8") },
      ]),
    );
    const dupRes = await verifyCepSignature(dupZxp);
    expect(dupRes.valid).toBe(false);
    expect(dupRes.errors.join(" ")).toMatch(/duplicate/i);

    // 3. Zip-bomb uncompressed size cap
    const bombZxp = path.join(root, "bomb.zxp");
    const bigZeroPayload = Buffer.alloc(1024 * 1024, 0x41); // compresses tiny, expands to 1 MiB
    await fs.writeFile(
      bombZxp,
      buildZipBuffer([
        { name: "CSXS/manifest.xml", data: Buffer.from("<ExtensionManifest/>", "utf8") },
        { name: "huge.bin", data: bigZeroPayload, method: 8 },
      ]),
    );
    const bombRes = await verifyCepSignature(bombZxp, { maxUncompressedBytes: 64 * 1024 });
    expect(bombRes.valid).toBe(false);
    expect(bombRes.errors.join(" ")).toMatch(/size|limit|exceed/i);
  });

  it("verifies signed .zxp archives containing a 0-byte deflated file cleanly", async () => {
    const root = await makeTempDir("pulse-cep-empty-deflate-");
    const bundleDir = path.join(root, "com.pulse.premiere");
    const zxpPath = path.join(root, "com.pulse.premiere.zxp");

    await createCepBundle(bundleDir, "premiere", {
      version: "1.5.0",
      signed: true,
      extraFiles: { "assets/.gitkeep": "" },
    });
    // Force Deflate (method 8) for every entry including the 0-byte file
    await packDirectoryToZxp(bundleDir, zxpPath, 8);

    const res = await verifyCepSignature(zxpPath);
    expect(res.valid).toBe(true);
    expect(res.verifiedFileCount).toBe(5);
    expect(res.xmlDsigValid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("verifies valid ECDSA-SHA256 signatures and rejects key-type vs SignatureMethod algorithm confusion", async () => {
    const root = await makeTempDir("pulse-cep-ecdsa-alg-");
    const ecIdentity = createSelfSignedEcCert("Pulse EC Test Signer");

    // 1. Valid ECDSA-SHA256 bundle (IEEE P1363) passes
    const validEcDir = path.join(root, "valid-ec");
    await createCepBundle(validEcDir, "premiere", {
      version: "1.5.0",
      signed: true,
      identity: ecIdentity,
    });
    const validEcRes = await verifyCepSignature(validEcDir);
    expect(validEcRes.valid).toBe(true);
    expect(validEcRes.xmlDsigValid).toBe(true);
    expect(validEcRes.certificateSubject).toContain("Pulse EC Test Signer");

    // 2. Algorithm confusion: EC cert + DER EC signature declaring rsa-sha256 MUST fail
    const confusedDir = path.join(root, "alg-confusion");
    await createCepBundle(confusedDir, "premiere", {
      version: "1.5.0",
      signed: true,
      identity: ecIdentity,
      signatureMethodOverride: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
      ecdsaDsaEncoding: "der",
    });
    const confusedRes = await verifyCepSignature(confusedDir);
    expect(confusedRes.valid).toBe(false);
    expect(confusedRes.xmlDsigValid).toBe(false);
    expect(confusedRes.errors.join(" ")).toMatch(/key type|mismatch|SignatureMethod/i);
  });

  it("rejects internal directory symlink cycles cleanly without unbounded recursion", async () => {
    const root = await makeTempDir("pulse-cep-symlink-cycle-");
    const bundleDir = path.join(root, "cyclic-bundle");
    await createCepBundle(bundleDir, "premiere", { signed: true });

    const subDir = path.join(bundleDir, "sub");
    await fs.mkdir(subDir, { recursive: true });
    const loopLink = path.join(subDir, "loop");

    if (process.platform === "win32") {
      try {
        await fs.symlink(subDir, loopLink, "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          await fs.symlink(subDir, loopLink, "junction");
        } else {
          throw err;
        }
      }
    } else {
      await fs.symlink(subDir, loopLink, "dir");
    }

    const res = await verifyCepSignature(bundleDir);
    expect(res.valid).toBe(false);
    expect(res.errors.join(" ")).toMatch(/cycle|symlink/i);
  });
});

describe("scripts/verify-cep-signature.mjs CLI exit codes", () => {
  it("exits 0 on valid signed dir/.zxp, 1 on invalid bundle, and 2 on bad CLI args or missing path", async () => {
    const root = await makeTempDir("pulse-cep-verify-cli-");
    const signedDir = path.join(root, "signed");
    const signedZxp = path.join(root, "signed.zxp");
    const unsignedDir = path.join(root, "unsigned");

    await createCepBundle(signedDir, "premiere", { version: "1.5.0", signed: true });
    await packDirectoryToZxp(signedDir, signedZxp);
    await createCepBundle(unsignedDir, "premiere", { version: "1.5.0", signed: false });

    // Exit 0 on valid signed directory with --json
    const okDir = runVerifyCli([signedDir, "--json"]);
    expect(okDir.exitCode).toBe(0);
    const okDirJson = JSON.parse(okDir.stdout) as { valid: boolean; xmlDsigValid: boolean };
    expect(okDirJson.valid).toBe(true);
    expect(okDirJson.xmlDsigValid).toBe(true);

    // Exit 0 on valid signed .zxp archive
    const okZxp = runVerifyCli([signedZxp, "--json"]);
    expect(okZxp.exitCode).toBe(0);
    expect((JSON.parse(okZxp.stdout) as { valid: boolean }).valid).toBe(true);

    // Exit 1 on unsigned / invalid bundle
    const badRes = runVerifyCli([unsignedDir, "--json"]);
    expect(badRes.exitCode).toBe(1);
    expect((JSON.parse(badRes.stdout) as { valid: boolean }).valid).toBe(false);

    // Exit 2 on missing arguments, unknown flag, or nonexistent path
    expect(runVerifyCli([]).exitCode).toBe(2);
    expect(runVerifyCli([signedDir, "--not-a-flag"]).exitCode).toBe(2);
    expect(runVerifyCli([path.join(root, "does-not-exist")]).exitCode).toBe(2);
  });
});

describe("External CEP hash store, downgrade protection, and zero CEP/extensions pollution (Review Focus #4)", () => {
  it("resolves installedCepHashFile strictly outside cepExtensionsDir across win32, darwin, and linux", () => {
    const home = path.resolve("tmp-hash-home");
    const winPaths = resolvePulsePaths({
      platform: "win32",
      homeDir: home,
      env: { LOCALAPPDATA: "C:\\FakeLocal", APPDATA: "C:\\FakeRoaming" },
    });
    expect(winPaths.installedCepHashFile).toBe(
      path.join(path.resolve("C:\\FakeLocal"), "Pulse", "installed-cep-hash.json"),
    );
    expect(winPaths.installedCepHashFile).not.toContain(winPaths.cepExtensionsDir);

    const macPaths = resolvePulsePaths({ platform: "darwin", homeDir: home, env: {} });
    expect(macPaths.installedCepHashFile).toBe(
      path.join(home, "Library", "Application Support", "Pulse", "installed-cep-hash.json"),
    );
    expect(macPaths.installedCepHashFile).not.toContain(macPaths.cepExtensionsDir);

    const linuxPaths = resolvePulsePaths({ platform: "linux", homeDir: home, env: {} });
    expect(linuxPaths.installedCepHashFile).toBe(
      path.join(home, ".local", "share", "pulse", "installed-cep-hash.json"),
    );
  });

  it("writes external hash marker outside CEP/extensions, blocks downgrade by default, and allows explicit allowDowngrade: true", async () => {
    const root = await makeTempDir("pulse-cep-downgrade-");
    const extensionsDir = path.join(root, "CEP", "extensions");
    const dataDir = path.join(root, "LocalAppData", "Pulse");
    const hashFilePath = path.join(dataDir, "installed-cep-hash.json");
    const v150Dir = path.join(root, "src-1.5.0");
    const v140Dir = path.join(root, "src-1.4.0");

    await createCepBundle(v150Dir, "premiere", { version: "1.5.0", signed: true });
    await createCepBundle(v140Dir, "premiere", { version: "1.4.0", signed: true });

    // Refuses hashFilePath located inside CEP/extensions/
    await expect(
      deployCepExtension({
        app: "premiere",
        sourceDir: v150Dir,
        extensionsDir,
        hashFilePath: path.join(extensionsDir, "installed-cep-hash.json"),
      }),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

    // 1. Deploy v1.5.0 cleanly
    await deployCepExtension({
      app: "premiere",
      sourceDir: v150Dir,
      extensionsDir,
      hashFilePath,
    });

    // Zero extra files/markers inside CEP/extensions/
    expect(await fs.readdir(extensionsDir)).toEqual(["com.pulse.premiere"]);
    // Deployed signed bundle stays 100% signature-valid (no marker files injected into bundle!)
    const deployedSig = await verifyCepSignature(path.join(extensionsDir, "com.pulse.premiere"));
    expect(deployedSig.valid).toBe(true);

    // External hash file recorded v1.5.0 metadata
    const store1 = await readInstalledCepHashStore(hashFilePath);
    expect(store1.apps.premiere?.bundleId).toBe("com.pulse.premiere");
    expect(store1.apps.premiere?.version).toBe("1.5.0");
    expect(store1.apps.premiere?.signed).toBe(true);
    expect(store1.apps.premiere?.mode).toBe("copy");
    expect(store1.apps.premiere?.contentSha256).toBe(await computeBundleContentHash(v150Dir));

    // 2. Attempt downgrade to v1.4.0 -> MUST fail with ERR_PERMISSION_DENIED before mutating CEP/extensions/
    let downgradeErr: unknown;
    try {
      await deployCepExtension({
        app: "premiere",
        sourceDir: v140Dir,
        extensionsDir,
        hashFilePath,
      });
    } catch (err) {
      downgradeErr = err;
    }
    expect(downgradeErr).toBeInstanceOf(PulseError);
    expect((downgradeErr as PulseError).code).toBe("ERR_PERMISSION_DENIED");

    // Existing v1.5.0 bundle in CEP/extensions/ MUST remain completely untouched!
    const stillManifest = await fs.readFile(
      path.join(extensionsDir, "com.pulse.premiere", "CSXS", "manifest.xml"),
      "utf8",
    );
    expect(parseCepManifestVersion(stillManifest)).toBe("1.5.0");

    // 3. Explicit allowDowngrade: true succeeds and updates external hash store
    await deployCepExtension({
      app: "premiere",
      sourceDir: v140Dir,
      extensionsDir,
      hashFilePath,
      allowDowngrade: true,
    });
    const downgradedManifest = await fs.readFile(
      path.join(extensionsDir, "com.pulse.premiere", "CSXS", "manifest.xml"),
      "utf8",
    );
    expect(parseCepManifestVersion(downgradedManifest)).toBe("1.4.0");
    const store2 = await readInstalledCepHashStore(hashFilePath);
    expect(store2.apps.premiere?.version).toBe("1.4.0");
    expect(store2.apps.premiere?.contentSha256).toBe(await computeBundleContentHash(v140Dir));

    // Atomic round-trip helper check
    await writeInstalledCepHashStore(hashFilePath, store2);
    expect(await readInstalledCepHashStore(hashFilePath)).toEqual(store2);
  });

  it("runSetup writes installed-cep-hash.json to paths.installedCepHashFile outside CEP/extensions/", async () => {
    const root = await makeTempDir("pulse-setup-hash-");
    const repoRoot = path.join(root, "repo");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const fakeLocalAppData = path.join(root, "localappdata");
    const fakeExtensionsDir = path.join(root, "roaming", "Adobe", "CEP", "extensions");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await createCepBundle(
      path.join(repoRoot, "apps", "pulse-premiere", "cep-plugin", "dist", "cep"),
      "premiere",
      { version: "1.5.0", signed: true },
    );
    await createCepBundle(
      path.join(repoRoot, "apps", "pulse-ae", "cep-plugin", "dist", "cep"),
      "after-effects",
      { version: "1.5.0", signed: true },
    );

    await runSetup({
      repoRoot,
      projectDir,
      homeDir: fakeHomeDir,
      extensionsDir: fakeExtensionsDir,
      platform: "win32",
      env: { LOCALAPPDATA: fakeLocalAppData },
      skipMcp: true,
      skipSkills: true,
      noDebugMode: true,
    });

    const expectedHashFile = path.join(fakeLocalAppData, "Pulse", "installed-cep-hash.json");
    const store = await readInstalledCepHashStore(expectedHashFile);
    expect(store.apps.premiere?.version).toBe("1.5.0");
    expect(store.apps.premiere?.signed).toBe(true);
    expect(store.apps["after-effects"]?.version).toBe("1.5.0");
    expect(store.apps["after-effects"]?.signed).toBe(true);
    expect((await fs.readdir(fakeExtensionsDir)).sort()).toEqual([
      "com.pulse.ae",
      "com.pulse.premiere",
    ]);
  });
});

describe("doctor csxs-debug-mode signed-bundle pass vs REG_DWORD fail vs unsigned warn (Review Focus #4)", () => {
  it("Windows: passes csxs-debug-mode without PlayerDebugMode when all deployed bundles pass signature verification, still fails on REG_DWORD, and still warns on unsigned", async () => {
    const root = await makeTempDir("pulse-doctor-signed-win-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-home");
    const signedExtDir = path.join(root, "signed-ext");
    const mixedExtDir = path.join(root, "mixed-ext");
    const emptyLogDir = path.join(root, "logs");

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(fakeHomeDir, { recursive: true });
    await fs.mkdir(emptyLogDir, { recursive: true });

    await createCepBundle(path.join(signedExtDir, "com.pulse.premiere"), "premiere", {
      signed: true,
    });
    await createCepBundle(path.join(signedExtDir, "com.pulse.ae"), "after-effects", {
      signed: true,
    });

    await createCepBundle(path.join(mixedExtDir, "com.pulse.premiere"), "premiere", {
      signed: true,
    });
    await createCepBundle(path.join(mixedExtDir, "com.pulse.ae"), "after-effects", {
      signed: false,
    });

    const commonOpts = {
      projectDir,
      homeDir: fakeHomeDir,
      endpointsFile: path.join(root, "endpoints.json"),
      secretStore: new MemorySecretStore(),
      platform: "win32" as const,
      nodeVersion: "22.15.0",
      env: { TEMP: emptyLogDir, TMP: emptyLogDir, APPDATA: path.join(root, "appdata") },
      adobeSearchDirs: { premiere: [], afterEffects: [] },
    };

    // 1. All deployed bundles signed + missing PlayerDebugMode -> PASS!
    const signedPassReport = await runDoctor({
      ...commonOpts,
      extensionsDir: signedExtDir,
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
    expect(signedPassReport.ok).toBe(true);
    const signedCsxs = signedPassReport.checks.find((c) => c.id === "csxs-debug-mode");
    expect(signedCsxs?.status).toBe("pass");
    expect(signedCsxs?.message).toBe(
      "All deployed Pulse CEP bundles have verified signatures; PlayerDebugMode is not required",
    );

    // 2. All deployed bundles signed + REG_DWORD wrong registry type -> MUST STILL FAIL!
    const signedDwordReport = await runDoctor({
      ...commonOpts,
      extensionsDir: signedExtDir,
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          if (args[1] === "HKCU\\Software\\Adobe\\CSXS.12") {
            return { stdout: "    PlayerDebugMode    REG_DWORD    0x1\r\n", stderr: "" };
          }
          throw new Error("not found");
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });
    expect(signedDwordReport.ok).toBe(false);
    const dwordCsxs = signedDwordReport.checks.find((c) => c.id === "csxs-debug-mode");
    expect(dwordCsxs?.status).toBe("fail");
    expect(dwordCsxs?.message).toContain("REG_DWORD");

    // 3. Mixed (one signed, one unsigned) + missing PlayerDebugMode -> MUST STILL WARN!
    const mixedReport = await runDoctor({
      ...commonOpts,
      extensionsDir: mixedExtDir,
      execFileImpl: async (file, args) => {
        if (file === "reg.exe" && args[0] === "query") {
          throw new Error("not found");
        }
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not installed");
      },
    });
    expect(mixedReport.ok).toBe(true);
    expect(mixedReport.checks.find((c) => c.id === "csxs-debug-mode")?.status).toBe("warn");
  });

  it("macOS: passes csxs-debug-mode without PlayerDebugMode when all deployed bundles pass signature verification, and still fails on non-string defaults type", async () => {
    const root = await makeTempDir("pulse-doctor-signed-mac-");
    const projectDir = path.join(root, "project");
    const fakeHomeDir = path.join(root, "fake-mac-home");
    const signedExtDir = path.join(
      fakeHomeDir,
      "Library",
      "Application Support",
      "Adobe",
      "CEP",
      "extensions",
    );

    await fs.mkdir(projectDir, { recursive: true });
    await createCepBundle(path.join(signedExtDir, "com.pulse.premiere"), "premiere", {
      signed: true,
    });
    await createCepBundle(path.join(signedExtDir, "com.pulse.ae"), "after-effects", {
      signed: true,
    });

    // 1. Missing defaults + signed bundles -> PASS!
    const macPass = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "darwin",
      nodeVersion: "22.15.0",
      adobeSearchDirs: { premiere: [], afterEffects: [] },
      execFileImpl: async (file) => {
        if (file === "ffmpeg" || file === "ffprobe") {
          return { stdout: `${file} version 7.1\n`, stderr: "" };
        }
        throw new Error("not found");
      },
    });
    expect(macPass.ok).toBe(true);
    const macCsxs = macPass.checks.find((c) => c.id === "csxs-debug-mode");
    expect(macCsxs?.status).toBe("pass");
    expect(macCsxs?.message).toBe(
      "All deployed Pulse CEP bundles have verified signatures; PlayerDebugMode is not required",
    );

    // 2. Wrong plist type (integer) + signed bundles -> MUST STILL FAIL!
    const macWrongType = await runDoctor({
      projectDir,
      homeDir: fakeHomeDir,
      platform: "darwin",
      nodeVersion: "22.15.0",
      adobeSearchDirs: { premiere: [], afterEffects: [] },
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
        throw new Error("not found");
      },
    });
    expect(macWrongType.ok).toBe(false);
    expect(macWrongType.checks.find((c) => c.id === "csxs-debug-mode")?.status).toBe("fail");
  });
});
