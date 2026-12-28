import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PulseError, type SfxItem } from "@pulse/protocol";
import { SfxCatalog, stageAndPublishFile } from "../src/index.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix = "pulse-task3-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("stageAndPublishFile", () => {
  it("stages to a hidden temp file, verifies it, and publishes atomically", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "published.wav");
    let observedTempPath = "";
    let verifiedTempPath = "";

    const result = await stageAndPublishFile({
      destinationPath: dest,
      writeTemp: async (tempPath) => {
        observedTempPath = tempPath;
        expect(path.basename(tempPath)).toMatch(/^\.pulse_tmp_/);
        await writeFile(tempPath, Buffer.from("RIFF-VALID-WAV"));
      },
      verifyTemp: async (tempPath) => {
        verifiedTempPath = tempPath;
        const data = await readFile(tempPath);
        expect(data.toString("utf8")).toBe("RIFF-VALID-WAV");
      },
    });

    expect(observedTempPath).toBe(verifiedTempPath);
    expect(path.dirname(observedTempPath)).toBe(path.dirname(result.publishedPath));
    expect(path.basename(result.publishedPath)).toBe("published.wav");
    expect(await readFile(result.publishedPath, "utf8")).toBe("RIFF-VALID-WAV");

    const entries = await readdir(dir);
    expect(entries).toEqual(["published.wav"]);
  });

  it("rejects overwriting immutableInputPaths including relative and Windows case-insensitive paths", async () => {
    const dir = await makeTempDir();
    const immutableFile = path.join(dir, "Source_Clip.wav");
    await writeFile(immutableFile, "ORIGINAL-RAW-FOOTAGE");

    // Relative equivalent via `..`
    const relativeTarget = path.join(dir, "sub", "..", "Source_Clip.wav");
    await expect(
      stageAndPublishFile({
        destinationPath: relativeTarget,
        immutableInputPaths: [immutableFile],
        overwrite: true,
        writeTemp: async (tempPath) => {
          await writeFile(tempPath, "OVERWRITTEN");
        },
      }),
    ).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
      message: expect.stringContaining("immutable"),
    });

    if (process.platform === "win32") {
      const mixedCaseTarget = path.join(dir.toUpperCase(), "source_clip.WAV");
      await expect(
        stageAndPublishFile({
          destinationPath: mixedCaseTarget,
          immutableInputPaths: [immutableFile],
          overwrite: true,
          writeTemp: async (tempPath) => {
            await writeFile(tempPath, "OVERWRITTEN");
          },
        }),
      ).rejects.toMatchObject({
        code: "ERR_PERMISSION_DENIED",
        message: expect.stringContaining("immutable"),
      });
    }

    expect(await readFile(immutableFile, "utf8")).toBe("ORIGINAL-RAW-FOOTAGE");
  });

  it("rejects existing destination when overwrite is false and allows when overwrite is true", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "render.mp4");
    await writeFile(dest, "v1");

    await expect(
      stageAndPublishFile({
        destinationPath: dest,
        overwrite: false,
        writeTemp: async (tempPath) => {
          await writeFile(tempPath, "v2");
        },
      }),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

    expect(await readFile(dest, "utf8")).toBe("v1");

    const res = await stageAndPublishFile({
      destinationPath: dest,
      overwrite: true,
      writeTemp: async (tempPath) => {
        await writeFile(tempPath, "v2");
      },
    });
    expect(await readFile(res.publishedPath, "utf8")).toBe("v2");
    expect(await readdir(dir)).toEqual(["render.mp4"]);
  });

  it("rejects symlink destination targets and symlinked parent escapes to immutable inputs", async () => {
    const dir = await makeTempDir();
    const realDir = path.join(dir, "real");
    await mkdir(realDir);
    const immutableTarget = path.join(realDir, "master.wav");
    await writeFile(immutableTarget, "IMMUTABLE");

    // Directory junction works unprivileged on Windows; symlink("dir") on POSIX
    const linkedDir = path.join(dir, "linked-dir");
    await symlink(realDir, linkedDir, process.platform === "win32" ? "junction" : "dir");

    await expect(
      stageAndPublishFile({
        destinationPath: path.join(linkedDir, "master.wav"),
        immutableInputPaths: [immutableTarget],
        overwrite: true,
        writeTemp: async (tempPath) => {
          await writeFile(tempPath, "ESCAPED");
        },
      }),
    ).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
      message: expect.stringContaining("immutable"),
    });

    // Also test direct file symlink when OS permissions allow creating one
    const fileLink = path.join(dir, "target-link.wav");
    let fileSymlinkCreated = false;
    try {
      await symlink(immutableTarget, fileLink, "file");
      fileSymlinkCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw err;
      }
    }

    if (fileSymlinkCreated) {
      await expect(
        stageAndPublishFile({
          destinationPath: fileLink,
          overwrite: true,
          writeTemp: async (tempPath) => {
            await writeFile(tempPath, "SYMLINK-OVERWRITE");
          },
        }),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    }

    expect(await readFile(immutableTarget, "utf8")).toBe("IMMUTABLE");
  });

  it("cleans up .pulse_tmp_* file when verifyTemp or writeTemp throws", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "verified.wav");

    await expect(
      stageAndPublishFile({
        destinationPath: dest,
        writeTemp: async (tempPath) => {
          await writeFile(tempPath, "BAD-DATA");
        },
        verifyTemp: async () => {
          throw new PulseError("ERR_HOST_EXECUTION", "Checksum failed");
        },
      }),
    ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION", message: "Checksum failed" });

    expect(await readdir(dir)).toEqual([]);

    await expect(
      stageAndPublishFile({
        destinationPath: dest,
        writeTemp: async (tempPath) => {
          await writeFile(tempPath, "PARTIAL");
          throw new Error("disk error");
        },
      }),
    ).rejects.toThrow("disk error");

    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects NUL bytes and sensitive system/credential paths", async () => {
    await expect(
      stageAndPublishFile({
        destinationPath: "D:/tmp/bad\0file.wav",
        writeTemp: async () => {},
      }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    const sensitivePaths = [
      path.join(os.homedir(), ".ssh", "authorized_keys"),
      path.join(os.homedir(), ".aws", "credentials"),
      process.platform === "win32" ? "C:\\Windows\\System32\\pulse_test.dll" : "/etc/pulse_test",
    ];

    for (const sensitivePath of sensitivePaths) {
      await expect(
        stageAndPublishFile({
          destinationPath: sensitivePath,
          writeTemp: async () => {},
        }),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    }
  });
});

describe("SfxCatalog.search", () => {
  it("merges local dir audio, JSON manifest, and Freesound while filtering licenses, durations, and duplicate hashes", async () => {
    const dir = await makeTempDir();
    const localDir = path.join(dir, "local-sfx");
    const nestedDir = path.join(localDir, "transitions");
    await mkdir(nestedDir, { recursive: true });

    const duplicateAudio = Buffer.from("SHARED-WHOOSH-AUDIO-BYTES-001");
    const duplicateHash = sha256Hex(duplicateAudio);
    const localWhooshPath = path.join(nestedDir, "fast_whoosh.wav");
    await writeFile(localWhooshPath, duplicateAudio);
    // Non-audio file should be ignored
    await writeFile(path.join(nestedDir, "whoosh_notes.txt"), "not audio");

    const manifestPath = path.join(dir, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify([
        {
          id: "man-dup",
          name: "Duplicate Remote Whoosh",
          tags: ["whoosh", "transition"],
          license: "CC0",
          durationSec: 1.2,
          downloadUrl: "https://cdn.example.com/dup-whoosh.wav",
          sha256: duplicateHash,
        },
        {
          id: "man-cc0",
          name: "Clean Air Whoosh",
          tags: ["whoosh", "air"],
          license: "CC0",
          durationSec: 1.8,
          downloadUrl: "https://cdn.example.com/clean-whoosh.wav",
          sha256: sha256Hex("CLEAN-AIR-WHOOSH"),
        },
        {
          id: "man-ccby",
          name: "Studio Whoosh",
          tags: ["whoosh"],
          license: "CC-BY",
          durationSec: 2.2,
          downloadUrl: "https://cdn.example.com/studio-whoosh.wav",
          attribution: '"Studio Whoosh" by Jane (CC-BY 4.0)',
        },
        {
          id: "man-nc",
          name: "NonCommercial Whoosh",
          tags: ["whoosh"],
          license: "CC-BY-NC",
          durationSec: 1.5,
          downloadUrl: "https://cdn.example.com/nc-whoosh.wav",
        },
        {
          id: "man-arr",
          name: "Proprietary Whoosh",
          tags: ["whoosh"],
          license: "ALL-RIGHTS-RESERVED",
          durationSec: 1.5,
          downloadUrl: "https://cdn.example.com/arr-whoosh.wav",
        },
        {
          id: "man-long",
          name: "Very Long Whoosh",
          tags: ["whoosh"],
          license: "CC0",
          durationSec: 12.0,
          downloadUrl: "https://cdn.example.com/long-whoosh.wav",
        },
      ]),
    );

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toContain("https://freesound.org/apiv2/search/text/");
      // API key must NOT be in the URL query string
      expect(url).not.toContain("SECRET_FS_KEY_123");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Token SECRET_FS_KEY_123");

      return new Response(
        JSON.stringify({
          results: [
            {
              id: 101,
              name: "Cinematic Whoosh CC0",
              tags: ["whoosh", "cinematic"],
              duration: 1.4,
              license: "http://creativecommons.org/publicdomain/zero/1.0/",
              username: "cc0_artist",
              previews: { "preview-hq-mp3": "https://cdn.freesound.org/101.mp3" },
            },
            {
              id: 102,
              name: "Epic Whoosh CC-BY",
              tags: ["whoosh", "epic"],
              duration: 2.0,
              license: "https://creativecommons.org/licenses/by/4.0/",
              username: "ccby_artist",
              previews: { "preview-hq-mp3": "https://cdn.freesound.org/102.mp3" },
            },
            {
              id: 103,
              name: "NC Whoosh Rejected",
              tags: ["whoosh"],
              duration: 1.5,
              license: "https://creativecommons.org/licenses/by-nc/4.0/",
              username: "nc_artist",
              previews: { "preview-hq-mp3": "https://cdn.freesound.org/103.mp3" },
            },
            {
              id: 104,
              name: "SA Whoosh Rejected",
              tags: ["whoosh"],
              duration: 1.5,
              license: "https://creativecommons.org/licenses/by-sa/4.0/",
              username: "sa_artist",
              previews: { "preview-hq-mp3": "https://cdn.freesound.org/104.mp3" },
            },
            {
              id: 105,
              name: "SamplingPlus Rejected",
              tags: ["whoosh"],
              duration: 1.5,
              license: "http://creativecommons.org/licenses/sampling+/1.0/",
              username: "sp_artist",
              previews: { "preview-hq-mp3": "https://cdn.freesound.org/105.mp3" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const catalog = new SfxCatalog({
      localDirs: [localDir],
      manifestPaths: [manifestPath],
      freesoundApiKey: "SECRET_FS_KEY_123",
      fetchImpl: fetchMock,
    });

    const allRes = await catalog.search({
      query: "whoosh",
      allowedLicenses: ["LOCAL", "CC0", "CC-BY"],
      limit: 20,
    });

    // Local file wins dedup over `man-dup` with same SHA-256
    const localItems = allRes.items.filter((i) => i.source === "local");
    expect(localItems).toHaveLength(1);
    expect(localItems[0]!.sha256).toBe(duplicateHash);
    expect(allRes.items.some((i) => i.id === "man-dup")).toBe(false);

    // Strictly dropped NC, SA, Sampling+, ALL-RIGHTS-RESERVED
    const ids = allRes.items.map((i) => i.id);
    expect(ids).not.toContain("man-nc");
    expect(ids).not.toContain("man-arr");
    expect(ids).not.toContain("freesound:103");
    expect(ids).not.toContain("freesound:104");
    expect(ids).not.toContain("freesound:105");

    // Accepted valid CC0 and CC-BY
    expect(ids).toContain("man-cc0");
    expect(ids).toContain("man-ccby");
    expect(ids).toContain("freesound:101");
    expect(ids).toContain("freesound:102");

    // Attribution preserved in expected format for Freesound CC-BY
    const fsCcBy = allRes.items.find((i) => i.id === "freesound:102")!;
    expect(fsCcBy.license).toBe("CC-BY");
    expect(fsCcBy.attribution).toBe(
      '"Epic Whoosh CC-BY" by ccby_artist (https://creativecommons.org/licenses/by/4.0/)',
    );

    // Filter to CC0 only + duration bounds [1.0, 3.0]
    const cc0Bounded = await catalog.search({
      query: "whoosh",
      allowedLicenses: ["CC0"],
      minDurationSec: 1.0,
      maxDurationSec: 3.0,
      limit: 10,
    });
    expect(cc0Bounded.items.every((i) => i.license === "CC0")).toBe(true);
    expect(
      cc0Bounded.items.every(
        (i) => i.durationSec !== undefined && i.durationSec >= 1.0 && i.durationSec <= 3.0,
      ),
    ).toBe(true);
    expect(cc0Bounded.items.map((i) => i.id)).toContain("man-cc0");
    expect(cc0Bounded.items.map((i) => i.id)).toContain("freesound:101");
    expect(cc0Bounded.items.map((i) => i.id)).not.toContain("man-long");
    expect(cc0Bounded.items.map((i) => i.id)).not.toContain("man-ccby");
    expect(cc0Bounded.items.map((i) => i.id)).not.toContain("freesound:102");
  });

  it("never leaks freesoundApiKey in warnings or results when fetch fails", async () => {
    const secretKey = "SUPER_SECRET_FREESOUND_TOKEN_999";
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error(`Network failure using token ${secretKey} on upstream`);
    });

    const catalog = new SfxCatalog({
      freesoundApiKey: secretKey,
      fetchImpl: fetchMock,
    });

    const result = await catalog.search({
      query: "riser",
      allowedLicenses: ["CC0", "CC-BY"],
      limit: 5,
    });

    expect(result.items).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).toContain("[REDACTED]");
  });
});

describe("SfxCatalog.download", () => {
  it("downloads over https, verifies SHA-256, and writes .attribution.json for CC-BY items", async () => {
    const dir = await makeTempDir();
    const payload = Buffer.from("FAKE-MP3-PAYLOAD-FOR-CCBY-SFX");
    const digest = sha256Hex(payload);

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      });
    });

    const catalog = new SfxCatalog({ fetchImpl: fetchMock });
    const item: SfxItem = {
      id: "freesound:202",
      source: "freesound",
      name: "Soft Click",
      tags: ["click", "ui"],
      durationSec: 0.4,
      license: "CC-BY",
      attribution: '"Soft Click" by creator (https://creativecommons.org/licenses/by/4.0/)',
      downloadUrl: "https://cdn.freesound.org/soft-click.mp3",
      sha256: digest,
    };

    const res = await catalog.download(item, dir);
    expect(await readFile(res.localPath)).toEqual(payload);
    expect(res.attributionPath).toBeDefined();
    expect(res.attributionPath!.endsWith(".attribution.json")).toBe(true);

    const attrJson = JSON.parse(await readFile(res.attributionPath!, "utf8")) as Record<
      string,
      unknown
    >;
    expect(attrJson.name).toBe("Soft Click");
    expect(attrJson.license).toBe("CC-BY");
    expect(attrJson.attribution).toBe(item.attribution);
    expect(attrJson.source).toBe("freesound");
    expect(typeof attrJson.downloadedAt).toBe("string");

    const entries = await readdir(dir);
    expect(entries.some((e) => e.startsWith(".pulse_tmp_"))).toBe(false);
  });

  it("rejects SHA-256 mismatch with zero partial or temp files left behind", async () => {
    const dir = await makeTempDir();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(Buffer.from("CORRUPTED-AUDIO-BYTES"), { status: 200 });
    });

    const catalog = new SfxCatalog({ fetchImpl: fetchMock });
    const item: SfxItem = {
      id: "man:bad-hash",
      source: "cc0-manifest",
      name: "Impact Hit",
      tags: ["impact"],
      license: "CC0",
      downloadUrl: "https://cdn.example.com/impact.wav",
      sha256: "a".repeat(64),
    };

    await expect(catalog.download(item, dir)).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringContaining("SHA-256 mismatch"),
    });

    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects non-https and private SSRF URLs, enforces maxDownloadBytes, and re-checks allowedLicenses", async () => {
    const dir = await makeTempDir();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(Buffer.alloc(2048, 0x41), { status: 200 });
    });

    const catalog = new SfxCatalog({
      fetchImpl: fetchMock,
      maxDownloadBytes: 1024,
    });

    const baseItem: SfxItem = {
      id: "man:test",
      source: "cc0-manifest",
      name: "Test Sound",
      tags: ["test"],
      license: "CC0",
      downloadUrl: "https://cdn.example.com/sound.wav",
    };

    for (const badUrl of [
      "file:///etc/passwd",
      "ftp://cdn.example.com/sound.wav",
      "http://cdn.example.com/sound.wav",
      "http://127.0.0.1:8080/sound.wav",
      "https://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/internal.wav",
      "https://localhost./sound.wav",
      "https://metadata.google.internal./sound.wav",
      "https://printer.local./sound.wav",
      "https://[::127.0.0.1]/sound.wav",
      "https://[64:ff9b::127.0.0.1]/sound.wav",
      "https://[64:ff9b:1::10.0.0.1]/sound.wav",
    ]) {
      await expect(
        catalog.download({ ...baseItem, downloadUrl: badUrl }, dir),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Exceeds maxDownloadBytes -> rejected and zero leftover files
    await expect(catalog.download(baseItem, dir)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
    expect(await readdir(dir)).toEqual([]);

    // Re-check allowedLicenses
    await expect(
      catalog.download({ ...baseItem, license: "CC-BY" }, dir, {
        allowedLicenses: ["CC0"],
      }),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
  });

  it("verifies existing localPath sha256 without invoking fetch", async () => {
    const dir = await makeTempDir();
    const localFile = path.join(dir, "existing.wav");
    const bytes = Buffer.from("LOCAL-SFX-BYTES");
    await writeFile(localFile, bytes);

    const fetchMock = vi.fn<typeof fetch>();
    const catalog = new SfxCatalog({ fetchImpl: fetchMock });

    const validItem: SfxItem = {
      id: "local:1",
      source: "local",
      name: "existing",
      tags: ["local"],
      license: "LOCAL",
      localPath: localFile,
      sha256: sha256Hex(bytes),
    };

    const ok = await catalog.download(validItem, dir);
    expect(ok.localPath).toBe(path.resolve(localFile));
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(
      catalog.download({ ...validItem, sha256: "f".repeat(64) }, dir),
    ).rejects.toMatchObject({
      code: "ERR_HOST_EXECUTION",
      message: expect.stringContaining("SHA-256 mismatch"),
    });
  });

  it("blocks 302 redirect SSRF to private hosts and does not write .attribution.json for CC0", async () => {
    const dir = await makeTempDir();
    const redirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    });

    const redirectCatalog = new SfxCatalog({ fetchImpl: redirectFetch });
    const cc0Item: SfxItem = {
      id: "man:cc0-redirect",
      source: "cc0-manifest",
      name: "Clean Pop",
      tags: ["pop"],
      license: "CC0",
      downloadUrl: "https://cdn.example.com/pop.wav",
    };

    await expect(redirectCatalog.download(cc0Item, dir)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
    expect(redirectFetch).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);

    // Valid CC0 download should NOT create an .attribution.json sidecar
    const payload = Buffer.from("CC0-POP-BYTES");
    const okCatalog = new SfxCatalog({
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(payload, { status: 200 })),
    });
    const res = await okCatalog.download({ ...cc0Item, sha256: sha256Hex(payload) }, dir);
    expect(res.attributionPath).toBeUndefined();
    expect(await readdir(dir)).toEqual([path.basename(res.localPath)]);
  });

  it("allows http://127.0.0.1 only when allowLoopbackHttp is explicitly enabled", async () => {
    const dir = await makeTempDir();
    const payload = Buffer.from("LOOPBACK-TEST-WAV");
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(payload, { status: 200 }));
    const catalog = new SfxCatalog({ fetchImpl: fetchMock, allowLoopbackHttp: true });

    const res = await catalog.download(
      {
        id: "man:loopback",
        source: "cc0-manifest",
        name: "Loopback Sound",
        tags: ["test"],
        license: "CC0",
        downloadUrl: "http://127.0.0.1:18080/sound.wav",
        sha256: sha256Hex(payload),
      },
      dir,
    );
    expect(await readFile(res.localPath)).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Non-loopback http is STILL rejected even with allowLoopbackHttp: true
    await expect(
      catalog.download(
        {
          id: "man:non-loopback-http",
          source: "cc0-manifest",
          name: "Remote HTTP",
          tags: ["test"],
          license: "CC0",
          downloadUrl: "http://cdn.example.com/sound.wav",
        },
        dir,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
  });
});
