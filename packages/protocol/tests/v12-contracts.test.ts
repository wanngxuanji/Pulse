import { describe, expect, it } from "vitest";
import {
  AE_METHODS,
  AeOverlayFormatSchema,
  AeOverlayProbeResultSchema,
  AeRenderOverlayParamsSchema,
  AeRenderOverlayResultSchema,
  type AeOverlayFormat,
  type AeOverlayProbeResult,
  type AeRenderOverlayParams,
  type AeRenderOverlayResult,
} from "../src/index.js";

const SAMPLE_PROBES: Record<string, AeOverlayProbeResult> = {
  proresAlpha: {
    verifiedAlpha: true,
    pixFmt: "yuva444p10le",
    codecName: "prores",
    width: 1920,
    height: 1080,
    fps: 30,
    durationSec: 5,
  },
  pngAlpha: {
    verifiedAlpha: true,
    pixFmt: "rgba",
    codecName: "png",
    width: 1920,
    height: 1080,
    fps: 29.97,
    durationSec: 4.5,
  },
  unprobed: {
    verifiedAlpha: false,
    pixFmt: null,
    codecName: null,
    width: null,
    height: null,
    fps: null,
    durationSec: null,
  },
};

describe("@pulse/protocol v1.2 ae.render_overlay contracts", () => {
  it("exposes RENDER_OVERLAY in AE_METHODS (>= 21)", () => {
    expect(AE_METHODS.RENDER_OVERLAY).toBe("ae.render_overlay");
    expect(Object.keys(AE_METHODS).length).toBeGreaterThanOrEqual(21);
  });

  it("validates AeOverlayFormatSchema enum values", () => {
    const formats: AeOverlayFormat[] = ["prores4444_alpha", "png_alpha", "mogrt"];
    for (const fmt of formats) {
      expect(AeOverlayFormatSchema.parse(fmt)).toBe(fmt);
    }

    for (const invalid of ["mp4", "h264", "prores422", "webm", ""]) {
      expect(() => AeOverlayFormatSchema.parse(invalid)).toThrow();
    }
  });

  it("validates AeOverlayProbeResultSchema fields, nullables, bounds, and .strict()", () => {
    expect(AeOverlayProbeResultSchema.parse(SAMPLE_PROBES.proresAlpha)).toEqual(
      SAMPLE_PROBES.proresAlpha,
    );
    expect(AeOverlayProbeResultSchema.parse(SAMPLE_PROBES.unprobed)).toEqual(
      SAMPLE_PROBES.unprobed,
    );

    // Reject empty strings, non-positive dims/fps, negative duration, non-finite numbers, extra keys
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, pixFmt: "" }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, codecName: "" }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, width: 0 }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, height: -1080 }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, width: 1920.5 }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, fps: 0 }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({
        ...SAMPLE_PROBES.proresAlpha,
        fps: Number.POSITIVE_INFINITY,
      }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, durationSec: -0.1 }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, durationSec: Number.NaN }),
    ).toThrow();
    expect(() =>
      AeOverlayProbeResultSchema.parse({ ...SAMPLE_PROBES.proresAlpha, extra: true }),
    ).toThrow();
  });

  it("validates AeRenderOverlayParamsSchema defaults, trims, range checks, NUL rejection, and .strict()", () => {
    const defaults: AeRenderOverlayParams = AeRenderOverlayParamsSchema.parse({});
    expect(defaults).toEqual({
      format: "prores4444_alpha",
      overwrite: true,
      preferSoftwareFallback: true,
      verifyAlpha: true,
    });

    const full = AeRenderOverlayParamsSchema.parse({
      compId: 7,
      compName: "Lower Third",
      format: "png_alpha",
      startSec: 1.5,
      endSec: 6.5,
      outputPath: "  D:/Exports/lower-third.mov  ",
      outputDir: "  D:/Exports  ",
      overwrite: false,
      outputModuleTemplate: "  Lossless with Alpha  ",
      preferSoftwareFallback: false,
      verifyAlpha: false,
    });
    expect(full.outputPath).toBe("D:/Exports/lower-third.mov");
    expect(full.outputDir).toBe("D:/Exports");
    expect(full.outputModuleTemplate).toBe("Lossless with Alpha");
    expect(full.overwrite).toBe(false);
    expect(full.preferSoftwareFallback).toBe(false);
    expect(full.verifyAlpha).toBe(false);

    // Reject endSec <= startSec with path ["endSec"]
    for (const range of [
      { startSec: 4, endSec: 4 },
      { startSec: 6, endSec: 2 },
    ]) {
      const parsed = AeRenderOverlayParamsSchema.safeParse(range);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["endSec"]);
      }
    }

    // Reject invalid bounds on numeric and trimmed string fields
    expect(() => AeRenderOverlayParamsSchema.parse({ compId: 0 })).toThrow();
    expect(() => AeRenderOverlayParamsSchema.parse({ compName: "" })).toThrow();
    expect(() => AeRenderOverlayParamsSchema.parse({ startSec: -0.5 })).toThrow();
    expect(() => AeRenderOverlayParamsSchema.parse({ endSec: 0 })).toThrow();
    expect(() => AeRenderOverlayParamsSchema.parse({ outputPath: "   " })).toThrow();
    expect(() => AeRenderOverlayParamsSchema.parse({ outputDir: "   " })).toThrow();
    expect(() => AeRenderOverlayParamsSchema.parse({ outputModuleTemplate: "   " })).toThrow();

    // Reject NUL bytes in outputPath, outputDir, outputModuleTemplate, compName
    const nulFields = ["outputPath", "outputDir", "outputModuleTemplate", "compName"] as const;
    for (const field of nulFields) {
      const parsed = AeRenderOverlayParamsSchema.safeParse({
        [field]: `bad\0value`,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual([field]);
      }
    }

    // Reject extra keys (.strict())
    expect(() => AeRenderOverlayParamsSchema.parse({ unknownFlag: true })).toThrow();
  });

  it("validates AeRenderOverlayResultSchema for ProRes 4444 alpha, PNG alpha fallback, .mogrt export, and .strict()", () => {
    const proresRes: AeRenderOverlayResult = AeRenderOverlayResultSchema.parse({
      compName: "Lower Third",
      format: "prores4444_alpha",
      outputPath: "D:/Exports/lower-third.mov",
      mimeType: "video/quicktime",
      byteLength: 4_194_304,
      width: 1920,
      height: 1080,
      fps: 30,
      startSec: 0,
      endSec: 5,
      durationSec: 5,
      outputModuleTemplate: "Pulse ProRes 4444 Alpha",
      alphaVerified: true,
      probe: SAMPLE_PROBES.proresAlpha,
    });
    expect(proresRes.usedFallbackFormat).toBe(false);
    expect(proresRes.usedSoftwareFallback).toBe(false);
    expect(proresRes.warnings).toEqual([]);
    expect(proresRes.probe?.verifiedAlpha).toBe(true);

    const pngFallbackRes = AeRenderOverlayResultSchema.parse({
      compName: "Lower Third",
      format: "png_alpha",
      outputPath: "D:/Exports/lower-third-png.mov",
      mimeType: "video/quicktime",
      byteLength: 2_097_152,
      width: 1920,
      height: 1080,
      fps: 29.97,
      startSec: 1,
      endSec: 5.5,
      durationSec: 4.5,
      outputModuleTemplate: "Lossless with Alpha",
      usedFallbackFormat: true,
      usedSoftwareFallback: true,
      alphaVerified: true,
      probe: SAMPLE_PROBES.pngAlpha,
      warnings: ["ProRes 4444 template unavailable; fell back to PNG+Alpha MOV"],
    });
    expect(pngFallbackRes.usedFallbackFormat).toBe(true);
    expect(pngFallbackRes.usedSoftwareFallback).toBe(true);
    expect(pngFallbackRes.warnings).toHaveLength(1);

    const mogrtRes = AeRenderOverlayResultSchema.parse({
      compName: "Lower Third",
      format: "mogrt",
      outputPath: "D:/Exports/lower-third.mogrt",
      mimeType: "application/octet-stream",
      byteLength: 524_288,
      width: 1920,
      height: 1080,
      fps: 30,
      startSec: 0,
      endSec: 5,
      durationSec: 5,
      outputModuleTemplate: null,
      alphaVerified: null,
    });
    expect(mogrtRes.format).toBe("mogrt");
    expect(mogrtRes.mimeType).toBe("application/octet-stream");
    expect(mogrtRes.outputModuleTemplate).toBeNull();
    expect(mogrtRes.alphaVerified).toBeNull();
    expect(mogrtRes.probe).toBeUndefined();

    // Reject invalid mimeType, non-positive byteLength/dimensions/fps, empty strings, extra keys
    expect(() =>
      AeRenderOverlayResultSchema.parse({
        ...proresRes,
        mimeType: "video/mp4",
      }),
    ).toThrow();
    expect(() =>
      AeRenderOverlayResultSchema.parse({
        ...proresRes,
        byteLength: 0,
      }),
    ).toThrow();
    expect(() =>
      AeRenderOverlayResultSchema.parse({
        ...proresRes,
        outputModuleTemplate: "",
      }),
    ).toThrow();
    expect(() =>
      AeRenderOverlayResultSchema.parse({
        ...proresRes,
        extra: "not-allowed",
      }),
    ).toThrow();
  });
});
