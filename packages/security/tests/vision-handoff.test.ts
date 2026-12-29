import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PulseError, VISION_HANDOFF_DIR_NAME } from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VISION_HANDOFF_MAX_BYTES,
  DEFAULT_VISION_HANDOFF_TTL_MS,
  getDefaultVisionHandoffDir,
  readAndConsumeVisionHandoffFile,
  sweepStaleVisionHandoffFiles,
  writeVisionHandoffFile,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pulse-vision-handoff-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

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
    expect(pulseErr.cause).toBeUndefined();
    return pulseErr;
  }
  throw new Error(`Expected PulseError(${expectedCode}) to be thrown`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("@pulse/security hardened loopback vision handoff", () => {
  it("exports defaults and resolves default handoff directory", () => {
    expect(DEFAULT_VISION_HANDOFF_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(DEFAULT_VISION_HANDOFF_TTL_MS).toBe(5 * 60 * 1000);
    expect(getDefaultVisionHandoffDir()).toBe(path.join(tmpdir(), VISION_HANDOFF_DIR_NAME));
    expect(getDefaultVisionHandoffDir("/custom/tmp")).toBe(
      path.join("/custom/tmp", VISION_HANDOFF_DIR_NAME),
    );
  });

  it("writes atomically, verifies SHA-256, returns exact bytes, and consumes the temp file", async () => {
    const root = await makeTempDir();
    const handoffDir = path.join(root, VISION_HANDOFF_DIR_NAME);
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const written = await writeVisionHandoffFile(payload, {
      handoffDir,
      extension: "png",
    });

    expect(written.sha256).toBe(expectedSha);
    expect(written.byteLength).toBe(payload.byteLength);
    expect(path.basename(written.framePath)).toMatch(/^pulse-frame-[0-9a-f-]+\.png$/i);
    expect(await fileExists(written.framePath)).toBe(true);

    const consumed = await readAndConsumeVisionHandoffFile(written.framePath, written.sha256, {
      handoffDir,
    });
    expect(consumed.equals(payload)).toBe(true);
    expect(await fileExists(written.framePath)).toBe(false);

    // Re-reading consumed file fails cleanly with ERR_HOST_EXECUTION
    await expectPulseError(
      () =>
        readAndConsumeVisionHandoffFile(written.framePath, written.sha256, {
          handoffDir,
        }),
      "ERR_HOST_EXECUTION",
    );
  });

  it("supports jpeg extension and rejects SHA-256 mismatch while still deleting the tampered file", async () => {
    const root = await makeTempDir();
    const handoffDir = path.join(root, VISION_HANDOFF_DIR_NAME);
    const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    const written = await writeVisionHandoffFile(payload, {
      handoffDir,
      extension: "jpeg",
    });
    expect(path.basename(written.framePath)).toMatch(/^pulse-frame-[0-9a-f-]+\.jpeg$/i);

    // Tamper with the in-dir handoff file before consumption
    await writeFile(written.framePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xde, 0xad]));

    await expectPulseError(
      () =>
        readAndConsumeVisionHandoffFile(written.framePath, written.sha256, {
          handoffDir,
        }),
      "ERR_AUTH_INVALID",
    );

    // Tampered in-dir handoff file must still be deleted on verification failure
    expect(await fileExists(written.framePath)).toBe(false);
  });

  it("rejects path traversal, arbitrary external files, bad filenames, and symlinks without unlinking external targets", async () => {
    const root = await makeTempDir();
    const handoffDir = path.join(root, VISION_HANDOFF_DIR_NAME);
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });

    const externalPayload = Buffer.from("sensitive-external-data");
    const externalSha = createHash("sha256").update(externalPayload).digest("hex");

    const outsidePath = path.join(root, "outside.png");
    await writeFile(outsidePath, externalPayload);

    // Even an external file with a valid pulse-frame-* filename must be rejected and preserved
    const outsidePulseNamedPath = path.join(
      root,
      "pulse-frame-11111111-2222-4333-8444-555555555555.png",
    );
    await writeFile(outsidePulseNamedPath, externalPayload);

    // 1. Path traversal via ../outside.png
    const traversalPath = path.join(handoffDir, "..", "outside.png");
    await expectPulseError(
      () => readAndConsumeVisionHandoffFile(traversalPath, externalSha, { handoffDir }),
      "ERR_PERMISSION_DENIED",
    );
    expect(await fileExists(outsidePath)).toBe(true);
    expect((await readFile(outsidePath)).equals(externalPayload)).toBe(true);

    // 2. Arbitrary external file path (even with valid pulse-frame-* basename)
    await expectPulseError(
      () => readAndConsumeVisionHandoffFile(outsidePulseNamedPath, externalSha, { handoffDir }),
      "ERR_PERMISSION_DENIED",
    );
    expect(await fileExists(outsidePulseNamedPath)).toBe(true);

    // 3. Bad filename prefix inside handoffDir must be rejected and preserved
    const badPrefixPath = path.join(handoffDir, "not-pulse-frame.png");
    await writeFile(badPrefixPath, externalPayload);
    await expectPulseError(
      () => readAndConsumeVisionHandoffFile(badPrefixPath, externalSha, { handoffDir }),
      "ERR_PERMISSION_DENIED",
    );
    expect(await fileExists(badPrefixPath)).toBe(true);

    // 4. Nested subdirectory inside handoffDir must be rejected and preserved
    const nestedDir = path.join(handoffDir, "nested");
    await mkdir(nestedDir, { recursive: true });
    const nestedFile = path.join(nestedDir, "pulse-frame-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png");
    await writeFile(nestedFile, externalPayload);
    await expectPulseError(
      () => readAndConsumeVisionHandoffFile(nestedFile, externalSha, { handoffDir }),
      "ERR_PERMISSION_DENIED",
    );
    expect(await fileExists(nestedFile)).toBe(true);

    // 5. Symlink inside handoffDir pointing outside handoffDir must be rejected without deleting target or symlink
    const symlinkPath = path.join(
      handoffDir,
      "pulse-frame-99999999-8888-4777-8666-555555555555.png",
    );
    let fileSymlinkCreated = false;
    try {
      await symlink(outsidePath, symlinkPath, "file");
      fileSymlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
        throw err;
      }
    }

    if (fileSymlinkCreated) {
      await expectPulseError(
        () => readAndConsumeVisionHandoffFile(symlinkPath, externalSha, { handoffDir }),
        "ERR_PERMISSION_DENIED",
      );
      expect(await fileExists(outsidePath)).toBe(true);
      expect(await fileExists(symlinkPath)).toBe(true);
    }

    // Also test a directory junction / symlink escaping handoffDir (works without admin on Windows)
    const outsideDir = path.join(root, "outside-dir");
    await mkdir(outsideDir, { recursive: true });
    const outsideDirFile = path.join(
      outsideDir,
      "pulse-frame-77777777-6666-4555-8444-333333333333.png",
    );
    await writeFile(outsideDirFile, externalPayload);
    const dirLinkPath = path.join(handoffDir, "escape-dir");
    await symlink(outsideDir, dirLinkPath, process.platform === "win32" ? "junction" : "dir");
    const viaDirLink = path.join(
      dirLinkPath,
      "pulse-frame-77777777-6666-4555-8444-333333333333.png",
    );
    await expectPulseError(
      () => readAndConsumeVisionHandoffFile(viaDirLink, externalSha, { handoffDir }),
      "ERR_PERMISSION_DENIED",
    );
    expect(await fileExists(outsideDirFile)).toBe(true);
  });

  it("rejects oversized or empty payloads on write and read, and invalid params", async () => {
    const root = await makeTempDir();
    const handoffDir = path.join(root, VISION_HANDOFF_DIR_NAME);

    // Empty write rejected with ERR_INVALID_PARAMS
    await expectPulseError(
      () => writeVisionHandoffFile(Buffer.alloc(0), { handoffDir }),
      "ERR_INVALID_PARAMS",
    );

    // Oversized write rejected with ERR_INVALID_PARAMS
    await expectPulseError(
      () => writeVisionHandoffFile(Buffer.alloc(64, 0xab), { handoffDir, maxBytes: 32 }),
      "ERR_INVALID_PARAMS",
    );

    // Oversized read rejected with ERR_HOST_EXECUTION and deletes in-dir handoff file
    const written = await writeVisionHandoffFile(Buffer.alloc(64, 0xcd), {
      handoffDir,
      maxBytes: 128,
    });
    await expectPulseError(
      () =>
        readAndConsumeVisionHandoffFile(written.framePath, written.sha256, {
          handoffDir,
          maxBytes: 32,
        }),
      "ERR_HOST_EXECUTION",
    );
    expect(await fileExists(written.framePath)).toBe(false);

    // Invalid SHA-256 and NUL byte in framePath rejected with ERR_INVALID_PARAMS
    const written2 = await writeVisionHandoffFile(Buffer.from("valid"), { handoffDir });
    await expectPulseError(
      () => readAndConsumeVisionHandoffFile(written2.framePath, "bad-sha", { handoffDir }),
      "ERR_INVALID_PARAMS",
    );
    await expectPulseError(
      () =>
        readAndConsumeVisionHandoffFile(`${written2.framePath}\0.png`, written2.sha256, {
          handoffDir,
        }),
      "ERR_INVALID_PARAMS",
    );
    expect(await fileExists(written2.framePath)).toBe(true);
  });

  it("sweeps stale pulse-frame files including .tmp while preserving fresh and non-pulse files", async () => {
    const root = await makeTempDir();
    const missingDir = path.join(root, "does-not-exist");
    expect(await sweepStaleVisionHandoffFiles({ handoffDir: missingDir })).toBe(0);

    const handoffDir = path.join(root, VISION_HANDOFF_DIR_NAME);
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 10 * 60 * 1000);
    const freshTime = new Date(nowMs - 10 * 1000);

    const stalePng = path.join(handoffDir, "pulse-frame-11111111-1111-4111-8111-111111111111.png");
    const staleTmp = path.join(handoffDir, "pulse-frame-22222222-2222-4222-8222-222222222222.tmp");
    const freshPng = path.join(handoffDir, "pulse-frame-33333333-3333-4333-8333-333333333333.png");
    const nonPulseOld = path.join(handoffDir, "keep-me.png");

    await writeFile(stalePng, Buffer.from("old-png"));
    await writeFile(staleTmp, Buffer.from("old-tmp"));
    await writeFile(freshPng, Buffer.from("fresh-png"));
    await writeFile(nonPulseOld, Buffer.from("unrelated"));

    await utimes(stalePng, oldTime, oldTime);
    await utimes(staleTmp, oldTime, oldTime);
    await utimes(freshPng, freshTime, freshTime);
    await utimes(nonPulseOld, oldTime, oldTime);

    const deletedCount = await sweepStaleVisionHandoffFiles({
      handoffDir,
      maxAgeMs: 5 * 60 * 1000,
      nowMs,
    });

    expect(deletedCount).toBe(2);
    expect(await fileExists(stalePng)).toBe(false);
    expect(await fileExists(staleTmp)).toBe(false);
    expect(await fileExists(freshPng)).toBe(true);
    expect(await fileExists(nonPulseOld)).toBe(true);
  });

  it("skips symlinked entries in sweepStaleVisionHandoffFiles and rejects symlinked or lax handoffDir", async () => {
    const root = await makeTempDir();
    const handoffDir = path.join(root, VISION_HANDOFF_DIR_NAME);
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });

    const externalTarget = path.join(root, "external-target.png");
    const externalDir = path.join(root, "external-dir");
    await writeFile(externalTarget, Buffer.from("do-not-delete"));
    await mkdir(externalDir, { recursive: true });

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 10 * 60 * 1000);
    await utimes(externalTarget, oldTime, oldTime);

    // Directory junction / symlink named like a stale pulse-frame file inside handoffDir
    const dirLinkEntry = path.join(
      handoffDir,
      "pulse-frame-44444444-4444-4444-8444-444444444444.png",
    );
    await symlink(externalDir, dirLinkEntry, process.platform === "win32" ? "junction" : "dir");

    // File symlink named like a stale pulse-frame file inside handoffDir (when OS permits)
    const fileLinkEntry = path.join(
      handoffDir,
      "pulse-frame-55555555-5555-4555-8555-555555555555.png",
    );
    let fileSymlinkCreated = false;
    try {
      await symlink(externalTarget, fileLinkEntry, "file");
      fileSymlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
        throw err;
      }
    }

    // Use maxAgeMs: 0 so any non-symlink regular file would be swept immediately
    const swept = await sweepStaleVisionHandoffFiles({
      handoffDir,
      maxAgeMs: 0,
      nowMs: nowMs + 60_000,
    });
    expect(swept).toBe(0);
    expect(await fileExists(externalTarget)).toBe(true);
    expect(await fileExists(externalDir)).toBe(true);
    expect(await fileExists(dirLinkEntry)).toBe(true);
    if (fileSymlinkCreated) {
      expect(await fileExists(fileLinkEntry)).toBe(true);
    }

    // Symlinked/junctioned handoffDir itself must be rejected with ERR_PERMISSION_DENIED
    const symlinkedHandoffDir = path.join(root, "symlink-handoff-dir");
    await symlink(
      externalDir,
      symlinkedHandoffDir,
      process.platform === "win32" ? "junction" : "dir",
    );

    await expectPulseError(
      () => writeVisionHandoffFile(Buffer.from("payload"), { handoffDir: symlinkedHandoffDir }),
      "ERR_PERMISSION_DENIED",
    );

    const fakeFrameInLinkedDir = path.join(
      symlinkedHandoffDir,
      "pulse-frame-66666666-6666-4666-8666-666666666666.png",
    );
    await expectPulseError(
      () =>
        readAndConsumeVisionHandoffFile(fakeFrameInLinkedDir, "a".repeat(64), {
          handoffDir: symlinkedHandoffDir,
        }),
      "ERR_PERMISSION_DENIED",
    );

    await expectPulseError(
      () => sweepStaleVisionHandoffFiles({ handoffDir: symlinkedHandoffDir }),
      "ERR_PERMISSION_DENIED",
    );

    // On POSIX, group/world-accessible handoffDir must be rejected by read and sweep
    if (process.platform !== "win32") {
      await chmod(handoffDir, 0o755);
      const dummyFrame = path.join(
        handoffDir,
        "pulse-frame-77777777-7777-4777-8777-777777777777.png",
      );
      await writeFile(dummyFrame, Buffer.from("abc"));
      await expectPulseError(
        () => readAndConsumeVisionHandoffFile(dummyFrame, "a".repeat(64), { handoffDir }),
        "ERR_PERMISSION_DENIED",
      );
      await expectPulseError(
        () => sweepStaleVisionHandoffFiles({ handoffDir }),
        "ERR_PERMISSION_DENIED",
      );
    }
  });

  it("rejects external and UNC paths lexically before any lstat/SMB syscall", async () => {
    const root = await makeTempDir("pulse-vision-unc-");
    const handoffDir = path.join(root, "handoff");
    await mkdir(handoffDir, { recursive: true, mode: 0o700 });

    const started = Date.now();
    await expectPulseError(
      () =>
        readAndConsumeVisionHandoffFile(
          "\\\\192.0.2.1\\share\\pulse-frame-88888888-8888-4888-8888-888888888888.png",
          "a".repeat(64),
          { handoffDir },
        ),
      "ERR_PERMISSION_DENIED",
    );
    // Must reject immediately without waiting for any network/SMB timeout.
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
