import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../scripts/sign-cep.mjs",
);

interface VerifyShaResult {
  sha256: string;
  matched: boolean;
}

interface DecodedCertResult {
  certPath: string;
  cleanup: () => Promise<void>;
}

interface ExecFileCallResult {
  stdout: string;
  stderr: string;
}

type ExecFileImpl = (
  file: string,
  args: string[],
  opts: { shell: boolean; windowsHide?: boolean },
) => Promise<ExecFileCallResult>;

interface SignCepOptions {
  sourceDir: string;
  outputZxpPath: string;
  unpackDir?: string;
  certPath?: string;
  certBase64?: string;
  certPassword?: string;
  zxpSignCmdPath?: string;
  expectedZxpSha256?: string;
  allowUnpinnedBinary?: boolean;
  tsaUrl?: string | null;
  allowUnsignedFallback?: boolean;
  execFileImpl?: ExecFileImpl;
}

interface SignedResult {
  signed: true;
  mode: "signed_zxp";
  sourceDir: string;
  outputZxpPath: string;
  zxpSha256: string;
  binarySha256: string;
  tsaUrl: string | null;
  warnings: string[];
}

interface UnsignedFallbackResult {
  signed: false;
  mode: "unsigned_dev_fallback";
  sourceDir: string;
  outputZxpPath: null;
  warnings: string[];
}

type SignCepResult = SignedResult | UnsignedFallbackResult;

interface SanitizedProcessError extends Error {
  cmd?: string;
  stdout?: string;
  stderr?: string;
  spawnargs?: string[];
  code?: string | number;
  cause?: unknown;
}

interface SignCepModule {
  DEFAULT_TSA_URL: string;
  ZXPSIGNCMD_PINNED_SHA256: Readonly<Record<"win32" | "darwin" | "linux", string | null>>;
  ENV_CERT_P12_BASE64: string;
  ENV_CERT_PASSWORD: string;
  ENV_ZXPSIGNCMD_PATH: string;
  ENV_ZXPSIGNCMD_SHA256: string;
  ENV_TSA_URL: string;
  redactSecret: (text: string, secrets?: readonly (string | undefined)[]) => string;
  sanitizeProcessError: (
    err: unknown,
    secrets?: readonly (string | undefined)[],
  ) => SanitizedProcessError;
  verifyBinarySha256: (binaryPath: string, expectedSha256: string) => Promise<VerifyShaResult>;
  decodeBase64P12ToTempFile: (base64Content: string, tempDir: string) => Promise<DecodedCertResult>;
  signCepBundle: (options: SignCepOptions) => Promise<SignCepResult>;
  main: (argv?: string[]) => Promise<number>;
}

async function loadSigner(): Promise<SignCepModule> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as SignCepModule;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function createMockCepBundle(
  rootDir: string,
  bundleId = "com.pulse.premiere",
): Promise<string> {
  const bundleDir = path.join(rootDir, bundleId);
  await mkdir(path.join(bundleDir, "CSXS"), { recursive: true });
  await writeFile(
    path.join(bundleDir, "CSXS", "manifest.xml"),
    `<?xml version="1.0" encoding="UTF-8"?><ExtensionManifest ExtensionBundleId="${bundleId}" />`,
    "utf8",
  );
  await writeFile(path.join(bundleDir, "index.html"), "<!doctype html><html></html>", "utf8");
  return bundleDir;
}

async function createMockZxpBinary(
  rootDir: string,
): Promise<{ binaryPath: string; sha256: string }> {
  const binaryPath = path.join(rootDir, "ZXPSignCmd.bin");
  const payload = Buffer.from("pulse-mock-zxpsigncmd-binary-v1.5", "utf8");
  await writeFile(binaryPath, payload);
  return { binaryPath, sha256: sha256Hex(payload) };
}

function runCliSubprocess(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): { exitCode: number; stdout: string; stderr: string } {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.PULSE_CEP_CERT_P12_BASE64;
  delete cleanEnv.PULSE_CEP_CERT_PASSWORD;
  delete cleanEnv.PULSE_ZXPSIGNCMD_PATH;
  delete cleanEnv.PULSE_ZXPSIGNCMD_SHA256;
  delete cleanEnv.PULSE_CEP_TSA_URL;

  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete cleanEnv[key];
    } else {
      cleanEnv[key] = value;
    }
  }

  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      encoding: "utf8",
      env: cleanEnv,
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

describe("scripts/sign-cep.mjs", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "pulse-sign-cep-test-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  describe("constants and secret redaction", () => {
    it("exports expected constants and platform hash map", async () => {
      const mod = await loadSigner();
      expect(mod.DEFAULT_TSA_URL).toBe("http://timestamp.digicert.com");
      expect(mod.ENV_CERT_P12_BASE64).toBe("PULSE_CEP_CERT_P12_BASE64");
      expect(mod.ENV_CERT_PASSWORD).toBe("PULSE_CEP_CERT_PASSWORD");
      expect(mod.ENV_ZXPSIGNCMD_PATH).toBe("PULSE_ZXPSIGNCMD_PATH");
      expect(mod.ENV_ZXPSIGNCMD_SHA256).toBe("PULSE_ZXPSIGNCMD_SHA256");
      expect(mod.ENV_TSA_URL).toBe("PULSE_CEP_TSA_URL");
      expect(mod.ZXPSIGNCMD_PINNED_SHA256).toHaveProperty("win32");
      expect(mod.ZXPSIGNCMD_PINNED_SHA256).toHaveProperty("darwin");
      expect(mod.ZXPSIGNCMD_PINNED_SHA256).toHaveProperty("linux");
    });

    it("redacts raw, URL-encoded, base64 secret variants and -p12/password arguments", async () => {
      const mod = await loadSigner();
      const secret = "P@ss/w0rd+2027=!";
      const urlEncoded = encodeURIComponent(secret);
      const b64 = Buffer.from(secret, "utf8").toString("base64");

      const rawText = [
        `raw=${secret}`,
        `url=${urlEncoded}`,
        `b64=${b64}`,
        `flag -p12 anotherSecretVal --password=inlineSecret --cert-password "quoted pass"`,
      ].join(" | ");

      const redacted = mod.redactSecret(rawText, [secret, undefined, ""]);
      expect(redacted).not.toContain(secret);
      expect(redacted).not.toContain(urlEncoded);
      expect(redacted).not.toContain(b64);
      expect(redacted).not.toContain("anotherSecretVal");
      expect(redacted).not.toContain("inlineSecret");
      expect(redacted).not.toContain("quoted pass");
      expect(redacted).toContain("[REDACTED]");
    });

    it("sanitizes child process errors across message, cmd, stdout, stderr, spawnargs, and cause", async () => {
      const mod = await loadSigner();
      const secret = "SuperSecret#P12!Pass";
      const fakeTempCert = "/tmp/pulse-cep-sign-abc/pulse-cep-cert-123.p12";

      const cause = new Error(`underlying failure with ${secret}`);
      const rawErr = Object.assign(
        new Error(`Command failed: ZXPSignCmd -sign src out ${fakeTempCert} ${secret}`),
        {
          code: 1,
          cmd: `ZXPSignCmd -sign src out ${fakeTempCert} ${secret}`,
          stdout: `processing ${fakeTempCert}`,
          stderr: `invalid keystore password: ${secret} (url=${encodeURIComponent(secret)})`,
          spawnargs: ["-sign", "src", "out", fakeTempCert, secret, "-tsa", mod.DEFAULT_TSA_URL],
          cause,
        },
      );

      const sanitized = mod.sanitizeProcessError(rawErr, [secret, fakeTempCert]);
      expect(sanitized).toBeInstanceOf(Error);
      expect(sanitized.code).toBe(1);
      expect(sanitized.message).toContain("[REDACTED]");
      expect(sanitized.message).not.toContain(secret);
      expect(sanitized.message).not.toContain(fakeTempCert);
      expect(sanitized.cmd).not.toContain(secret);
      expect(sanitized.cmd).not.toContain(fakeTempCert);
      expect(sanitized.stdout).not.toContain(fakeTempCert);
      expect(sanitized.stderr).not.toContain(secret);
      expect(sanitized.stderr).not.toContain(encodeURIComponent(secret));
      expect(sanitized.spawnargs?.join(" ")).not.toContain(secret);
      expect(sanitized.spawnargs?.join(" ")).not.toContain(fakeTempCert);
      expect(sanitized.stack ?? "").not.toContain(secret);
      expect(String((sanitized.cause as Error | undefined)?.message ?? "")).not.toContain(secret);
    });
  });

  describe("verifyBinarySha256", () => {
    it("passes on exact SHA-256 match (case-insensitive)", async () => {
      const mod = await loadSigner();
      const { binaryPath, sha256 } = await createMockZxpBinary(workDir);

      const result = await mod.verifyBinarySha256(binaryPath, sha256.toUpperCase());
      expect(result).toEqual({ sha256, matched: true });
    });

    it("fails closed on SHA-256 mismatch", async () => {
      const mod = await loadSigner();
      const { binaryPath } = await createMockZxpBinary(workDir);
      const wrongHash = "a".repeat(64);

      await expect(mod.verifyBinarySha256(binaryPath, wrongHash)).rejects.toThrow(
        /SHA-256 mismatch/i,
      );
    });

    it("fails closed on malformed expected SHA-256", async () => {
      const mod = await loadSigner();
      const { binaryPath } = await createMockZxpBinary(workDir);

      await expect(mod.verifyBinarySha256(binaryPath, "not-a-valid-hash")).rejects.toThrow(
        /64-char/i,
      );
      await expect(mod.verifyBinarySha256(binaryPath, "")).rejects.toThrow(/64-char/i);
    });
  });

  describe("decodeBase64P12ToTempFile", () => {
    it("decodes base64 to a 0o600 temp .p12 file and cleans it up cleanly", async () => {
      const mod = await loadSigner();
      const certBytes = Buffer.from("mock-pkcs12-binary-payload-1234", "utf8");
      const base64WithNewlines = `${certBytes.toString("base64").slice(0, 12)}\n${certBytes
        .toString("base64")
        .slice(12)}\r\n`;

      const { certPath, cleanup } = await mod.decodeBase64P12ToTempFile(
        base64WithNewlines,
        workDir,
      );
      expect(path.dirname(certPath)).toBe(workDir);
      expect(path.basename(certPath)).toMatch(/^pulse-cep-cert-[0-9a-f-]+\.p12$/i);
      expect(await readFile(certPath)).toEqual(certBytes);

      if (process.platform !== "win32") {
        const fileStat = await stat(certPath);
        expect(fileStat.mode & 0o777).toBe(0o600);
      }

      await cleanup();
      expect(await pathExists(certPath)).toBe(false);
      // Idempotent second cleanup
      await expect(cleanup()).resolves.toBeUndefined();
    });

    it("rejects invalid base64 without echoing raw input", async () => {
      const mod = await loadSigner();
      const bogusSecret = "!!!not-valid-base64-secret!!!";
      await expect(mod.decodeBase64P12ToTempFile(bogusSecret, workDir)).rejects.toThrow(/base64/i);
      try {
        await mod.decodeBase64P12ToTempFile(bogusSecret, workDir);
      } catch (err) {
        expect(String(err)).not.toContain(bogusSecret);
      }
    });
  });

  describe("signCepBundle", () => {
    it("fails closed with 0 execFileImpl spawns when expectedZxpSha256 is missing", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath } = await createMockZxpBinary(workDir);
      const outputZxpPath = path.join(workDir, "out", "pulse.zxp");
      const execFileImpl = vi.fn<ExecFileImpl>();

      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath,
          certBase64: Buffer.from("mock-p12").toString("base64"),
          certPassword: "test-password",
          zxpSignCmdPath: binaryPath,
          execFileImpl,
        }),
      ).rejects.toThrow(/SHA-256/i);

      expect(execFileImpl).not.toHaveBeenCalled();
    });

    it("fails closed with 0 execFileImpl spawns when expectedZxpSha256 mismatches", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath } = await createMockZxpBinary(workDir);
      const outputZxpPath = path.join(workDir, "out", "pulse.zxp");
      const execFileImpl = vi.fn<ExecFileImpl>();

      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath,
          certBase64: Buffer.from("mock-p12").toString("base64"),
          certPassword: "test-password",
          zxpSignCmdPath: binaryPath,
          expectedZxpSha256: "f".repeat(64),
          execFileImpl,
        }),
      ).rejects.toThrow(/SHA-256 mismatch/i);

      expect(execFileImpl).not.toHaveBeenCalled();
    });

    it("signs with base64 .p12, pinned SHA-256, DigiCert TSA, and deletes temp .p12 in finally", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath, sha256: binarySha256 } = await createMockZxpBinary(workDir);
      const outputZxpPath = path.join(workDir, "dist", "com.pulse.premiere.zxp");
      const certBytes = Buffer.from("pkcs12-signing-key-bytes", "utf8");
      const certBase64 = certBytes.toString("base64");
      const certPassword = "Vault#Password!99";
      const zxpPayload = Buffer.from("PK\x03\x04signed-zxp-archive-bytes", "utf8");

      let observedTempCertPath = "";
      let observedTempDir = "";
      let observedArgs: string[] = [];

      const execFileImpl = vi.fn<ExecFileImpl>(async (file, args) => {
        expect(file).toBe(path.resolve(binaryPath));
        observedArgs = [...args];
        observedTempCertPath = args[3] ?? "";
        observedTempDir = path.dirname(observedTempCertPath);

        // Temp .p12 must exist and contain exact decoded bytes while ZXPSignCmd runs
        expect(await readFile(observedTempCertPath)).toEqual(certBytes);
        if (process.platform !== "win32") {
          const st = await stat(observedTempCertPath);
          expect(st.mode & 0o777).toBe(0o600);
        }

        await writeFile(args[2] ?? "", zxpPayload);
        return { stdout: "Signed successfully", stderr: "" };
      });

      const result = await mod.signCepBundle({
        sourceDir,
        outputZxpPath,
        certBase64,
        certPassword,
        zxpSignCmdPath: binaryPath,
        expectedZxpSha256: binarySha256,
        execFileImpl,
      });

      expect(execFileImpl).toHaveBeenCalledTimes(1);
      expect(execFileImpl.mock.calls[0]?.[2]?.shell).toBe(false);
      expect(observedArgs).toEqual([
        "-sign",
        path.resolve(sourceDir),
        path.resolve(outputZxpPath),
        observedTempCertPath,
        certPassword,
        "-tsa",
        "http://timestamp.digicert.com",
      ]);

      expect(result).toEqual({
        signed: true,
        mode: "signed_zxp",
        sourceDir: path.resolve(sourceDir),
        outputZxpPath: path.resolve(outputZxpPath),
        zxpSha256: sha256Hex(zxpPayload),
        binarySha256,
        tsaUrl: "http://timestamp.digicert.com",
        warnings: [],
      });

      // Temp .p12 and its private staging dir MUST be deleted in finally
      expect(await pathExists(observedTempCertPath)).toBe(false);
      expect(await pathExists(observedTempDir)).toBe(false);
    });

    it("omits -tsa when tsaUrl is empty string or null", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath, sha256: binarySha256 } = await createMockZxpBinary(workDir);
      const outputZxpPath = path.join(workDir, "no-tsa.zxp");

      let observedArgs: string[] = [];
      const execFileImpl = vi.fn<ExecFileImpl>(async (_file, args) => {
        observedArgs = [...args];
        await writeFile(args[2] ?? "", Buffer.from("signed-without-tsa"));
        return { stdout: "", stderr: "" };
      });

      const result = await mod.signCepBundle({
        sourceDir,
        outputZxpPath,
        certBase64: Buffer.from("cert-bytes").toString("base64"),
        certPassword: "pw",
        zxpSignCmdPath: binaryPath,
        expectedZxpSha256: binarySha256,
        tsaUrl: "",
        execFileImpl,
      });

      expect(observedArgs).not.toContain("-tsa");
      expect(observedArgs).toHaveLength(5);
      expect(result.signed).toBe(true);
      if (result.signed) {
        expect(result.tsaUrl).toBeNull();
      }
    });

    it("redacts password and base64 cert from failing execFileImpl errors and cleans temp .p12", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath, sha256: binarySha256 } = await createMockZxpBinary(workDir);
      const outputZxpPath = path.join(workDir, "fail.zxp");
      const certBase64 = Buffer.from("secret-pkcs12-key-material-xyz").toString("base64");
      const certPassword = "UltraSecret/Pass+42!";
      let observedTempCertPath = "";
      let observedTempDir = "";

      const execFileImpl = vi.fn<ExecFileImpl>(async (_file, args) => {
        observedTempCertPath = args[3] ?? "";
        observedTempDir = path.dirname(observedTempCertPath);
        const rawErr = Object.assign(
          new Error(
            `ZXPSignCmd failed for ${observedTempCertPath} with password ${certPassword} and cert ${certBase64}`,
          ),
          {
            code: 1,
            cmd: `ZXPSignCmd -sign ${args[1]} ${args[2]} ${observedTempCertPath} ${certPassword}`,
            stdout: `stdout leaked ${certPassword} ${certBase64}`,
            stderr: `stderr leaked ${certPassword} (${encodeURIComponent(certPassword)}) ${observedTempCertPath}`,
            spawnargs: [...args],
          },
        );
        throw rawErr;
      });

      let caught: SanitizedProcessError | null = null;
      try {
        await mod.signCepBundle({
          sourceDir,
          outputZxpPath,
          certBase64,
          certPassword,
          zxpSignCmdPath: binaryPath,
          expectedZxpSha256: binarySha256,
          execFileImpl,
        });
      } catch (err) {
        caught = err as SanitizedProcessError;
      }

      expect(caught).not.toBeNull();
      const combined = [
        caught?.message ?? "",
        caught?.stderr ?? "",
        caught?.stdout ?? "",
        caught?.cmd ?? "",
        caught?.stack ?? "",
        ...(caught?.spawnargs ?? []),
      ].join("\n");

      expect(combined).toContain("[REDACTED]");
      expect(combined).not.toContain(certPassword);
      expect(combined).not.toContain(encodeURIComponent(certPassword));
      expect(combined).not.toContain(Buffer.from(certPassword, "utf8").toString("base64"));
      expect(combined).not.toContain(certBase64);
      expect(combined).not.toContain(observedTempCertPath);

      // Temp .p12 and temp dir MUST be removed even on error
      expect(await pathExists(observedTempCertPath)).toBe(false);
      expect(await pathExists(observedTempDir)).toBe(false);
    });

    it("supports unsigned local dev fallback when enabled, and fails closed by default", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const outputZxpPath = path.join(workDir, "dev.zxp");

      // Default (allowUnsignedFallback: false) -> fail closed
      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath,
        }),
      ).rejects.toThrow(/unsigned/i);

      // Explicit local dev fallback -> succeeds cleanly
      const fallbackResult = await mod.signCepBundle({
        sourceDir,
        outputZxpPath,
        allowUnsignedFallback: true,
      });

      expect(fallbackResult.signed).toBe(false);
      expect(fallbackResult.mode).toBe("unsigned_dev_fallback");
      expect(fallbackResult.sourceDir).toBe(path.resolve(sourceDir));
      expect(fallbackResult.outputZxpPath).toBeNull();
      expect(fallbackResult.warnings.length).toBeGreaterThan(0);
    });

    it("fails closed when CSXS/manifest.xml is missing from sourceDir", async () => {
      const mod = await loadSigner();
      const emptyDir = path.join(workDir, "empty-bundle");
      await mkdir(emptyDir, { recursive: true });

      await expect(
        mod.signCepBundle({
          sourceDir: emptyDir,
          outputZxpPath: path.join(workDir, "bad.zxp"),
          allowUnsignedFallback: true,
        }),
      ).rejects.toThrow(/manifest\.xml/i);
    });
  });

  describe("CLI subprocess interface", () => {
    it("exits 0 with valid JSON on --allow-unsigned-fallback --json when secrets are absent", async () => {
      const sourceDir = await createMockCepBundle(workDir);
      const outputZxpPath = path.join(workDir, "cli-fallback.zxp");

      const res = runCliSubprocess([
        "--source",
        sourceDir,
        "--out",
        outputZxpPath,
        "--allow-unsigned-fallback",
        "--json",
      ]);

      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout) as UnsignedFallbackResult;
      expect(parsed.signed).toBe(false);
      expect(parsed.mode).toBe("unsigned_dev_fallback");
      expect(parsed.outputZxpPath).toBeNull();
    });

    it("exits 1 when unsigned fallback is off and secrets/binary are absent", async () => {
      const sourceDir = await createMockCepBundle(workDir);
      const outputZxpPath = path.join(workDir, "cli-strict.zxp");

      const res = runCliSubprocess(["--source", sourceDir, "--out", outputZxpPath, "--json"]);
      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.stderr) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/certificate|ZXPSignCmd/i);
    });

    it("exits 2 on invalid CLI arguments", async () => {
      const missingArgs = runCliSubprocess(["--out", path.join(workDir, "x.zxp")]);
      expect(missingArgs.exitCode).toBe(2);

      const unknownFlag = runCliSubprocess([
        "--source",
        workDir,
        "--out",
        path.join(workDir, "x.zxp"),
        "--not-a-real-flag",
      ]);
      expect(unknownFlag.exitCode).toBe(2);
    });

    it("never leaks env password or base64 cert in CLI stderr when verification fails", async () => {
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath } = await createMockZxpBinary(workDir);
      const secretPass = "CliEnvSecret!987";
      const secretB64 = Buffer.from("cli-env-pkcs12-secret").toString("base64");

      const res = runCliSubprocess(
        ["--source", sourceDir, "--out", path.join(workDir, "cli-badhash.zxp"), "--json"],
        {
          PULSE_CEP_CERT_P12_BASE64: secretB64,
          PULSE_CEP_CERT_PASSWORD: secretPass,
          PULSE_ZXPSIGNCMD_PATH: binaryPath,
          PULSE_ZXPSIGNCMD_SHA256: "0".repeat(64),
        },
      );

      expect(res.exitCode).toBe(1);
      const parsed = JSON.parse(res.stderr) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toMatch(/SHA-256 mismatch/i);
      expect(res.stdout).not.toContain(secretPass);
      expect(res.stdout).not.toContain(secretB64);
      expect(res.stderr).not.toContain(secretPass);
      expect(res.stderr).not.toContain(secretB64);
    });
  });

  describe("additional edge cases", () => {
    it("supports local certPath with allowUnpinnedBinary opt-out and does not delete caller cert", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir, "com.pulse.ae");
      const { binaryPath, sha256: binarySha256 } = await createMockZxpBinary(workDir);
      const localCertPath = path.join(workDir, "dev.p12");
      await writeFile(localCertPath, Buffer.from("local-p12-data"));
      const outputZxpPath = path.join(workDir, "com.pulse.ae.zxp");

      const execFileImpl = vi.fn<ExecFileImpl>(async (_file, args) => {
        expect(args[3]).toBe(path.resolve(localCertPath));
        await writeFile(args[2] ?? "", Buffer.from("signed-ae-zxp"));
        return { stdout: "", stderr: "" };
      });

      const result = await mod.signCepBundle({
        sourceDir,
        outputZxpPath,
        certPath: localCertPath,
        certPassword: "local-dev-password",
        zxpSignCmdPath: binaryPath,
        allowUnpinnedBinary: true,
        execFileImpl,
      });

      expect(result.signed).toBe(true);
      if (result.signed) {
        expect(result.binarySha256).toBe(binarySha256);
      }
      // Caller's local .p12 must NOT be deleted
      expect(await pathExists(localCertPath)).toBe(true);
    });

    it("fails closed when certPassword is missing, output ZXP is empty, or paths contain NUL bytes", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath, sha256: binarySha256 } = await createMockZxpBinary(workDir);

      await expect(
        mod.signCepBundle({
          sourceDir: `${sourceDir}\0bad`,
          outputZxpPath: path.join(workDir, "x.zxp"),
          allowUnsignedFallback: true,
        }),
      ).rejects.toThrow(/NUL/i);

      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath: path.join(workDir, "missing-pw.zxp"),
          certBase64: Buffer.from("cert").toString("base64"),
          zxpSignCmdPath: binaryPath,
          expectedZxpSha256: binarySha256,
        }),
      ).rejects.toThrow(/password/i);

      const emptyOutputExec = vi.fn<ExecFileImpl>(async (_file, args) => {
        await writeFile(args[2] ?? "", Buffer.alloc(0));
        return { stdout: "", stderr: "" };
      });

      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath: path.join(workDir, "empty.zxp"),
          certBase64: Buffer.from("cert").toString("base64"),
          certPassword: "pw",
          zxpSignCmdPath: binaryPath,
          expectedZxpSha256: binarySha256,
          execFileImpl: emptyOutputExec,
        }),
      ).rejects.toThrow(/empty|non-empty/i);
    });

    it("preserves an existing .zxp at outputZxpPath when certBase64 is malformed or certPath is missing", async () => {
      const mod = await loadSigner();
      const sourceDir = await createMockCepBundle(workDir);
      const { binaryPath, sha256: binarySha256 } = await createMockZxpBinary(workDir);
      const outputZxpPath = path.join(workDir, "existing-valid.zxp");
      const originalBytes = Buffer.from("PK\x03\x04previous-valid-signed-zxp", "utf8");
      await writeFile(outputZxpPath, originalBytes);

      const execFileImpl = vi.fn<ExecFileImpl>();

      // Case 1: malformed base64 certificate payload
      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath,
          certBase64: "!!!not-valid-base64!!!",
          certPassword: "pw",
          zxpSignCmdPath: binaryPath,
          expectedZxpSha256: binarySha256,
          execFileImpl,
        }),
      ).rejects.toThrow(/base64/i);

      expect(await pathExists(outputZxpPath)).toBe(true);
      expect(await readFile(outputZxpPath)).toEqual(originalBytes);
      expect(execFileImpl).not.toHaveBeenCalled();

      // Case 2: missing certPath on disk
      await expect(
        mod.signCepBundle({
          sourceDir,
          outputZxpPath,
          certPath: path.join(workDir, "does-not-exist.p12"),
          certPassword: "pw",
          zxpSignCmdPath: binaryPath,
          expectedZxpSha256: binarySha256,
          execFileImpl,
        }),
      ).rejects.toThrow(/ENOENT|no such file/i);

      expect(await pathExists(outputZxpPath)).toBe(true);
      expect(await readFile(outputZxpPath)).toEqual(originalBytes);
      expect(execFileImpl).not.toHaveBeenCalled();
    });
  });
});
