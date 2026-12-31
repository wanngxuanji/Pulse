import { deflateSync, inflateSync } from "node:zlib";
import { PulseError } from "@pulse/protocol";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DIMENSION = 32_768;
const MAX_PIXELS = 64_000_000;
const DEFAULT_MAX_TILE_WIDTH = 480;
const BORDER_PX = 2;
const BORDER_RGBA: readonly [number, number, number, number] = [24, 24, 28, 255];

export interface ContactSheetFrameInput {
  png: Buffer;
  timeSec: number;
}

export interface StitchPngContactSheetOptions {
  columns?: number;
  maxTileWidth?: number;
}

export interface DecodedRgbaImage {
  width: number;
  height: number;
  pixels: Buffer;
}

export interface DownsampledPngResult {
  png: Buffer;
  width: number;
  height: number;
}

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

export function crc32(buffer: Buffer): number {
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

export function decodePngToRgba(pngBytes: Buffer): DecodedRgbaImage {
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
      { width, height },
    );
  }

  if (compressionMethod !== 0 || filterMethod !== 0 || interlaceMethod !== 0 || bitDepth !== 8) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      "Only 8-bit non-interlaced PNGs are supported for contact-sheet stitching",
      { bitDepth, interlaceMethod },
    );
  }

  if (colorType !== 2 && colorType !== 6) {
    throw new PulseError(
      "ERR_INVALID_PARAMS",
      `Only 8-bit RGB (colorType 2) and RGBA (colorType 6) PNGs are supported (got ${colorType})`,
      { colorType },
    );
  }

  const bpp = colorType === 6 ? 4 : 3;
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

  const unfiltered = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    const filterType = rawScanlines[rowStart]!;
    const outRowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const filt = rawScanlines[rowStart + 1 + x]!;
      const a = x >= bpp ? unfiltered[outRowStart + x - bpp]! : 0;
      const b = y > 0 ? unfiltered[prevRowStart + x]! : 0;
      const c = x >= bpp && y > 0 ? unfiltered[prevRowStart + x - bpp]! : 0;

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
      unfiltered[outRowStart + x] = recon;
    }
  }

  if (colorType === 6) {
    return { width, height, pixels: unfiltered };
  }

  // Expand RGB to opaque RGBA
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let srcIdx = 0, dstIdx = 0; srcIdx < unfiltered.length; srcIdx += 3, dstIdx += 4) {
    rgba[dstIdx] = unfiltered[srcIdx]!;
    rgba[dstIdx + 1] = unfiltered[srcIdx + 1]!;
    rgba[dstIdx + 2] = unfiltered[srcIdx + 2]!;
    rgba[dstIdx + 3] = 255;
  }
  return { width, height, pixels: rgba };
}

export function resampleRgba(src: DecodedRgbaImage, dstWidth: number, dstHeight: number): Buffer {
  if (src.width === dstWidth && src.height === dstHeight) {
    return src.pixels;
  }

  const out = Buffer.allocUnsafe(dstWidth * dstHeight * 4);
  const scaleX = src.width / dstWidth;
  const scaleY = src.height / dstHeight;

  // Box-filter downsampling when shrinking, nearest-neighbor when expanding
  if (scaleX >= 1 && scaleY >= 1) {
    for (let dy = 0; dy < dstHeight; dy += 1) {
      const sy0 = Math.floor(dy * scaleY);
      const sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.ceil((dy + 1) * scaleY)));
      for (let dx = 0; dx < dstWidth; dx += 1) {
        const sx0 = Math.floor(dx * scaleX);
        const sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.ceil((dx + 1) * scaleX)));

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let aSum = 0;
        let count = 0;

        for (let sy = sy0; sy < sy1; sy += 1) {
          const rowBase = sy * src.width * 4;
          for (let sx = sx0; sx < sx1; sx += 1) {
            const p = rowBase + sx * 4;
            rSum += src.pixels[p]!;
            gSum += src.pixels[p + 1]!;
            bSum += src.pixels[p + 2]!;
            aSum += src.pixels[p + 3]!;
            count += 1;
          }
        }

        const dstIdx = (dy * dstWidth + dx) * 4;
        out[dstIdx] = Math.round(rSum / count);
        out[dstIdx + 1] = Math.round(gSum / count);
        out[dstIdx + 2] = Math.round(bSum / count);
        out[dstIdx + 3] = Math.round(aSum / count);
      }
    }
    return out;
  }

  for (let dy = 0; dy < dstHeight; dy += 1) {
    const sy = Math.min(src.height - 1, Math.floor(dy * scaleY));
    const srcRow = sy * src.width * 4;
    const dstRow = dy * dstWidth * 4;
    for (let dx = 0; dx < dstWidth; dx += 1) {
      const sx = Math.min(src.width - 1, Math.floor(dx * scaleX));
      const sp = srcRow + sx * 4;
      const dp = dstRow + dx * 4;
      out[dp] = src.pixels[sp]!;
      out[dp + 1] = src.pixels[sp + 1]!;
      out[dp + 2] = src.pixels[sp + 2]!;
      out[dp + 3] = src.pixels[sp + 3]!;
    }
  }
  return out;
}

export function encodeRgbaPng(width: number, height: number, pixels: Buffer): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const rawScanlines = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    const rowOut = y * (1 + stride);
    rawScanlines[rowOut] = 0;
    pixels.copy(rawScanlines, rowOut + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    encodeChunk("IHDR", ihdr),
    encodeChunk("IDAT", deflateSync(rawScanlines)),
    encodeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function readPngHeaderDimensions(png: Buffer): { width: number; height: number } {
  if (!Buffer.isBuffer(png) || png.length < 24) {
    throw new PulseError("ERR_INVALID_PARAMS", "Input buffer is too small to be a valid PNG");
  }
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid PNG signature");
  }
  if (png.subarray(12, 16).toString("ascii") !== "IHDR") {
    throw new PulseError("ERR_INVALID_PARAMS", "PNG must start with an IHDR chunk");
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width === 0 || height === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "PNG dimensions must be positive");
  }
  return { width, height };
}

/**
 * Downsamples an 8-bit RGB/RGBA PNG buffer purely in Node via box filtering.
 * Returns the original buffer untouched when `scale >= 1`, `<= 0`, non-finite,
 * or when clamped target dimensions equal the source dimensions.
 */
export function downsamplePngBuffer(png: Buffer, scale: number): DownsampledPngResult {
  if (!Number.isFinite(scale) || scale <= 0 || scale >= 1) {
    const dims = readPngHeaderDimensions(png);
    return { png, width: dims.width, height: dims.height };
  }

  const decoded = decodePngToRgba(png);
  const targetWidth = Math.max(1, Math.floor(decoded.width * scale));
  const targetHeight = Math.max(1, Math.floor(decoded.height * scale));
  if (targetWidth === decoded.width && targetHeight === decoded.height) {
    return { png, width: decoded.width, height: decoded.height };
  }

  const resampled = resampleRgba(decoded, targetWidth, targetHeight);
  return {
    png: encodeRgbaPng(targetWidth, targetHeight, resampled),
    width: targetWidth,
    height: targetHeight,
  };
}

/**
 * Stitches 1..N PNG frames into an opaque RGBA contact-sheet PNG grid with thin
 * dark separator borders (`[24, 24, 28, 255]`) using pure Node built-ins (`node:zlib`).
 */
export function stitchPngContactSheet(
  frames: ContactSheetFrameInput[],
  options?: StitchPngContactSheetOptions,
): Buffer {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "frames must be a non-empty array");
  }

  const maxTileWidth = options?.maxTileWidth ?? DEFAULT_MAX_TILE_WIDTH;
  if (!Number.isInteger(maxTileWidth) || maxTileWidth <= 0 || maxTileWidth > MAX_DIMENSION) {
    throw new PulseError("ERR_INVALID_PARAMS", "maxTileWidth must be a positive integer");
  }

  const decodedFrames = frames.map((frame) => decodePngToRgba(frame.png));
  const first = decodedFrames[0]!;
  const tileWidth = Math.min(maxTileWidth, first.width);
  const tileHeight = Math.max(1, Math.round(first.height * (tileWidth / first.width)));

  const requestedCols = options?.columns;
  if (
    requestedCols !== undefined &&
    (!Number.isInteger(requestedCols) || requestedCols <= 0 || requestedCols > 16)
  ) {
    throw new PulseError("ERR_INVALID_PARAMS", "columns must be a positive integer");
  }

  const columns =
    requestedCols !== undefined
      ? Math.min(decodedFrames.length, requestedCols)
      : Math.min(decodedFrames.length, Math.ceil(Math.sqrt(decodedFrames.length)));
  const rows = Math.ceil(decodedFrames.length / columns);

  const outWidth = columns * tileWidth + (columns + 1) * BORDER_PX;
  const outHeight = rows * tileHeight + (rows + 1) * BORDER_PX;
  if (outWidth > MAX_DIMENSION || outHeight > MAX_DIMENSION || outWidth * outHeight > MAX_PIXELS) {
    throw new PulseError("ERR_INVALID_PARAMS", "Contact sheet dimensions exceed safety limits", {
      outWidth,
      outHeight,
    });
  }

  const canvas = Buffer.allocUnsafe(outWidth * outHeight * 4);
  for (let i = 0; i < canvas.length; i += 4) {
    canvas[i] = BORDER_RGBA[0];
    canvas[i + 1] = BORDER_RGBA[1];
    canvas[i + 2] = BORDER_RGBA[2];
    canvas[i + 3] = BORDER_RGBA[3];
  }

  const outStride = outWidth * 4;
  const tileStride = tileWidth * 4;

  for (let idx = 0; idx < decodedFrames.length; idx += 1) {
    const col = idx % columns;
    const row = Math.floor(idx / columns);
    const tilePixels = resampleRgba(decodedFrames[idx]!, tileWidth, tileHeight);

    const originX = BORDER_PX + col * (tileWidth + BORDER_PX);
    const originY = BORDER_PX + row * (tileHeight + BORDER_PX);

    for (let y = 0; y < tileHeight; y += 1) {
      const srcOffset = y * tileStride;
      const dstOffset = (originY + y) * outStride + originX * 4;
      tilePixels.copy(canvas, dstOffset, srcOffset, srcOffset + tileStride);
    }
  }

  return encodeRgbaPng(outWidth, outHeight, canvas);
}
