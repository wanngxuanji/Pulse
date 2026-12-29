import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PulseError } from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  MacOsKeychainSecretStore,
  WindowsDpapiSecretStore,
  createPlatformSecretStore,
  type SecurityCommandRunner,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pulse-keychain-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function expectPulseError(
  fn: () => unknown | Promise<unknown>,
  expectedCode: PulseError["code"],
): Promise<PulseError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PulseError);
    const pulseErr = err as PulseError;
    expect(pulseErr.code).toBe(expectedCode);
    return pulseErr;
  }
  throw new Error(`Expected PulseError(${expectedCode}) to be thrown`);
}

interface SecurityCall {
  args: string[];
  stdin?: string;
}

function createFakeMacKeychainRunner(): {
  calls: SecurityCall[];
  entries: Map<string, string>;
  runSecurity: SecurityCommandRunner;
} {
  const calls: SecurityCall[] = [];
  const entries = new Map<string, string>();

  const runSecurity: SecurityCommandRunner = async (args, stdin) => {
    calls.push({ args: [...args], ...(stdin !== undefined ? { stdin } : {}) });

    if (args.length === 1 && args[0] === "-i") {
      const line = (stdin ?? "").trim();
      const match =
        /^add-generic-password\s+-U\s+-s\s+"([^"]+)"\s+-a\s+"([^"]+)"\s+-w\s+"([0-9a-fA-F]+)"$/.exec(
          line,
        );
      if (!match) {
        return { stdout: "", stderr: `syntax error in stdin: ${line}`, exitCode: 2 };
      }
      const [, service, account, secretHex] = match;
      entries.set(`${service}\0${account}`, secretHex!);
      return { stdout: "", stderr: "", exitCode: 0 };
    }

    if (args[0] === "find-generic-password") {
      const sIdx = args.indexOf("-s");
      const aIdx = args.indexOf("-a");
      const service = sIdx >= 0 ? args[sIdx + 1] : undefined;
      const account = aIdx >= 0 ? args[aIdx + 1] : undefined;
      const key = `${service}\0${account}`;
      const found = entries.get(key);
      if (found === undefined) {
        return {
          stdout: "",
          stderr:
            "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
          exitCode: 44,
        };
      }
      return { stdout: `${found}\n`, stderr: "", exitCode: 0 };
    }

    if (args[0] === "delete-generic-password") {
      const sIdx = args.indexOf("-s");
      const aIdx = args.indexOf("-a");
      const service = sIdx >= 0 ? args[sIdx + 1] : undefined;
      const account = aIdx >= 0 ? args[aIdx + 1] : undefined;
      const key = `${service}\0${account}`;
      if (!entries.has(key)) {
        return {
          stdout: "",
          stderr:
            "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
          exitCode: 44,
        };
      }
      entries.delete(key);
      return { stdout: "", stderr: "", exitCode: 0 };
    }

    return { stdout: "", stderr: `unexpected command: ${args.join(" ")}`, exitCode: 1 };
  };

  return { calls, entries, runSecurity };
}

describe("MacOsKeychainSecretStore (Review Focus #4)", () => {
  it("writes secrets exclusively via security -i stdin (never argv), retrieves exact Buffer, indexes zero secrets on disk, and revokes cleanly", async () => {
    const indexDir = await makeTempDir("pulse-kc-index-");
    const fake = createFakeMacKeychainRunner();
    const store = new MacOsKeychainSecretStore({
      indexDir,
      platform: "darwin",
      runSecurity: fake.runSecurity,
    });

    const prSecret = randomBytes(32);
    const aeSecret = randomBytes(32);
    const prHex = prSecret.toString("hex");
    const aeHex = aeSecret.toString("hex");

    await store.saveAgentSecret("premiere", "claude-main", prSecret);
    await store.saveAgentSecret("after-effects", "codex-ae", aeSecret);
    await store.saveAgentSecret("premiere", "antigravity-1", randomBytes(32));

    // Verify ZERO secret bytes ever appeared in process argv
    for (const call of fake.calls) {
      const joinedArgs = call.args.join(" ");
      expect(joinedArgs).not.toContain(prHex);
      expect(joinedArgs).not.toContain(aeHex);
      expect(joinedArgs).not.toContain(prSecret.toString("base64"));
      expect(joinedArgs).not.toContain(aeSecret.toString("base64"));
    }

    // Save call must invoke security -i with stdin batch line targeting com.pulse.mcp.<app>
    expect(fake.calls[0]?.args).toEqual(["-i"]);
    expect(fake.calls[0]?.stdin).toBe(
      `add-generic-password -U -s "com.pulse.mcp.premiere" -a "claude-main" -w "${prHex}"\n`,
    );

    // Retrieve exact buffers
    const loadedPr = await store.getAgentSecret("premiere", "claude-main");
    const loadedAe = await store.getAgentSecret("after-effects", "codex-ae");
    expect(loadedPr?.equals(prSecret)).toBe(true);
    expect(loadedAe?.equals(aeSecret)).toBe(true);

    // listAgentIds returns sorted unique per-app client IDs
    expect(await store.listAgentIds("premiere")).toEqual(["antigravity-1", "claude-main"]);
    expect(await store.listAgentIds("after-effects")).toEqual(["codex-ae"]);

    // index.json must contain ONLY { version: 1, slots: { ... } } and ZERO secret material
    const rawIndex = await readFile(path.join(indexDir, "index.json"), "utf8");
    expect(rawIndex).not.toContain(prHex);
    expect(rawIndex).not.toContain(aeHex);
    expect(rawIndex).not.toContain(prSecret.toString("base64"));
    expect(rawIndex).not.toContain(aeSecret.toString("base64"));
    expect(JSON.parse(rawIndex)).toEqual({
      version: 1,
      slots: {
        premiere: ["antigravity-1", "claude-main"],
        "after-effects": ["codex-ae"],
      },
    });

    // Revoke deletes item and updates index
    const callsBeforeHas = fake.calls.length;
    expect(await store.hasAgentSecret("premiere", "claude-main")).toBe(true);
    expect(await store.hasAgentSecret("premiere", "unknown-client")).toBe(false);
    expect(await store.hasAgentSecret("after-effects", "claude-main")).toBe(false);
    // hasAgentSecret must check slot index with zero /usr/bin/security subprocess spawns
    expect(fake.calls.length).toBe(callsBeforeHas);

    expect(await store.revokeAgentSecret("premiere", "claude-main")).toBe(true);
    expect(await store.hasAgentSecret("premiere", "claude-main")).toBe(false);
    expect(await store.revokeAgentSecret("premiere", "claude-main")).toBe(false);
    expect(await store.getAgentSecret("premiere", "claude-main")).toBeNull();
    expect(await store.listAgentIds("premiere")).toEqual(["antigravity-1"]);
  });

  it("maps exit code 44 (errSecItemNotFound) to null in getAgentSecret and false in revokeAgentSecret, reconciling stale index entries", async () => {
    const indexDir = await makeTempDir("pulse-kc-44-");
    const fake = createFakeMacKeychainRunner();
    const store = new MacOsKeychainSecretStore({
      indexDir,
      platform: "darwin",
      runSecurity: fake.runSecurity,
    });

    // Missing item returns null / false directly
    expect(await store.getAgentSecret("premiere", "missing-client")).toBeNull();
    expect(await store.revokeAgentSecret("premiere", "missing-client")).toBe(false);

    // Seed stale entries in index.json that do not exist in Keychain (simulating manual deletion in Keychain Access.app)
    await writeFile(
      path.join(indexDir, "index.json"),
      JSON.stringify({
        version: 1,
        slots: {
          premiere: ["stale-get", "stale-revoke"],
        },
      }),
      "utf8",
    );

    expect(await store.getAgentSecret("premiere", "stale-get")).toBeNull();
    expect(await store.listAgentIds("premiere")).toEqual(["stale-revoke"]);

    expect(await store.revokeAgentSecret("premiere", "stale-revoke")).toBe(false);
    expect(await store.listAgentIds("premiere")).toEqual([]);
  });

  it("scrubs raw hex secret bytes from failing security command error messages", async () => {
    const indexDir = await makeTempDir("pulse-kc-scrub-");
    const secret = randomBytes(32);
    const secretHex = secret.toString("hex");

    const storeNonZero = new MacOsKeychainSecretStore({
      indexDir,
      platform: "darwin",
      runSecurity: async () => ({
        stdout: "",
        stderr: `security: error adding item with -w "${secretHex}" (upper: ${secretHex.toUpperCase()})`,
        exitCode: 36,
      }),
    });

    const err1 = await expectPulseError(
      () => storeNonZero.saveAgentSecret("premiere", "agent-1", secret),
      "ERR_HOST_EXECUTION",
    );
    expect(err1.message).not.toContain(secretHex);
    expect(err1.message).not.toContain(secretHex.toUpperCase());

    const storeThrow = new MacOsKeychainSecretStore({
      indexDir,
      platform: "darwin",
      runSecurity: async () => {
        throw new Error(`spawn failed while piping ${secretHex}`);
      },
    });

    const err2 = await expectPulseError(
      () => storeThrow.saveAgentSecret("after-effects", "agent-2", secret),
      "ERR_HOST_EXECUTION",
    );
    expect(err2.message).not.toContain(secretHex);
  });

  it("rejects invalid clientId and empty secrets with ERR_INVALID_PARAMS without invoking security", async () => {
    const indexDir = await makeTempDir("pulse-kc-invalid-");
    const fake = createFakeMacKeychainRunner();
    const store = new MacOsKeychainSecretStore({
      indexDir,
      platform: "darwin",
      runSecurity: fake.runSecurity,
    });

    for (const badId of ["../evil", "bad id", 'a"b', "a\nb", "", ".."]) {
      await expectPulseError(
        () => store.saveAgentSecret("premiere", badId, randomBytes(32)),
        "ERR_INVALID_PARAMS",
      );
      await expectPulseError(() => store.getAgentSecret("premiere", badId), "ERR_INVALID_PARAMS");
      await expectPulseError(
        () => store.revokeAgentSecret("premiere", badId),
        "ERR_INVALID_PARAMS",
      );
    }

    await expectPulseError(
      () => store.saveAgentSecret("premiere", "valid-id", Buffer.alloc(0)),
      "ERR_INVALID_PARAMS",
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("refuses to execute /usr/bin/security when platform is not darwin", async () => {
    const indexDir = await makeTempDir("pulse-kc-nonmac-");
    const store = new MacOsKeychainSecretStore({
      indexDir,
      platform: "linux",
    });

    await expectPulseError(
      () => store.saveAgentSecret("premiere", "agent-1", randomBytes(32)),
      "ERR_HOST_EXECUTION",
    );
    await expectPulseError(() => store.getAgentSecret("premiere", "agent-1"), "ERR_HOST_EXECUTION");
    await expectPulseError(
      () => store.revokeAgentSecret("premiere", "agent-1"),
      "ERR_HOST_EXECUTION",
    );
  });
});

describe("createPlatformSecretStore", () => {
  it("selects WindowsDpapiSecretStore on win32, MacOsKeychainSecretStore on darwin, and throws ERR_DEPENDENCY_MISSING on linux", async () => {
    const tmpDir = await makeTempDir("pulse-platform-store-");

    const winStore = createPlatformSecretStore({
      platform: "win32",
      windowsOptions: { storageDir: tmpDir },
    });
    expect(winStore).toBeInstanceOf(WindowsDpapiSecretStore);

    const macStore = createPlatformSecretStore({
      platform: "darwin",
      macosOptions: { indexDir: tmpDir },
    });
    expect(macStore).toBeInstanceOf(MacOsKeychainSecretStore);

    await expectPulseError(
      () => createPlatformSecretStore({ platform: "linux" }),
      "ERR_DEPENDENCY_MISSING",
    );
  });
});
