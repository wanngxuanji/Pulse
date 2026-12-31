import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync, deflateSync, inflateRawSync } from "node:zlib";
import { PulseError } from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { patchMogrtPosterBuffer, patchMogrtPosterPng } from "../src/mogrt-thumbnail.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Independent CRC32 test oracle
function testCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(testCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeRgbaPng(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + stride);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelFn(x, y);
      const off = row + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeIhdrOnlyPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 255]))),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function readRgbaPixelsFromUnfilteredPng(png: Buffer): {
  width: number;
  height: number;
  pixels: Buffer;
} {
  expect(png.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.subarray(pos + 4, pos + 8).toString("ascii");
    const data = png.subarray(pos + 8, pos + 8 + len);
    const storedCrc = png.readUInt32BE(pos + 8 + len);
    expect(storedCrc).toBe(testCrc32(png.subarray(pos + 4, pos + 8 + len)));
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === "IDAT") {
      idat.push(data);
    }
    pos += 12 + len;
  }
  const raw = inflateRawSync(Buffer.concat(idat).subarray(2, -4));
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * (1 + stride)]).toBe(0);
    raw.copy(pixels, y * stride, y * (1 + stride) + 1, (y + 1) * (1 + stride));
  }
  return { width, height, pixels };
}

interface ZipSpecEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  dataDescriptor?: "none" | "signed" | "unsigned";
  extra?: Buffer;
}

function buildZip(
  entries: ZipSpecEntry[],
  options?: { comment?: Buffer; zip64Locator?: boolean; forceZip64EocdCount?: boolean },
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = testCrc32(entry.data);
    const extra = entry.extra ?? Buffer.alloc(0);
    const ddMode = entry.dataDescriptor ?? "none";
    const flags = 0x0800 | (ddMode !== "none" ? 0x0008 : 0);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(method === 8 ? 20 : 10, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5678, 12);
    lfh.writeUInt32LE(ddMode !== "none" ? 0 : crc, 14);
    lfh.writeUInt32LE(ddMode !== "none" ? 0 : payload.length, 18);
    lfh.writeUInt32LE(ddMode !== "none" ? 0 : entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extra.length, 28);

    localParts.push(lfh, nameBuf, extra, payload);
    let spanLen = lfh.length + nameBuf.length + extra.length + payload.length;

    if (ddMode === "signed") {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(payload.length, 8);
      dd.writeUInt32LE(entry.data.length, 12);
      localParts.push(dd);
      spanLen += dd.length;
    } else if (ddMode === "unsigned") {
      const dd = Buffer.alloc(12);
      dd.writeUInt32LE(crc, 0);
      dd.writeUInt32LE(payload.length, 4);
      dd.writeUInt32LE(entry.data.length, 8);
      localParts.push(dd);
      spanLen += dd.length;
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(method === 8 ? 20 : 10, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5678, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += spanLen;
  }

  const cdBuf = Buffer.concat(cdParts);
  const locator = options?.zip64Locator
    ? (() => {
        const loc = Buffer.alloc(20);
        loc.writeUInt32LE(0x07064b50, 0);
        loc.writeUInt32LE(0, 4);
        loc.writeBigUInt64LE(BigInt(offset + cdBuf.length), 8);
        loc.writeUInt32LE(1, 16);
        return loc;
      })()
    : Buffer.alloc(0);

  const comment = options?.comment ?? Buffer.alloc(0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(options?.forceZip64EocdCount ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(options?.forceZip64EocdCount ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(comment.length, 20);

  return Buffer.concat([...localParts, cdBuf, locator, eocd, comment]);
}

function readZipEntries(zip: Buffer): Map<string, { data: Buffer; flags: number; method: number }> {
  let eocdOffset = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const count = zip.readUInt16LE(eocdOffset + 10);
  const cdSize = zip.readUInt32LE(eocdOffset + 12);
  const cdOffset = zip.readUInt32LE(eocdOffset + 16);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const out = new Map<string, { data: Buffer; flags: number; method: number }>();
  let pos = cdOffset;
  for (let idx = 0; idx < count; idx += 1) {
    expect(zip.readUInt32LE(pos)).toBe(0x02014b50);
    const flags = zip.readUInt16LE(pos + 8);
    const method = zip.readUInt16LE(pos + 10);
    const crc = zip.readUInt32LE(pos + 16);
    const compSize = zip.readUInt32LE(pos + 20);
    const uncompSize = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const localOff = zip.readUInt32LE(pos + 42);
    const name = zip.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    expect(zip.readUInt32LE(localOff)).toBe(0x04034b50);
    const lNameLen = zip.readUInt16LE(localOff + 26);
    const lExtraLen = zip.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = zip.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length).toBe(uncompSize);
    expect(testCrc32(data)).toBe(crc);

    out.set(name, { data, flags, method });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  expect(pos).toBe(cdOffset + cdSize);
  return out;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-mogrt-thumb-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("patchMogrtPosterBuffer", () => {
  it("replaces thumb.png at its original dimensions with box-downsampled poster pixels and preserves sibling entries before and after verbatim", () => {
    const definitionJson = Buffer.from(JSON.stringify({ name: "Lower Third", version: 1 }));
    const oldThumb = makeRgbaPng(2, 2, () => [10, 20, 30, 255]);
    const projectAegraphic = Buffer.alloc(1024);
    for (let i = 0; i < projectAegraphic.length; i += 1) {
      projectAegraphic[i] = (i * 37 + 13) & 0xff;
    }

    const mogrtZip = buildZip(
      [
        { name: "definition.json", data: definitionJson, method: 8 },
        { name: "thumb.png", data: oldThumb, method: 8 },
        { name: "project.aegraphic", data: projectAegraphic, method: 0 },
      ],
      { comment: Buffer.from("AE MOGRT") },
    );

    // 4x4 poster with 4 distinct 2x2 quadrants -> should box-downsample cleanly to 2x2
    const posterPng = makeRgbaPng(4, 4, (x, y) => {
      if (x < 2 && y < 2) return [240, 0, 0, 255];
      if (x >= 2 && y < 2) return [0, 220, 0, 255];
      if (x < 2 && y >= 2) return [0, 0, 200, 255];
      return [255, 255, 0, 255];
    });

    const { buffer: patchedZip, result } = patchMogrtPosterBuffer(mogrtZip, posterPng);
    expect(result).toEqual({
      patched: true,
      width: 2,
      height: 2,
      entryName: "thumb.png",
    });

    const entries = readZipEntries(patchedZip);
    expect(entries.size).toBe(3);
    expect(entries.get("definition.json")?.data).toEqual(definitionJson);
    expect(entries.get("project.aegraphic")?.data).toEqual(projectAegraphic);
    expect(entries.get("project.aegraphic")?.method).toBe(0);

    const newThumb = entries.get("thumb.png")!;
    expect(newThumb.flags & 0x0008).toBe(0);
    const decoded = readRgbaPixelsFromUnfilteredPng(newThumb.data);
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(2);
    expect([...decoded.pixels]).toEqual([
      240, 0, 0, 255, 0, 220, 0, 255, 0, 0, 200, 255, 255, 255, 0, 255,
    ]);
  });

  it("supports sibling entries with general-purpose bit 3 data descriptors (signed and unsigned) and shifts Central Directory offsets accurately", () => {
    const defBuf = Buffer.from('{"template":"with-dd"}');
    const thumbBuf = makeRgbaPng(2, 2, () => [0, 0, 0, 255]);
    const midBuf = Buffer.from("signed data descriptor sibling payload repeated ".repeat(10));
    const tailBuf = Buffer.from("unsigned data descriptor trailing entry!");

    const mogrtZip = buildZip([
      { name: "definition.json", data: defBuf, method: 8, dataDescriptor: "signed" },
      { name: "thumb.png", data: thumbBuf, method: 0, dataDescriptor: "signed" },
      { name: "assets/extra.bin", data: midBuf, method: 8, dataDescriptor: "signed" },
      { name: "project.aegraphic", data: tailBuf, method: 8, dataDescriptor: "unsigned" },
    ]);

    const posterPng = makeRgbaPng(2, 2, () => [12, 180, 240, 255]);
    const { buffer: patchedZip, result } = patchMogrtPosterBuffer(mogrtZip, posterPng);
    expect(result.patched).toBe(true);
    expect(result.entryName).toBe("thumb.png");

    const entries = readZipEntries(patchedZip);
    expect(entries.get("definition.json")?.data).toEqual(defBuf);
    expect(entries.get("assets/extra.bin")?.data).toEqual(midBuf);
    expect(entries.get("project.aegraphic")?.data).toEqual(tailBuf);
    expect(entries.get("thumb.png")!.flags & 0x0008).toBe(0);

    const decoded = readRgbaPixelsFromUnfilteredPng(entries.get("thumb.png")!.data);
    expect([...decoded.pixels.subarray(0, 4)]).toEqual([12, 180, 240, 255]);
  });

  it("falls back to a single root-level thumb*.png when exact thumb.png is absent", () => {
    const defBuf = Buffer.from("{}");
    const oldThumb = makeRgbaPng(3, 2, () => [5, 5, 5, 255]);
    const mogrtZip = buildZip([
      { name: "definition.json", data: defBuf },
      { name: "thumbnail.png", data: oldThumb },
    ]);
    const posterPng = makeRgbaPng(3, 2, () => [200, 100, 50, 255]);

    const { buffer: patchedZip, result } = patchMogrtPosterBuffer(mogrtZip, posterPng);
    expect(result).toEqual({
      patched: true,
      width: 3,
      height: 2,
      entryName: "thumbnail.png",
    });
    const entries = readZipEntries(patchedZip);
    const decoded = readRgbaPixelsFromUnfilteredPng(entries.get("thumbnail.png")!.data);
    expect([...decoded.pixels.subarray(0, 4)]).toEqual([200, 100, 50, 255]);
  });

  it("returns patched:false with warning and original buffer when thumb.png is absent", () => {
    const mogrtZip = buildZip([{ name: "definition.json", data: Buffer.from("{}") }]);
    const posterPng = makeRgbaPng(2, 2, () => [255, 0, 0, 255]);

    const { buffer, result } = patchMogrtPosterBuffer(mogrtZip, posterPng);
    expect(buffer).toBe(mogrtZip);
    expect(result.patched).toBe(false);
    expect(result.width).toBe(0);
    expect(result.height).toBe(0);
    expect(result.warning).toMatch(/No thumb\.png/i);
  });

  it("returns patched:false with warning without corrupting archive when ZIP64 markers are present", () => {
    const thumbBuf = makeRgbaPng(2, 2, () => [0, 0, 0, 255]);
    const posterPng = makeRgbaPng(2, 2, () => [255, 0, 0, 255]);

    const zipWithLocator = buildZip([{ name: "thumb.png", data: thumbBuf }], {
      zip64Locator: true,
    });
    const res1 = patchMogrtPosterBuffer(zipWithLocator, posterPng);
    expect(res1.buffer).toBe(zipWithLocator);
    expect(res1.result.patched).toBe(false);
    expect(res1.result.warning).toMatch(/ZIP64/i);

    const zipWithSentinel = buildZip([{ name: "thumb.png", data: thumbBuf }], {
      forceZip64EocdCount: true,
    });
    const res2 = patchMogrtPosterBuffer(zipWithSentinel, posterPng);
    expect(res2.buffer).toBe(zipWithSentinel);
    expect(res2.result.patched).toBe(false);
    expect(res2.result.warning).toMatch(/ZIP64/i);
  });

  it("rejects path traversal, absolute paths, NUL bytes, and excessive entry counts with ERR_HOST_EXECUTION", () => {
    const posterPng = makeRgbaPng(2, 2, () => [1, 2, 3, 255]);
    const badNames = ["../evil.txt", "nested/../../evil.txt", "/etc/passwd", "\\win\\sys", "a\0b"];

    for (const name of badNames) {
      const badZip = buildZip([{ name, data: Buffer.from("bad") }]);
      expect(() => patchMogrtPosterBuffer(badZip, posterPng)).toThrow(PulseError);
      try {
        patchMogrtPosterBuffer(badZip, posterPng);
      } catch (err) {
        expect((err as PulseError).code).toBe("ERR_HOST_EXECUTION");
      }
    }

    const tooManyEntries: ZipSpecEntry[] = Array.from({ length: 2049 }, (_, i) => ({
      name: `f${i}.txt`,
      data: Buffer.from("x"),
      method: 0 as const,
    }));
    const bombZip = buildZip(tooManyEntries);
    expect(() => patchMogrtPosterBuffer(bombZip, posterPng)).toThrow(PulseError);
  });

  it("rejects oversized or corrupt poster and target PNGs", () => {
    const validThumb = makeRgbaPng(2, 2, () => [0, 0, 0, 255]);
    const validZip = buildZip([{ name: "thumb.png", data: validThumb }]);

    expect(() => patchMogrtPosterBuffer(validZip, Buffer.from("not-a-png"))).toThrow(PulseError);

    const oversizedPoster = makeFakeIhdrOnlyPng(16_385, 2);
    expect(() => patchMogrtPosterBuffer(validZip, oversizedPoster)).toThrow(PulseError);

    const oversizedThumb = makeFakeIhdrOnlyPng(4097, 2);
    const badThumbZip = buildZip([{ name: "thumb.png", data: oversizedThumb }]);
    expect(() => patchMogrtPosterBuffer(badThumbZip, validThumb)).toThrow(PulseError);
  });
});

describe("patchMogrtPosterPng", () => {
  it("atomically replaces valid .mogrt on disk and leaves no temporary files behind", async () => {
    const dir = await makeTempDir();
    const mogrtPath = path.join(dir, "Title.mogrt");
    const defBuf = Buffer.from('{"id":"title"}');
    const oldThumb = makeRgbaPng(2, 2, () => [0, 0, 0, 255]);
    await fs.writeFile(
      mogrtPath,
      buildZip([
        { name: "definition.json", data: defBuf },
        { name: "thumb.png", data: oldThumb },
      ]),
    );

    const posterPng = makeRgbaPng(2, 2, () => [33, 66, 99, 255]);
    const result = await patchMogrtPosterPng(mogrtPath, posterPng);
    expect(result).toEqual({ patched: true, width: 2, height: 2, entryName: "thumb.png" });

    const dirEntries = await fs.readdir(dir);
    expect(dirEntries).toEqual(["Title.mogrt"]);

    const patchedEntries = readZipEntries(await fs.readFile(mogrtPath));
    expect(patchedEntries.get("definition.json")?.data).toEqual(defBuf);
    const decoded = readRgbaPixelsFromUnfilteredPng(patchedEntries.get("thumb.png")!.data);
    expect([...decoded.pixels.subarray(0, 4)]).toEqual([33, 66, 99, 255]);
  });

  it("leaves the original .mogrt intact and cleans up temp files on invalid poster PNG", async () => {
    const dir = await makeTempDir();
    const mogrtPath = path.join(dir, "KeepIntact.mogrt");
    const originalZip = buildZip([
      { name: "definition.json", data: Buffer.from("{}") },
      { name: "thumb.png", data: makeRgbaPng(2, 2, () => [7, 8, 9, 255]) },
    ]);
    await fs.writeFile(mogrtPath, originalZip);
    const origSha = createHash("sha256").update(originalZip).digest("hex");

    await expect(patchMogrtPosterPng(mogrtPath, Buffer.from("invalid-png"))).rejects.toThrow(
      PulseError,
    );

    const afterBytes = await fs.readFile(mogrtPath);
    expect(createHash("sha256").update(afterBytes).digest("hex")).toBe(origSha);
    expect(await fs.readdir(dir)).toEqual(["KeepIntact.mogrt"]);
  });

  it("does not rewrite the file when thumb.png is absent", async () => {
    const dir = await makeTempDir();
    const mogrtPath = path.join(dir, "NoThumb.mogrt");
    const originalZip = buildZip([{ name: "definition.json", data: Buffer.from("{}") }]);
    await fs.writeFile(mogrtPath, originalZip);
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(mogrtPath, past, past);
    const beforeStat = await fs.stat(mogrtPath);

    const result = await patchMogrtPosterPng(
      mogrtPath,
      makeRgbaPng(2, 2, () => [255, 0, 0, 255]),
    );
    expect(result.patched).toBe(false);
    expect(result.warning).toMatch(/No thumb\.png/i);

    const afterStat = await fs.stat(mogrtPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(await fs.readFile(mogrtPath)).toEqual(originalZip);
  });
});
