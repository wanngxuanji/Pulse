import { deflateSync, inflateSync } from "node:zlib";
import { PulseError } from "@pulse/protocol";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DIMENSION = 32_768;
const MAX_PIXELS = 64_000_000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC32_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function encodeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcPayload = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(crcPayload), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function validateRgb(bgRgb: [number, number, number]): [number, number, number] {
  if (!Array.isArray(bgRgb) || bgRgb.length !== 3) {
    throw new PulseError("ERR_INVALID_PARAMS", "bgRgb must be a 3-element [r, g, b] tuple");
  }
  const [r, g, b] = bgRgb;
  for (const ch of [r, g, b]) {
    if (typeof ch !== "number" || !Number.isFinite(ch) || ch < 0 || ch > 255) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        "bgRgb channel values must be finite numbers in [0, 255]",
      );
    }
  }
  return [Math.round(r), Math.round(g), Math.round(b)];
}

/**
 * Pure-JS PNG alpha compositor built solely on Node's built-in `node:zlib`.
 *
 * - For 8-bit non-interlaced RGBA PNGs (`colorType === 6`): unfilters all 5 PNG
 *   scanline filter modes (None, Sub, Up, Average, Paeth), composites straight
 *   alpha onto `bgRgb` (default `[0, 0, 0]`), sets output alpha to `255`, and
 *   re-encodes a spec-compliant PNG (`IHDR` + `IDAT` + `IEND` with exact CRCs).
 * - For already-opaque non-RGBA PNGs (e.g. `colorType === 2` RGB): validates the
 *   container and returns `pngBytes` untouched.
 */
export function compositePngOverBackground(
  pngBytes: Buffer,
  bgRgb: [number, number, number] = [0, 0, 0],
): Buffer {
  const [bgR, bgG, bgB] = validateRgb(bgRgb);

  if (!Buffer.isBuffer(pngBytes) || pngBytes.length < 33) {
    throw new PulseError("ERR_INVALID_PARAMS", "Input buffer is too small to be a valid PNG");
  }
  if (!pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid PNG signature");
  }

  let offset = 8;
  let ihdrData: Buffer | null = null;
  const idatChunks: Buffer[] = [];
  let sawIend = false;

  while (offset < pngBytes.length) {
    if (offset + 12 > pngBytes.length) {
      throw new PulseError("ERR_INVALID_PARAMS", "Truncated PNG chunk header");
    }
    const length = pngBytes.readUInt32BE(offset);
    if (offset + 12 + length > pngBytes.length) {
      throw new PulseError("ERR_INVALID_PARAMS", "Truncated PNG chunk payload");
    }

    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const type = pngBytes.subarray(typeStart, dataStart).toString("ascii");
    const storedCrc = pngBytes.readUInt32BE(dataEnd);
    const computedCrc = crc32(pngBytes.subarray(typeStart, dataEnd));

    if (storedCrc !== computedCrc) {
      throw new PulseError("ERR_INVALID_PARAMS", `Corrupt CRC32 in PNG chunk '${type}'`);
    }

    const data = pngBytes.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (ihdrData === null) {
      if (type !== "IHDR" || data.length !== 13) {
        throw new PulseError("ERR_INVALID_PARAMS", "PNG must start with a 13-byte IHDR chunk");
      }
      ihdrData = data;
      continue;
    }

    if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      if (data.length !== 0) {
        throw new PulseError("ERR_INVALID_PARAMS", "PNG IEND chunk must be empty");
      }
      sawIend = true;
      break;
    }
  }

  if (ihdrData === null || !sawIend) {
    throw new PulseError("ERR_INVALID_PARAMS", "Incomplete PNG container (missing IHDR or IEND)");
  }

  const width = ihdrData.readUInt32BE(0);
  const height = ihdrData.readUInt32BE(4);
  const bitDepth = ihdrData[8]!;
  const colorType = ihdrData[9]!;
  const compressionMethod = ihdrData[10]!;
  const filterMethod = ihdrData[11]!;
  const interlaceMethod = ihdrData[12]!;

  if (
    width === 0 ||
    height === 0 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION ||
    width * height > MAX_PIXELS
  ) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "PNG dimensions are invalid or exceed safety limits",
      {
        width,
        height,
      },
    );
  }
  if (compressionMethod !== 0 || filterMethod !== 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "Unsupported PNG compression or filter method");
  }

  const validColorTypes = new Set([0, 2, 3, 4, 6]);
  if (!validColorTypes.has(colorType)) {
    throw new PulseError("ERR_INVALID_PARAMS", `Invalid PNG colorType: ${colorType}`, {
      colorType,
    });
  }

  if (idatChunks.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "PNG is missing IDAT image data");
  }

  if (colorType === 4) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Unsupported PNG colorType 4 (Grayscale+Alpha); convert to 8-bit RGBA before compositing",
      { colorType },
    );
  }

  // Non-RGBA opaque PNGs (colorType 0 Grayscale, 2 RGB, 3 Indexed) are returned untouched
  if (colorType !== 6) {
    return pngBytes;
  }

  if (bitDepth !== 8 || interlaceMethod !== 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Only 8-bit non-interlaced RGBA PNGs are supported for alpha compositing",
      { bitDepth, interlaceMethod },
    );
  }

  const bpp = 4;
  const stride = width * bpp;
  const expectedLength = height * (1 + stride);

  let rawScanlines: Buffer;
  try {
    rawScanlines = inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: expectedLength + 1,
    });
  } catch (err) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Failed to decompress PNG IDAT stream (corrupt or oversized payload)",
      { expectedLength },
      { cause: err },
    );
  }

  if (rawScanlines.length !== expectedLength) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Decompressed PNG scanline length does not match IHDR dimensions",
      { expectedLength, actualLength: rawScanlines.length },
    );
  }

  const pixels = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    const filterType = rawScanlines[rowStart]!;
    const outRowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const filt = rawScanlines[rowStart + 1 + x]!;
      const a = x >= bpp ? pixels[outRowStart + x - bpp]! : 0;
      const b = y > 0 ? pixels[prevRowStart + x]! : 0;
      const c = x >= bpp && y > 0 ? pixels[prevRowStart + x - bpp]! : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = filt;
          break;
        case 1:
          recon = (filt + a) & 0xff;
          break;
        case 2:
          recon = (filt + b) & 0xff;
          break;
        case 3:
          recon = (filt + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (filt + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new PulseError(
            "ERR_INVALID_PARAMS",
            `Unsupported PNG scanline filter type: ${filterType}`,
          );
      }
      pixels[outRowStart + x] = recon;
    }
  }

  // Straight alpha composite onto bgRgb and force output alpha to 255
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i]!;
    const g = pixels[i + 1]!;
    const b = pixels[i + 2]!;
    const a = pixels[i + 3]!;
    const invA = 255 - a;
    pixels[i] = Math.round((r * a + bgR * invA) / 255);
    pixels[i + 1] = Math.round((g * a + bgG * invA) / 255);
    pixels[i + 2] = Math.round((b * a + bgB * invA) / 255);
    pixels[i + 3] = 255;
  }

  // Re-encode with filter type 0 (None) on every scanline
  const outScanlines = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const outRowOffset = y * (1 + stride);
    outScanlines[outRowOffset] = 0;
    pixels.copy(outScanlines, outRowOffset + 1, y * stride, (y + 1) * stride);
  }

  const compressedIdat = deflateSync(outScanlines);
  return Buffer.concat([
    PNG_SIGNATURE,
    encodeChunk("IHDR", Buffer.from(ihdrData)),
    encodeChunk("IDAT", compressedIdat),
    encodeChunk("IEND", Buffer.alloc(0)),
  ]);
}
