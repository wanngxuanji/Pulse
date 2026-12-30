import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import {
  PREMIERE_METHODS,
  PremiereListInstalledAssetsResultSchema,
  type ExecutionContext,
} from "@pulse/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PremiereAssetIndexCacheSchema,
  getDefaultPremiereAssetCachePath,
  getDefaultPremiereAssetLocations,
  readMogrtManifest,
  scanLocalPremiereAssets,
} from "../src/asset-scanner.js";
import { PremiereCepHostAdapter, resolvePremiereMethodTier } from "../src/premiere-host-adapter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-premiere-host.jsx");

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
    c = (CRC32_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface SyntheticZipEntry {
  name: string;
  content: Buffer;
  method?: 0 | 8;
  spoofedUncompressedSize?: number;
}

function buildSyntheticZip(entries: SyntheticZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(entry.content) : entry.content;
    const crc = crc32(entry.content);
    const uncompressedSize = entry.spoofedUncompressedSize ?? entry.content.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // local file header signature
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // central directory header signature
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-premiere-asset-scanner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const readCtx: ExecutionContext = {
  requestId: "req-assets-1",
  clientId: "test-agent",
  tier: "read",
};

describe("getDefaultPremiereAssetLocations", () => {
  it("returns Windows 2025 defaults for MOGRT, LUT, and .prfpset locations", () => {
    const locations = getDefaultPremiereAssetLocations(
      {
        APPDATA: "C:\\Users\\Editor\\AppData\\Roaming",
        USERPROFILE: "C:\\Users\\Editor",
      },
      "C:\\Users\\Editor",
    );

    expect(locations.mogrtDirs).toContain(
      "C:\\Users\\Editor\\AppData\\Roaming\\Adobe\\Common\\Motion Graphics Templates",
    );
    expect(locations.mogrtDirs).toContain(
      "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\Essential Graphics",
    );
    expect(locations.lutDirs).toContain(
      "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2025\\Lumetri\\LUTs",
    );
    expect(locations.lutDirs).toContain("C:\\Users\\Editor\\AppData\\Roaming\\Adobe\\Common\\LUTs");
    expect(locations.presetFileGlobs).toContain(
      "C:\\Users\\Editor\\Documents\\Adobe\\Premiere Pro\\25.0\\Profile-*\\Effect Presets and Custom Items.prfpset",
    );
  });

  it("returns clean POSIX macOS 2025 defaults with zero backslashes when homeDir is POSIX or platform is darwin", () => {
    const locations = getDefaultPremiereAssetLocations({ HOME: "/Users/editor" }, "/Users/editor");

    expect(locations.mogrtDirs).toEqual([
      "/Users/editor/Library/Application Support/Adobe/Common/Motion Graphics Templates",
      "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/Essential Graphics",
    ]);
    expect(locations.lutDirs).toEqual([
      "/Library/Application Support/Adobe/Common/LUTs",
      "/Users/editor/Library/Application Support/Adobe/Common/LUTs",
      "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app/Contents/Lumetri/LUTs",
    ]);
    expect(locations.presetFileGlobs).toEqual([
      "/Users/editor/Documents/Adobe/Premiere Pro/25.0/Profile-*/Effect Presets and Custom Items.prfpset",
    ]);

    const allPaths = [...locations.mogrtDirs, ...locations.lutDirs, ...locations.presetFileGlobs];
    for (const p of allPaths) {
      expect(p).not.toContain("\\");
    }
  });

  it("computes platform-appropriate default asset cache paths for Windows, macOS, and Linux", () => {
    expect(
      getDefaultPremiereAssetCachePath(
        { LOCALAPPDATA: "C:\\Users\\Editor\\AppData\\Local" },
        "C:\\Users\\Editor",
        "win32",
      ),
    ).toBe("C:\\Users\\Editor\\AppData\\Local\\Pulse\\cache\\premiere-assets-v1.json");

    expect(
      getDefaultPremiereAssetCachePath({ HOME: "/Users/editor" }, "/Users/editor", "darwin"),
    ).toBe("/Users/editor/Library/Caches/Pulse/premiere-assets-v1.json");

    expect(
      getDefaultPremiereAssetCachePath(
        { XDG_CACHE_HOME: "/home/editor/.xdg-cache" },
        "/home/editor",
        "linux",
      ),
    ).toBe("/home/editor/.xdg-cache/pulse/premiere-assets-v1.json");
  });
});

describe("Incremental asset index cache (premiere-assets-v1.json)", () => {
  it("reuses cached MOGRT/LUT/preset metadata on warm rescan (<100ms, zero re-parses), invalidates modified entries, prunes deleted entries, and rebuilds corrupt caches", async () => {
    const dir = await makeTempDir();
    const mogrtDir = path.join(dir, "mogrts");
    const lutDir = path.join(dir, "luts");
    const presetFile = path.join(dir, "custom.prfpset");
    const cacheFilePath = path.join(dir, "cache", "premiere-assets-v1.json");
    await fs.mkdir(mogrtDir, { recursive: true });
    await fs.mkdir(lutDir, { recursive: true });

    const mogrtPaths: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const mogrtPath = path.join(mogrtDir, `title-${i}.mogrt`);
      mogrtPaths.push(mogrtPath);
      await fs.writeFile(
        mogrtPath,
        buildSyntheticZip([
          {
            name: "definition.json",
            content: Buffer.from(
              JSON.stringify({
                name: `Title Card ${i}`,
                clientControls: [
                  { id: `c-${i}`, name: `Headline ${i}`, controlType: "text", defaultValue: "Hi" },
                ],
              }),
              "utf8",
            ),
            method: 8,
          },
        ]),
      );
    }

    const lutA = path.join(lutDir, "FilmA.cube");
    const lutB = path.join(lutDir, "FilmB.look");
    await fs.writeFile(lutA, 'TITLE "FilmA"\n', "utf8");
    await fs.writeFile(lutB, "<look/>", "utf8");
    await fs.writeFile(
      presetFile,
      `<PremiereData><Item><Name>Whip Zoom</Name></Item><Item><Name>Glow Pulse</Name></Item></PremiereData>`,
      "utf8",
    );

    // 1. Cold scan populates cache
    const coldMisses: string[] = [];
    const coldRes = await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      lutDirs: [lutDir],
      presetFiles: [presetFile],
      cacheFilePath,
      onCacheMiss: (p) => coldMisses.push(p),
    });
    expect(coldRes.warnings).toEqual([]);
    expect(coldRes.assets).toHaveLength(9); // 5 mogrt + 2 lut + 2 preset
    expect(coldMisses).toHaveLength(8); // 5 mogrt + 2 lut + 1 prfpset

    const rawCache = JSON.parse(await fs.readFile(cacheFilePath, "utf8")) as unknown;
    const parsedCache = PremiereAssetIndexCacheSchema.parse(rawCache);
    expect(parsedCache.version).toBe(1);
    expect(Object.keys(parsedCache.entries)).toHaveLength(8);

    // 2. Warm rescan hits cache completely (zero re-inflates, < 100 ms)
    const warmMisses: string[] = [];
    const t0 = performance.now();
    const warmRes = await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      lutDirs: [lutDir],
      presetFiles: [presetFile],
      cacheFilePath,
      onCacheMiss: (p) => warmMisses.push(p),
    });
    const elapsedMs = performance.now() - t0;
    expect(warmMisses).toEqual([]);
    expect(warmRes.assets).toEqual(coldRes.assets);
    expect(elapsedMs).toBeLessThan(process.env.CI ? 1_000 : 100);

    // 3. Modifying one .mogrt invalidates ONLY that entry
    const targetMogrt = mogrtPaths[0]!;
    await fs.writeFile(
      targetMogrt,
      buildSyntheticZip([
        {
          name: "definition.json",
          content: Buffer.from(
            JSON.stringify({
              name: "Title Card 1 Updated",
              clientControls: [{ id: "c-1-v2", name: "New Headline", controlType: "text" }],
            }),
            "utf8",
          ),
          method: 8,
        },
      ]),
    );
    const futureTime = new Date(Date.now() + 5_000);
    await fs.utimes(targetMogrt, futureTime, futureTime);

    const modMisses: string[] = [];
    const modRes = await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      lutDirs: [lutDir],
      presetFiles: [presetFile],
      cacheFilePath,
      onCacheMiss: (p) => modMisses.push(p),
    });
    expect(modMisses).toEqual([targetMogrt]);
    expect(modRes.assets.find((a) => a.path === targetMogrt)?.name).toBe("Title Card 1 Updated");

    // 4. Partial scan (includeMogrt only) does NOT prune cached LUTs or presets
    await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      includeMogrt: true,
      includeLuts: false,
      includePresets: false,
      cacheFilePath,
    });
    const afterPartial = PremiereAssetIndexCacheSchema.parse(
      JSON.parse(await fs.readFile(cacheFilePath, "utf8")),
    );
    expect(Object.keys(afterPartial.entries)).toHaveLength(8);

    // 5. Deleting a .mogrt and a LUT prunes them from the cache on next full scan
    await fs.unlink(mogrtPaths[4]!);
    await fs.unlink(lutB);
    const prunedMisses: string[] = [];
    const prunedRes = await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      lutDirs: [lutDir],
      presetFiles: [presetFile],
      cacheFilePath,
      onCacheMiss: (p) => prunedMisses.push(p),
    });
    expect(prunedMisses).toEqual([]);
    expect(prunedRes.assets).toHaveLength(7); // 4 mogrt + 1 lut + 2 preset
    const afterPrune = PremiereAssetIndexCacheSchema.parse(
      JSON.parse(await fs.readFile(cacheFilePath, "utf8")),
    );
    expect(Object.keys(afterPrune.entries)).toHaveLength(6); // 4 mogrt + 1 lut + 1 prfpset

    // 6. Corrupt cache JSON rebuilds cleanly without failing scan
    await fs.writeFile(cacheFilePath, "{corrupt-json!!", "utf8");
    const rebuiltMisses: string[] = [];
    const rebuiltRes = await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      lutDirs: [lutDir],
      presetFiles: [presetFile],
      cacheFilePath,
      onCacheMiss: (p) => rebuiltMisses.push(p),
    });
    expect(rebuiltRes.warnings).toEqual([]);
    expect(rebuiltRes.assets).toHaveLength(7);
    expect(rebuiltMisses).toHaveLength(6);
    const rebuiltCache = PremiereAssetIndexCacheSchema.parse(
      JSON.parse(await fs.readFile(cacheFilePath, "utf8")),
    );
    expect(Object.keys(rebuiltCache.entries)).toHaveLength(6);

    // 7. cacheFilePath: null disables cache completely
    const disabledMisses: string[] = [];
    await scanLocalPremiereAssets({
      mogrtDirs: [mogrtDir],
      lutDirs: [lutDir],
      presetFiles: [presetFile],
      cacheFilePath: null,
      onCacheMiss: (p) => disabledMisses.push(p),
    });
    expect(disabledMisses).toHaveLength(6);
  });
});

describe("readMogrtManifest & .mogrt ZIP scanner", () => {
  it("parses store and deflate definition.json in-memory with Vietnamese UTF-8 text, slider, color, and checkbox controls without writing files to disk", async () => {
    const dir = await makeTempDir();

    const storeDefinition = {
      name: "Lower Third Tiếng Việt",
      clientControls: [
        {
          id: "ctrl-title",
          name: "Tiêu đề chính",
          controlType: "text",
          defaultValue: "Xin chào Việt Nam",
        },
        {
          id: "ctrl-scale",
          name: "Cỡ chữ",
          controlType: "slider",
          defaultValue: 100,
        },
        {
          id: "ctrl-accent",
          name: "Màu nhấn",
          controlType: "color",
          defaultValue: [0.95, 0.25, 0.15, 1],
        },
        {
          id: "ctrl-shadow",
          name: "Đổ bóng",
          controlType: "checkbox",
          defaultValue: true,
        },
      ],
    };

    const deflateDefinition = {
      capsuleName: "Kinetic Callout Pro",
      clientControls: [
        {
          id: "AE.ADBE Text Document",
          uiName: { strDB: [{ localeString: "en_US", str: "Nhãn phụ đề" }] },
          type: "text",
          value: { textEditValue: "Nội dung nổi bật" },
        },
        {
          id: "AE.ADBE Slider Control-0001",
          uiName: { strDB: [{ localeString: "en_US", str: "Padding" }] },
          value: 24,
        },
        {
          id: "AE.ADBE Color Control-0001",
          uiName: { strDB: [{ localeString: "en_US", str: "Highlight Color" }] },
          type: "color",
          value: [1, 0.8, 0, 1],
        },
      ],
    };

    const storePath = path.join(dir, "lower-third-store.mogrt");
    const deflatePath = path.join(dir, "callout-deflate.mogrt");

    await fs.writeFile(
      storePath,
      buildSyntheticZip([
        {
          name: "definition.json",
          content: Buffer.from(JSON.stringify(storeDefinition), "utf8"),
          method: 0,
        },
      ]),
    );
    await fs.writeFile(
      deflatePath,
      buildSyntheticZip([
        {
          name: "thumb.png",
          content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          method: 0,
        },
        {
          name: "definition.json",
          content: Buffer.from(JSON.stringify(deflateDefinition), "utf8"),
          method: 8,
        },
      ]),
    );

    const filesBefore = (await fs.readdir(dir)).sort();

    const storeManifest = await readMogrtManifest(storePath);
    expect(storeManifest.warnings).toEqual([]);
    expect(storeManifest.name).toBe("Lower Third Tiếng Việt");
    expect(storeManifest.controls).toEqual([
      {
        id: "ctrl-title",
        name: "Tiêu đề chính",
        controlType: "text",
        defaultValue: "Xin chào Việt Nam",
      },
      {
        id: "ctrl-scale",
        name: "Cỡ chữ",
        controlType: "slider",
        defaultValue: 100,
      },
      {
        id: "ctrl-accent",
        name: "Màu nhấn",
        controlType: "color",
        defaultValue: [0.95, 0.25, 0.15, 1],
      },
      {
        id: "ctrl-shadow",
        name: "Đổ bóng",
        controlType: "checkbox",
        defaultValue: true,
      },
    ]);

    const deflateManifest = await readMogrtManifest(deflatePath);
    expect(deflateManifest.warnings).toEqual([]);
    expect(deflateManifest.name).toBe("Kinetic Callout Pro");
    expect(deflateManifest.controls).toEqual([
      {
        id: "AE.ADBE Text Document",
        name: "Nhãn phụ đề",
        controlType: "text",
        defaultValue: "Nội dung nổi bật",
      },
      {
        id: "AE.ADBE Slider Control-0001",
        name: "Padding",
        controlType: "slider",
        defaultValue: 24,
      },
      {
        id: "AE.ADBE Color Control-0001",
        name: "Highlight Color",
        controlType: "color",
        defaultValue: [1, 0.8, 0, 1],
      },
    ]);

    // Zero extracted files written to disk
    const filesAfter = (await fs.readdir(dir)).sort();
    expect(filesAfter).toEqual(filesBefore);
  });

  it("skips ZIP bomb (> 4 MiB inflated), truncated/corrupt archives, >256 entries, and path traversal with warnings while sibling valid .mogrt still returns", async () => {
    const dir = await makeTempDir();

    // 1. Valid sibling .mogrt
    const validPath = path.join(dir, "valid-title.mogrt");
    await fs.writeFile(
      validPath,
      buildSyntheticZip([
        {
          name: "definition.json",
          content: Buffer.from(
            JSON.stringify({
              name: "Valid Sibling Title",
              clientControls: [{ id: "t1", name: "Headline", controlType: "text" }],
            }),
            "utf8",
          ),
          method: 8,
        },
      ]),
    );

    // 2. Deflate ZIP bomb: 5 MiB of zeros (compresses to ~5 KiB) with spoofed small uncompressedSize
    const bombPayload = Buffer.alloc(5 * 1024 * 1024, 0x41);
    const bombPath = path.join(dir, "zip-bomb.mogrt");
    await fs.writeFile(
      bombPath,
      buildSyntheticZip([
        {
          name: "definition.json",
          content: bombPayload,
          method: 8,
          spoofedUncompressedSize: 128,
        },
      ]),
    );

    // 3. Truncated / corrupt .mogrt
    const corruptPath = path.join(dir, "corrupt.mogrt");
    await fs.writeFile(corruptPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]));

    // 4. Archive exceeding 256 entry cap
    const manyEntries: SyntheticZipEntry[] = [];
    for (let i = 0; i < 260; i += 1) {
      manyEntries.push({
        name: `file_${i}.txt`,
        content: Buffer.from("x"),
        method: 0,
      });
    }
    const tooManyEntriesPath = path.join(dir, "too-many.mogrt");
    await fs.writeFile(tooManyEntriesPath, buildSyntheticZip(manyEntries));

    // 5. Archive with path traversal entry alongside a valid definition.json
    const traversalPath = path.join(dir, "traversal.mogrt");
    await fs.writeFile(
      traversalPath,
      buildSyntheticZip([
        {
          name: "../evil.txt",
          content: Buffer.from("malicious", "utf8"),
          method: 0,
        },
        {
          name: "definition.json",
          content: Buffer.from(JSON.stringify({ name: "Evil" }), "utf8"),
          method: 0,
        },
      ]),
    );

    const filesBefore = (await fs.readdir(dir)).sort();

    const scanResult = await scanLocalPremiereAssets({
      mogrtDirs: [dir],
      lutDirs: [],
      presetFiles: [],
      cacheFilePath: null,
    });

    expect(scanResult.assets).toHaveLength(1);
    expect(scanResult.assets[0]?.kind).toBe("mogrt");
    expect(scanResult.assets[0]?.name).toBe("Valid Sibling Title");
    expect(scanResult.assets[0]?.path).toBe(validPath);

    // Every bad archive produced a structured warning
    expect(scanResult.warnings.some((w) => w.includes("zip-bomb.mogrt"))).toBe(true);
    expect(scanResult.warnings.some((w) => w.includes("corrupt.mogrt"))).toBe(true);
    expect(scanResult.warnings.some((w) => w.includes("too-many.mogrt"))).toBe(true);
    expect(scanResult.warnings.some((w) => w.includes("traversal.mogrt"))).toBe(true);

    // No extracted files written anywhere in dir
    const filesAfter = (await fs.readdir(dir)).sort();
    expect(filesAfter).toEqual(filesBefore);
  });
});

describe("LUT and .prfpset scanners", () => {
  it("recursively discovers .cube and .look LUT files and ignores unrelated extensions", async () => {
    const dir = await makeTempDir();
    const techDir = path.join(dir, "Technical");
    const creativeDir = path.join(dir, "Creative", "Film");
    await fs.mkdir(techDir, { recursive: true });
    await fs.mkdir(creativeDir, { recursive: true });

    const cubePath = path.join(techDir, "SLOG3_to_Rec709.cube");
    const lookPath = path.join(creativeDir, "Kodak_2383.LOOK");
    await fs.writeFile(cubePath, 'TITLE "SLOG3"\n', "utf8");
    await fs.writeFile(lookPath, "<look></look>", "utf8");
    await fs.writeFile(path.join(techDir, "readme.txt"), "ignore me", "utf8");
    await fs.writeFile(path.join(creativeDir, "preview.png"), "ignore me", "utf8");

    const result = await scanLocalPremiereAssets({
      mogrtDirs: [],
      lutDirs: [dir],
      presetFiles: [],
      cacheFilePath: null,
    });

    expect(result.warnings).toEqual([]);
    expect(result.assets).toHaveLength(2);
    expect(result.assets.map((a) => ({ kind: a.kind, name: a.name, path: a.path }))).toEqual(
      expect.arrayContaining([
        { kind: "lut", name: "SLOG3_to_Rec709", path: cubePath },
        { kind: "lut", name: "Kodak_2383", path: lookPath },
      ]),
    );
    expect(result.assets.every((a) => a.source === "filesystem" && a.readOnly === false)).toBe(
      true,
    );
  });

  it("extracts <Name> entries from .prfpset XML and flags every preset readOnly: true", async () => {
    const dir = await makeTempDir();
    const prfpsetPath = path.join(dir, "Effect Presets and Custom Items.prfpset");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<PremiereData Version="3">
  <FilterPresetItem ObjectID="1">
    <Name>Punch In &amp; Shake</Name>
  </FilterPresetItem>
  <FilterPresetItem ObjectID="2">
    <Name>Phim Nhựa Ấm</Name>
  </FilterPresetItem>
  <FilterPresetItem ObjectID="3">
    <Name>   </Name>
  </FilterPresetItem>
</PremiereData>`;
    await fs.writeFile(prfpsetPath, xml, "utf8");

    const result = await scanLocalPremiereAssets({
      mogrtDirs: [],
      lutDirs: [],
      presetFiles: [prfpsetPath],
      cacheFilePath: null,
    });

    expect(result.warnings).toEqual([]);
    expect(result.assets).toHaveLength(2);
    expect(result.assets).toEqual([
      {
        kind: "preset",
        name: "Punch In & Shake",
        category: "Presets (.prfpset · read-only)",
        path: prfpsetPath,
        source: "filesystem",
        readOnly: true,
      },
      {
        kind: "preset",
        name: "Phim Nhựa Ấm",
        category: "Presets (.prfpset · read-only)",
        path: prfpsetPath,
        source: "filesystem",
        readOnly: true,
      },
    ]);
  });

  it("handles malformed .prfpset out-of-range numeric XML entities without crashing and decodes entities in a single pass", async () => {
    const dir = await makeTempDir();
    const prfpsetPath = path.join(dir, "Malformed Entities.prfpset");
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<PremiereData Version="3">
  <FilterPresetItem ObjectID="1">
    <Name>Safe&#x110000;Hex&#9999999;Dec</Name>
  </FilterPresetItem>
  <FilterPresetItem ObjectID="2">
    <Name>Literal &#38;quot; and &#x41;&#66;</Name>
  </FilterPresetItem>
  <FilterPresetItem ObjectID="3">
    <Name>&#x110000;</Name>
  </FilterPresetItem>
</PremiereData>`;
    await fs.writeFile(prfpsetPath, xml, "utf8");

    const result = await scanLocalPremiereAssets({
      mogrtDirs: [],
      lutDirs: [],
      presetFiles: [prfpsetPath],
      cacheFilePath: null,
    });

    expect(result.warnings).toEqual([]);
    expect(result.assets).toEqual([
      {
        kind: "preset",
        name: "SafeHexDec",
        category: "Presets (.prfpset · read-only)",
        path: prfpsetPath,
        source: "filesystem",
        readOnly: true,
      },
      {
        kind: "preset",
        name: "Literal &quot; and AB",
        category: "Presets (.prfpset · read-only)",
        path: prfpsetPath,
        source: "filesystem",
        readOnly: true,
      },
    ]);
  });
});

describe("ES3 host handleListInstalledEffects & PremiereCepHostAdapter integration", () => {
  it("resolves LIST_INSTALLED_ASSETS permission tier as read and exposes canEnumerateInstalledEffects: true", async () => {
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.LIST_INSTALLED_ASSETS)).toBe("read");

    const adapter = new PremiereCepHostAdapter({
      hostJsxPath: "C:\\Pulse\\host.jsx",
      hostHash: "a".repeat(64),
      evalScript: async () =>
        JSON.stringify({
          ok: true,
          data: {
            ok: true,
            appVersion: "25.1.0",
            qeEnabled: true,
            hasActiveProject: true,
            activeSequenceName: "Main",
            activeSequenceId: "seq-1",
          },
        }),
    });

    const caps = await adapter.getCapabilities();
    expect(caps.canEnumerateInstalledEffects).toBe(true);
  });

  it("compiled ES3 host enumerates QE video/audio effects and transitions and degrades gracefully on partial QE failure", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    const runInVm = (qeProject: Record<string, unknown> | null) => {
      const ctx = vm.createContext({
        app: {
          version: "25.1.0",
          enableQE: () => true,
          project: {},
        },
        qe: qeProject ? { project: qeProject } : undefined,
        $: { global: {} },
      });
      vm.runInContext(bundle, ctx);
      const dispatch = ctx.__pulsePremiereDispatch as (payload: string) => string;
      return JSON.parse(
        dispatch(JSON.stringify({ method: PREMIERE_METHODS.LIST_INSTALLED_ASSETS, params: {} })),
      ) as { ok: boolean; data?: Record<string, unknown> };
    };

    const fullRes = runInVm({
      getVideoEffectList: () => ["Lumetri Color", "Gaussian Blur", "Lumetri Color", ""],
      getAudioEffectList: () => ["Parametric Equalizer"],
      getVideoTransitionList: () => ["Cross Dissolve", "Dip to Black"],
      getAudioTransitionList: () => ["Constant Power"],
    });
    expect(fullRes.ok).toBe(true);
    expect(fullRes.data).toEqual({
      videoEffects: ["Lumetri Color", "Gaussian Blur"],
      audioEffects: ["Parametric Equalizer"],
      videoTransitions: ["Cross Dissolve", "Dip to Black"],
      audioTransitions: ["Constant Power"],
      warnings: [],
    });

    // Partial QE failure degrades to [] with warning instead of throwing
    const partialRes = runInVm({
      getVideoEffectList: () => ["Transform"],
      getAudioEffectList: () => {
        throw new Error("Audio plugin list unavailable");
      },
      getVideoTransitionList: () => null,
      getAudioTransitionList: () => ["Exponential Fade"],
    });
    expect(partialRes.ok).toBe(true);
    expect(partialRes.data?.videoEffects).toEqual(["Transform"]);
    expect(partialRes.data?.audioEffects).toEqual([]);
    expect(partialRes.data?.videoTransitions).toEqual([]);
    expect(partialRes.data?.audioTransitions).toEqual(["Exponential Fade"]);
    expect((partialRes.data?.warnings as string[]).length).toBeGreaterThan(0);

    // Missing QE degrades gracefully
    const noQeRes = runInVm(null);
    expect(noQeRes.ok).toBe(true);
    expect(noQeRes.data?.videoEffects).toEqual([]);
    expect((noQeRes.data?.warnings as string[]).length).toBeGreaterThan(0);
  });

  it("merges QE DOM effects/transitions with local MOGRT/LUT/preset scan and filters by kinds and search", async () => {
    const dir = await makeTempDir();
    const mogrtDir = path.join(dir, "mogrts");
    const lutDir = path.join(dir, "luts");
    const presetFile = path.join(dir, "custom.prfpset");
    await fs.mkdir(mogrtDir, { recursive: true });
    await fs.mkdir(lutDir, { recursive: true });

    await fs.writeFile(
      path.join(mogrtDir, "glow-title.mogrt"),
      buildSyntheticZip([
        {
          name: "definition.json",
          content: Buffer.from(
            JSON.stringify({
              name: "Neon Glow Title",
              clientControls: [{ id: "c1", name: "Title Text", controlType: "text" }],
            }),
            "utf8",
          ),
          method: 8,
        },
      ]),
    );
    await fs.writeFile(path.join(lutDir, "Neon_Night.cube"), 'TITLE "Neon"\n', "utf8");
    await fs.writeFile(
      presetFile,
      `<PremiereData><Item><Name>Neon Whip Pan</Name></Item></PremiereData>`,
      "utf8",
    );

    const evalScript = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          videoEffects: ["Lumetri Color", "Gaussian Blur"],
          audioEffects: ["DeNoise"],
          videoTransitions: ["Cross Dissolve"],
          audioTransitions: ["Constant Power"],
          warnings: [],
        },
      }),
    );

    const adapter = new PremiereCepHostAdapter({
      hostJsxPath: "C:\\Pulse\\host.jsx",
      hostHash: "b".repeat(64),
      evalScript,
      localAssetScanOptions: {
        mogrtDirs: [mogrtDir],
        lutDirs: [lutDir],
        presetFiles: [presetFile],
        cacheFilePath: path.join(dir, "premiere-assets-v1.json"),
      },
    });

    // Full merged scan
    const allRaw = await adapter.execute(PREMIERE_METHODS.LIST_INSTALLED_ASSETS, {}, readCtx);
    const all = PremiereListInstalledAssetsResultSchema.parse(allRaw);
    expect(all.totalCount).toBe(8);
    expect(all.assets).toHaveLength(8);
    expect(all.assets.map((a) => a.kind)).toEqual(
      expect.arrayContaining([
        "video_effect",
        "audio_effect",
        "video_transition",
        "audio_transition",
        "mogrt",
        "lut",
        "preset",
      ]),
    );

    // Filter by kinds (local-only avoids unnecessary QE call)
    evalScript.mockClear();
    const localOnlyRaw = await adapter.execute(
      PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
      { kinds: ["mogrt", "preset"] },
      readCtx,
    );
    const localOnly = PremiereListInstalledAssetsResultSchema.parse(localOnlyRaw);
    expect(evalScript).not.toHaveBeenCalled();
    expect(localOnly.assets.map((a) => a.kind)).toEqual(["mogrt", "preset"]);
    expect(localOnly.assets[0]?.controls).toHaveLength(1);

    // Case-insensitive search across merged results + includeMogrtControls: false
    const searchedRaw = await adapter.execute(
      PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
      { search: "neon", includeMogrtControls: false, maxResults: 2 },
      readCtx,
    );
    const searched = PremiereListInstalledAssetsResultSchema.parse(searchedRaw);
    expect(searched.totalCount).toBe(3);
    expect(searched.assets).toHaveLength(2);
    const mogrtMatch = searched.assets.find((a) => a.kind === "mogrt");
    expect(mogrtMatch?.controls).toBeUndefined();
  });
});
