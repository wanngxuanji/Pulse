import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PulseError } from "@pulse/protocol";
import { compositePngOverBackground } from "../src/index.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function buildTestPng(
  width: number,
  height: number,
  colorType: 2 | 6,
  rawPixels: Uint8Array,
  rowFilters?: number[],
): Buffer {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const filtered = Buffer.alloc(height * (1 + stride));

  for (let y = 0; y < height; y += 1) {
    const f = rowFilters?.[y] ?? 0;
    filtered[y * (1 + stride)] = f;
    for (let x = 0; x < stride; x += 1) {
      const cur = rawPixels[y * stride + x]!;
      const a = x >= bpp ? rawPixels[y * stride + x - bpp]! : 0;
      const b = y > 0 ? rawPixels[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y > 0 ? rawPixels[(y - 1) * stride + x - bpp]! : 0;
      let val = cur;
      if (f === 1) val = (cur - a) & 0xff;
      else if (f === 2) val = (cur - b) & 0xff;
      else if (f === 3) val = (cur - ((a + b) >>> 1)) & 0xff;
      else if (f === 4) val = (cur - paeth(a, b, c)) & 0xff;
      filtered[y * (1 + stride) + 1 + x] = val;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(filtered)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function decodeOutputPng(buf: Buffer): { width: number; height: number; pixels: Buffer } {
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idats: Buffer[] = [];
  let sawIend = false;

  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(buf.subarray(offset + 4, offset + 8 + length));
    expect(storedCrc).toBe(computedCrc);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
  }
  expect(sawIend).toBe(true);

  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * (1 + stride)]).toBe(0);
    raw.copy(pixels, y * stride, y * (1 + stride) + 1, (y + 1) * (1 + stride));
  }
  return { width, height, pixels };
}

describe("compositePngOverBackground", () => {
  it("composites straight RGBA over default black and custom RGB across all 5 PNG filter types", () => {
    // 2x5 image so each row exercises one of filters 0..4
    const width = 2;
    const height = 5;
    const rgba = new Uint8Array([
      // Row 0 (None): fully opaque red, fully transparent
      255, 0, 0, 255, 100, 200, 50, 0,
      // Row 1 (Sub): 50% green, 25% blue
      0, 200, 0, 128, 0, 0, 200, 64,
      // Row 2 (Up): 75% white, 100% dark gray
      255, 255, 255, 191, 40, 50, 60, 255,
      // Row 3 (Average): semi-transparent orange & cyan
      240, 120, 20, 100, 10, 220, 230, 150,
      // Row 4 (Paeth): mixed alpha
      180, 90, 45, 200, 15, 30, 240, 50,
    ]);

    const inputPng = buildTestPng(width, height, 6, rgba, [0, 1, 2, 3, 4]);

    // Default black background [0, 0, 0]
    const overBlack = compositePngOverBackground(inputPng);
    const decodedBlack = decodeOutputPng(overBlack);
    expect(decodedBlack.width).toBe(width);
    expect(decodedBlack.height).toBe(height);

    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i]!;
      const g = rgba[i + 1]!;
      const b = rgba[i + 2]!;
      const a = rgba[i + 3]!;
      expect(decodedBlack.pixels[i]).toBe(Math.round((r * a) / 255));
      expect(decodedBlack.pixels[i + 1]).toBe(Math.round((g * a) / 255));
      expect(decodedBlack.pixels[i + 2]).toBe(Math.round((b * a) / 255));
      expect(decodedBlack.pixels[i + 3]).toBe(255);
    }

    // Custom background [20, 100, 220]
    const bg: [number, number, number] = [20, 100, 220];
    const overCustom = compositePngOverBackground(inputPng, bg);
    const decodedCustom = decodeOutputPng(overCustom);
    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i]!;
      const g = rgba[i + 1]!;
      const b = rgba[i + 2]!;
      const a = rgba[i + 3]!;
      expect(decodedCustom.pixels[i]).toBe(Math.round((r * a + bg[0] * (255 - a)) / 255));
      expect(decodedCustom.pixels[i + 1]).toBe(Math.round((g * a + bg[1] * (255 - a)) / 255));
      expect(decodedCustom.pixels[i + 2]).toBe(Math.round((b * a + bg[2] * (255 - a)) / 255));
      expect(decodedCustom.pixels[i + 3]).toBe(255);
    }
  });

  it("returns already-opaque RGB (colorType 2) PNGs untouched", () => {
    const rgb = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
    const rgbPng = buildTestPng(2, 2, 2, rgb);
    const out = compositePngOverBackground(rgbPng, [255, 255, 255]);
    expect(out.equals(rgbPng)).toBe(true);
  });

  it("rejects malformed PNG buffers, corrupt CRCs, and invalid bgRgb with ERR_INVALID_PARAMS", () => {
    expect(() => compositePngOverBackground(Buffer.from("not a png"))).toThrow(PulseError);
    try {
      compositePngOverBackground(Buffer.from("not a png"));
    } catch (err) {
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }

    const validRgba = buildTestPng(1, 1, 6, new Uint8Array([10, 20, 30, 128]));
    const corrupted = Buffer.from(validRgba);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff; // Break IEND CRC
    expect(() => compositePngOverBackground(corrupted)).toThrow(PulseError);

    expect(() => compositePngOverBackground(validRgba, [300, 0, 0])).toThrow(PulseError);
    expect(() => compositePngOverBackground(validRgba, [-1, 0, 0])).toThrow(PulseError);
  });

  it("fails closed with ERR_INVALID_PARAMS on decompression bomb oversized IDAT payload", () => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0); // width = 1
    ihdr.writeUInt32BE(1, 4); // height = 1
    ihdr[8] = 8; // bitDepth
    ihdr[9] = 6; // RGBA -> expected decompressed size = 5 bytes
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    // Highly compressible 100 KB zero payload in a 1x1 PNG
    const oversizedCompressed = deflateSync(Buffer.alloc(100_000, 0));
    const bombPng = Buffer.concat([
      PNG_SIG,
      makeChunk("IHDR", ihdr),
      makeChunk("IDAT", oversizedCompressed),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    expect(() => compositePngOverBackground(bombPng)).toThrow(PulseError);
    try {
      compositePngOverBackground(bombPng);
    } catch (err) {
      expect(err).toBeInstanceOf(PulseError);
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
      expect((err as PulseError).cause).toMatchObject({ code: "ERR_BUFFER_TOO_LARGE" });
    }
  });

  it("rejects invalid colorType, missing IDAT on colorType 2, and unsupported colorType 4", () => {
    const makeRawPng = (colorType: number, includeIdat: boolean): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(1, 0);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 8;
      ihdr[9] = colorType;
      ihdr[10] = 0;
      ihdr[11] = 0;
      ihdr[12] = 0;

      const chunks = [PNG_SIG, makeChunk("IHDR", ihdr)];
      if (includeIdat) {
        chunks.push(makeChunk("IDAT", deflateSync(Buffer.from([0, 128, 255]))));
      }
      chunks.push(makeChunk("IEND", Buffer.alloc(0)));
      return Buffer.concat(chunks);
    };

    // Invalid colorType 99
    expect(() => compositePngOverBackground(makeRawPng(99, true))).toThrow(PulseError);
    try {
      compositePngOverBackground(makeRawPng(99, true));
    } catch (err) {
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }

    // colorType 2 (RGB) missing IDAT
    expect(() => compositePngOverBackground(makeRawPng(2, false))).toThrow(PulseError);
    try {
      compositePngOverBackground(makeRawPng(2, false));
    } catch (err) {
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }

    // colorType 4 (Grayscale+Alpha) rejected rather than passed through uncomposited
    expect(() => compositePngOverBackground(makeRawPng(4, true))).toThrow(PulseError);
    try {
      compositePngOverBackground(makeRawPng(4, true));
    } catch (err) {
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }
  });
});
