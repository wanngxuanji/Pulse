import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PulseError } from "@pulse/protocol";
import {
  MAX_JSON_PLAN_BYTES,
  assertNoClobberOutputPath,
  decodeStrictUtf8,
  parseBoundedJsonPlan,
  resolveNoClobberOutputPath,
  stageAndPublishFile,
  validateResolutionMatch,
  type CanvasResolution,
  type MediaResolutionSource,
} from "../src/index.js";

describe("decodeStrictUtf8", () => {
  it("decodes valid ASCII, Unicode, Vietnamese, emoji, and strips a single leading UTF-8 BOM", () => {
    const sample = "Xin chào thế giới — Pulse v1.5 🎬✨🚀";
    expect(decodeStrictUtf8(Buffer.from(sample, "utf8"))).toBe(sample);
    expect(decodeStrictUtf8(new TextEncoder().encode(sample))).toBe(sample);

    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample, "utf8")]);
    expect(decodeStrictUtf8(withBom)).toBe(sample);
  });

  it("rejects invalid UTF-8 byte sequences with ERR_INVALID_PARAMS", () => {
    const invalidSequences: Array<[string, Uint8Array]> = [
      ["lone continuation byte 0x80", new Uint8Array([0x80])],
      ["truncated 3-byte sequence 0xE2 0x82", new Uint8Array([0xe2, 0x82])],
      ["overlong encoding 0xC0 0xAF", new Uint8Array([0xc0, 0xaf])],
      ["UTF-16 surrogate bytes 0xED 0xA0 0x80", new Uint8Array([0xed, 0xa0, 0x80])],
      ["invalid byte embedded in ASCII", new Uint8Array([0x61, 0x62, 0xff, 0x63])],
    ];

    for (const [_label, bytes] of invalidSequences) {
      let caught: unknown;
      try {
        decodeStrictUtf8(bytes);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PulseError);
      expect((caught as PulseError).code).toBe("ERR_INVALID_PARAMS");
      expect((caught as PulseError).message).toMatch(/UTF-8/i);
    }
  });

  it("rejects embedded NUL bytes with ERR_INVALID_PARAMS", () => {
    const withNul = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x00, 0x7d]);
    let caught: unknown;
    try {
      decodeStrictUtf8(withNul);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PulseError);
    expect((caught as PulseError).code).toBe("ERR_INVALID_PARAMS");
    expect((caught as PulseError).message).toMatch(/NUL/i);
  });
});

describe("parseBoundedJsonPlan", () => {
  it("exports MAX_JSON_PLAN_BYTES as exactly 2 MiB", () => {
    expect(MAX_JSON_PLAN_BYTES).toBe(2 * 1024 * 1024);
  });

  it("parses valid bounded JSON from string, Buffer, and Uint8Array and applies optional validator", () => {
    const payload = { version: 1, title: "Bản dựng v1.5 🎬", fps: 30 };
    const json = JSON.stringify(payload);

    expect(parseBoundedJsonPlan(json)).toEqual(payload);
    expect(parseBoundedJsonPlan(Buffer.from(json, "utf8"))).toEqual(payload);
    expect(parseBoundedJsonPlan(new TextEncoder().encode(json))).toEqual(payload);

    const validated = parseBoundedJsonPlan(json, {
      validate: (value) => {
        const obj = value as { title: string; fps: number };
        return { label: `${obj.title}@${obj.fps}` };
      },
    });
    expect(validated).toEqual({ label: "Bản dựng v1.5 🎬@30" });
  });

  it("rejects payloads exceeding MAX_JSON_PLAN_BYTES or custom maxBytes BEFORE UTF-8 decoding or JSON parsing", () => {
    // Deliberately malformed non-UTF-8 buffer larger than 2 MiB:
    // size check must fire first and cite exact byteLength and cap.
    const oversizedBytes = Buffer.alloc(MAX_JSON_PLAN_BYTES + 1, 0xff);
    let caught: unknown;
    try {
      parseBoundedJsonPlan(oversizedBytes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PulseError);
    const pulseErr = caught as PulseError;
    expect(pulseErr.code).toBe("ERR_INVALID_PARAMS");
    expect(pulseErr.message).toContain(String(MAX_JSON_PLAN_BYTES + 1));
    expect(pulseErr.message).toContain(String(MAX_JSON_PLAN_BYTES));

    // Multi-byte UTF-8 string whose byte length exceeds maxBytes even though string.length <= maxBytes
    const emojiJson = JSON.stringify({ icon: "🎬🎬🎬" }); // > 20 bytes in UTF-8
    expect(Buffer.byteLength(emojiJson, "utf8")).toBeGreaterThan(20);
    expect(() => parseBoundedJsonPlan(emojiJson, { maxBytes: 20 })).toThrow(PulseError);
  });

  it("rejects invalid UTF-8 bytes, embedded NUL bytes, malformed JSON, and invalid maxBytes", () => {
    expect(() => parseBoundedJsonPlan(new Uint8Array([0x7b, 0x80, 0x7d]))).toThrow(PulseError);
    expect(() => parseBoundedJsonPlan('{"a":"\0"}')).toThrow(PulseError);

    let syntaxCaught: unknown;
    try {
      parseBoundedJsonPlan("{not-valid-json");
    } catch (err) {
      syntaxCaught = err;
    }
    expect(syntaxCaught).toBeInstanceOf(PulseError);
    expect((syntaxCaught as PulseError).code).toBe("ERR_INVALID_PARAMS");
    expect((syntaxCaught as PulseError).message).toMatch(/Invalid JSON plan/i);

    for (const badMax of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => parseBoundedJsonPlan("{}", { maxBytes: badMax })).toThrow(PulseError);
    }
  });
});

describe("validateResolutionMatch", () => {
  const hdTarget: CanvasResolution = { width: 1920, height: 1080 };

  it("returns valid: true and matched: true for exact resolution match", () => {
    const sources: MediaResolutionSource[] = [
      { id: "clip-a", path: "D:/Footage/a.mp4", width: 1920, height: 1080 },
      { id: "clip-b", path: "D:/Footage/b.mp4", width: 1920, height: 1080 },
    ];
    expect(validateResolutionMatch(hdTarget, sources)).toEqual({
      valid: true,
      matched: true,
      errors: [],
      warnings: [],
    });
  });

  it("marks matched: false with zero warnings when aspect ratio matches and upscale is within 2x", () => {
    const sources: MediaResolutionSource[] = [
      { id: "hd720", path: "D:/Footage/720p.mp4", width: 1280, height: 720 },
    ];
    expect(validateResolutionMatch(hdTarget, sources)).toEqual({
      valid: true,
      matched: false,
      errors: [],
      warnings: [],
    });
  });

  it("emits warnings in non-strict mode and errors in strict mode for aspect ratio mismatch and >2x upscale", () => {
    const sources: MediaResolutionSource[] = [
      { id: "vertical", path: "D:/Footage/vert.mp4", width: 1080, height: 1920 },
      { id: "tiny", path: "D:/Footage/tiny.mp4", width: 640, height: 360 },
    ];

    const nonStrict = validateResolutionMatch(hdTarget, sources);
    expect(nonStrict.valid).toBe(true);
    expect(nonStrict.matched).toBe(false);
    expect(nonStrict.errors).toEqual([]);
    expect(nonStrict.warnings.length).toBeGreaterThanOrEqual(2);
    expect(nonStrict.warnings.some((w) => w.includes("vertical") && /aspect/i.test(w))).toBe(true);
    expect(nonStrict.warnings.some((w) => w.includes("tiny") && /upscale/i.test(w))).toBe(true);

    const strictRes = validateResolutionMatch(hdTarget, sources, { strict: true });
    expect(strictRes.valid).toBe(false);
    expect(strictRes.matched).toBe(false);
    expect(strictRes.warnings).toEqual([]);
    expect(strictRes.errors.length).toBeGreaterThanOrEqual(2);
    expect(strictRes.errors.some((e) => e.includes("vertical") && /aspect/i.test(e))).toBe(true);
    expect(strictRes.errors.some((e) => e.includes("tiny") && /upscale/i.test(e))).toBe(true);
  });

  it("always reports errors on invalid dimensions (0, negative, NaN, non-integer) or empty/NUL path", () => {
    const badTarget = validateResolutionMatch({ width: 0, height: -1080 }, [
      { path: "D:/Footage/ok.mp4", width: 1920, height: 1080 },
    ]);
    expect(badTarget.valid).toBe(false);
    expect(badTarget.matched).toBe(false);
    expect(badTarget.errors.length).toBeGreaterThanOrEqual(2);

    const badSources = validateResolutionMatch(hdTarget, [
      { id: "nan-dim", path: "D:/Footage/a.mp4", width: Number.NaN, height: 1080 },
      { id: "float-dim", path: "D:/Footage/b.mp4", width: 1920.5, height: 1080 },
      { id: "empty-path", path: "   ", width: 1920, height: 1080 },
      { id: "nul-path", path: "D:/Footage/bad\0.mp4", width: 1920, height: 1080 },
    ]);
    expect(badSources.valid).toBe(false);
    expect(badSources.matched).toBe(false);
    expect(badSources.errors.some((e) => e.includes("nan-dim"))).toBe(true);
    expect(badSources.errors.some((e) => e.includes("float-dim"))).toBe(true);
    expect(badSources.errors.some((e) => e.includes("empty-path"))).toBe(true);
    expect(badSources.errors.some((e) => e.includes("nul-path") && /NUL/i.test(e))).toBe(true);
  });
});

describe("no-clobber output defaults (assertNoClobberOutputPath, resolveNoClobberOutputPath, stageAndPublishFile)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "pulse-input-triage-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function createTestSymlink(linkPath: string): Promise<string> {
    const targetFile = path.join(tempDir, "symlink-target.txt");
    await writeFile(targetFile, "target");
    try {
      await symlink(targetFile, linkPath, "file");
      return linkPath;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        // Unprivileged Windows supports directory junctions, which lstat reports as symbolic links.
        const targetDir = path.join(tempDir, "symlink-target-dir");
        await mkdir(targetDir, { recursive: true });
        await symlink(targetDir, linkPath, "junction");
        return linkPath;
      }
      throw err;
    }
  }

  it("assertNoClobberOutputPath allows non-existent path, refuses existing file by default, and allows overwrite: true for regular files", async () => {
    const freshPath = path.join(tempDir, "fresh.mp4");
    expect(await assertNoClobberOutputPath(freshPath)).toBe(path.resolve(freshPath));

    await writeFile(freshPath, "original");
    await expect(assertNoClobberOutputPath(freshPath)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
      message: expect.stringMatching(/no-clobber/i),
    });
    await expect(assertNoClobberOutputPath(freshPath, { overwrite: false })).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });

    expect(await assertNoClobberOutputPath(freshPath, { overwrite: true })).toBe(
      path.resolve(freshPath),
    );
  });

  it("assertNoClobberOutputPath always refuses directories, symlinks, empty paths, and NUL bytes even when overwrite: true", async () => {
    const dirPath = path.join(tempDir, "existing-dir");
    await mkdir(dirPath);
    await expect(assertNoClobberOutputPath(dirPath, { overwrite: true })).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });

    const linkPath = await createTestSymlink(path.join(tempDir, "link-output"));
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    await expect(assertNoClobberOutputPath(linkPath, { overwrite: true })).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });

    await expect(assertNoClobberOutputPath("   ")).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
    await expect(assertNoClobberOutputPath(path.join(tempDir, "bad\0.mp4"))).rejects.toMatchObject({
      code: "ERR_INVALID_PARAMS",
    });
  });

  it("resolveNoClobberOutputPath returns original if absent, appends _1/_2 suffixes cleanly, and throws when exhausted or given symlink/dir", async () => {
    const base = path.join(tempDir, "export.mp4");
    expect(await resolveNoClobberOutputPath(base)).toBe(path.resolve(base));

    await writeFile(base, "v0");
    const first = await resolveNoClobberOutputPath(base);
    expect(first).toBe(path.resolve(tempDir, "export_1.mp4"));

    await writeFile(first, "v1");
    const second = await resolveNoClobberOutputPath(base);
    expect(second).toBe(path.resolve(tempDir, "export_2.mp4"));

    await writeFile(second, "v2");
    await expect(resolveNoClobberOutputPath(base, { maxAttempts: 2 })).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
    });

    // Extensionless file suffixing
    const noExt = path.join(tempDir, "README");
    await writeFile(noExt, "v0");
    expect(await resolveNoClobberOutputPath(noExt)).toBe(path.resolve(tempDir, "README_1"));

    // Refuses directory & symlink targets
    const dirPath = path.join(tempDir, "dir-target");
    await mkdir(dirPath);
    await expect(resolveNoClobberOutputPath(dirPath)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });

    const linkPath = await createTestSymlink(path.join(tempDir, "link-target"));
    await expect(resolveNoClobberOutputPath(linkPath)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
  });

  it("stageAndPublishFile enforces overwrite = false (no-clobber) by default when overwrite is omitted", async () => {
    const dest = path.join(tempDir, "final.mp4");
    await writeFile(dest, "original-master-bytes");

    await expect(
      stageAndPublishFile({
        destinationPath: dest,
        writeTemp: async (tmpPath) => {
          await writeFile(tmpPath, "new-render-bytes");
        },
      }),
    ).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });

    expect(await readFile(dest, "utf8")).toBe("original-master-bytes");
    const entries = await readdir(tempDir);
    expect(entries.some((name) => name.startsWith(".pulse_tmp_"))).toBe(false);
  });
});
