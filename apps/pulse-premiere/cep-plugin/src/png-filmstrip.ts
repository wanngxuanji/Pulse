import { deflateSync, inflateSync } from "node:zlib";
import { PulseError } from "@pulse/protocol";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DIMENSION = 16_384;
const MAX_PIXELS = 64_000_000;
const DEFAULT_MAX_TILE_WIDTH = 480;
const SEPARATOR_PX = 4;
const SEPARATOR_RGBA: readonly [number, number, number, number] = [18, 18, 22, 255];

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

interface DecodedRgbaImage {
  width: number;
  height: number;
  rgba: Buffer;
}

function decodePngToOpaqueRgba(pngBytes: Buffer): DecodedRgbaImage {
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

  if (ihdrData === null || !sawIend || idatChunks.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "Incomplete PNG container (missing IHDR/IDAT/IEND)");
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
    );
  }
  if (compressionMethod !== 0 || filterMethod !== 0 || interlaceMethod !== 0 || bitDepth !== 8) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Only 8-bit non-interlaced PNGs are supported for filmstrip stitching",
    );
  }

  let bpp: number;
  if (colorType === 6) {
    bpp = 4;
  } else if (colorType === 2) {
    bpp = 3;
  } else if (colorType === 0) {
    bpp = 1;
  } else {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Unsupported PNG colorType for filmstrip stitching: ${colorType}`,
    );
  }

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
      undefined,
      { cause: err },
    );
  }

  if (rawScanlines.length !== expectedLength) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Decompressed PNG scanline length does not match IHDR dimensions",
    );
  }

  const reconstructed = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    const filterType = rawScanlines[rowStart]!;
    const outRowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const filt = rawScanlines[rowStart + 1 + x]!;
      const a = x >= bpp ? reconstructed[outRowStart + x - bpp]! : 0;
      const b = y > 0 ? reconstructed[prevRowStart + x]! : 0;
      const c = x >= bpp && y > 0 ? reconstructed[prevRowStart + x - bpp]! : 0;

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
      reconstructed[outRowStart + x] = recon;
    }
  }

  const rgba = Buffer.allocUnsafe(width * height * 4);
  if (colorType === 6) {
    for (let i = 0; i < reconstructed.length; i += 4) {
      const a = reconstructed[i + 3]!;
      rgba[i] = Math.round((reconstructed[i]! * a) / 255);
      rgba[i + 1] = Math.round((reconstructed[i + 1]! * a) / 255);
      rgba[i + 2] = Math.round((reconstructed[i + 2]! * a) / 255);
      rgba[i + 3] = 255;
    }
  } else if (colorType === 2) {
    for (let src = 0, dst = 0; src < reconstructed.length; src += 3, dst += 4) {
      rgba[dst] = reconstructed[src]!;
      rgba[dst + 1] = reconstructed[src + 1]!;
      rgba[dst + 2] = reconstructed[src + 2]!;
      rgba[dst + 3] = 255;
    }
  } else {
    for (let src = 0, dst = 0; src < reconstructed.length; src += 1, dst += 4) {
      const gray = reconstructed[src]!;
      rgba[dst] = gray;
      rgba[dst + 1] = gray;
      rgba[dst + 2] = gray;
      rgba[dst + 3] = 255;
    }
  }

  return { width, height, rgba };
}

function downsampleRgbaBox(src: DecodedRgbaImage, dstW: number, dstH: number): Buffer {
  if (src.width === dstW && src.height === dstH) {
    return src.rgba;
  }

  const out = Buffer.allocUnsafe(dstW * dstH * 4);
  const scaleX = src.width / dstW;
  const scaleY = src.height / dstH;

  for (let dy = 0; dy < dstH; dy += 1) {
    const sy0 = Math.min(src.height - 1, Math.floor(dy * scaleY));
    const sy1 = Math.min(src.height, Math.max(sy0 + 1, Math.ceil((dy + 1) * scaleY)));

    for (let dx = 0; dx < dstW; dx += 1) {
      const sx0 = Math.min(src.width - 1, Math.floor(dx * scaleX));
      const sx1 = Math.min(src.width, Math.max(sx0 + 1, Math.ceil((dx + 1) * scaleX)));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let count = 0;

      for (let sy = sy0; sy < sy1; sy += 1) {
        const rowOff = sy * src.width * 4;
        for (let sx = sx0; sx < sx1; sx += 1) {
          const p = rowOff + sx * 4;
          sumR += src.rgba[p]!;
          sumG += src.rgba[p + 1]!;
          sumB += src.rgba[p + 2]!;
          count += 1;
        }
      }

      const dstOff = (dy * dstW + dx) * 4;
      out[dstOff] = Math.round(sumR / count);
      out[dstOff + 1] = Math.round(sumG / count);
      out[dstOff + 2] = Math.round(sumB / count);
      out[dstOff + 3] = 255;
    }
  }

  return out;
}

function encodeOpaqueRgbaPng(width: number, height: number, rgba: Buffer): Buffer {
  const stride = width * 4;
  const rawScanlines = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + stride);
    rawScanlines[rowOff] = 0;
    rgba.copy(rawScanlines, rowOff + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIGNATURE,
    encodeChunk("IHDR", ihdr),
    encodeChunk("IDAT", deflateSync(rawScanlines)),
    encodeChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Pure-JS PNG filmstrip stitcher built solely on Node's built-in `node:zlib`.
 * Decodes each PNG frame (with bounded `inflateSync` and CRC32 verification),
 * box-downsamples to `maxTileWidth`, tiles into a grid with dark separator borders,
 * and encodes a spec-compliant opaque RGBA PNG.
 */
export function stitchPngFilmstrip(
  frames: Array<{ png: Buffer; timeSec: number }>,
  options?: { columns?: number; maxTileWidth?: number },
): { png: Buffer; width: number; height: number } {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "At least one frame is required to stitch a filmstrip",
    );
  }

  const decodedFrames = frames.map((frame) => decodePngToOpaqueRgba(frame.png));
  const first = decodedFrames[0]!;

  const maxTileWidth =
    options?.maxTileWidth !== undefined &&
    Number.isFinite(options.maxTileWidth) &&
    options.maxTileWidth >= 1
      ? Math.round(options.maxTileWidth)
      : DEFAULT_MAX_TILE_WIDTH;

  const tileW = Math.max(1, Math.min(first.width, maxTileWidth));
  const tileH = Math.max(1, Math.round((first.height * tileW) / first.width));

  const requestedCols =
    options?.columns !== undefined && Number.isFinite(options.columns) && options.columns >= 1
      ? Math.floor(options.columns)
      : Math.min(frames.length, 3);
  const columns = Math.max(1, Math.min(frames.length, requestedCols));
  const rows = Math.ceil(frames.length / columns);

  const outWidth = columns * tileW + (columns + 1) * SEPARATOR_PX;
  const outHeight = rows * tileH + (rows + 1) * SEPARATOR_PX;
  if (outWidth > MAX_DIMENSION || outHeight > MAX_DIMENSION || outWidth * outHeight > MAX_PIXELS) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Stitched filmstrip dimensions exceed safety limits",
    );
  }

  const canvas = Buffer.allocUnsafe(outWidth * outHeight * 4);
  for (let i = 0; i < canvas.length; i += 4) {
    canvas[i] = SEPARATOR_RGBA[0];
    canvas[i + 1] = SEPARATOR_RGBA[1];
    canvas[i + 2] = SEPARATOR_RGBA[2];
    canvas[i + 3] = SEPARATOR_RGBA[3];
  }

  for (let idx = 0; idx < decodedFrames.length; idx += 1) {
    const tile = downsampleRgbaBox(decodedFrames[idx]!, tileW, tileH);
    const col = idx % columns;
    const row = Math.floor(idx / columns);
    const dstX = SEPARATOR_PX + col * (tileW + SEPARATOR_PX);
    const dstY = SEPARATOR_PX + row * (tileH + SEPARATOR_PX);

    for (let y = 0; y < tileH; y += 1) {
      const srcStart = y * tileW * 4;
      const dstStart = ((dstY + y) * outWidth + dstX) * 4;
      tile.copy(canvas, dstStart, srcStart, srcStart + tileW * 4);
    }
  }

  return {
    png: encodeOpaqueRgbaPng(outWidth, outHeight, canvas),
    width: outWidth,
    height: outHeight,
  };
}
