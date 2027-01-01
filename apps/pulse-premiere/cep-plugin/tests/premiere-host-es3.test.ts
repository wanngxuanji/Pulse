import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import {
  PREMIERE_METHODS,
  PremiereApplyEffectOrTransitionResultSchema,
  PremiereBatchExecuteResultSchema,
  PremiereCaptureFrameResultSchema,
  PremiereCheckpointSequenceResultSchema,
  PremiereCreateCaptionTrackResultSchema,
  PremiereCreateSequenceResultSchema,
  PremiereEditClipsResultSchema,
  PremiereExportSequenceResultSchema,
  PremiereGetEditContextResultSchema,
  PremiereGetLiveContextResultSchema,
  PremiereGetProjectStateResultSchema,
  PremiereGetTimelineStateResultSchema,
  PremiereHealthCheckResultSchema,
  PremiereImportMediaResultSchema,
  PremiereInspectClipEffectsResultSchema,
  PremiereManageMarkersResultSchema,
  PremiereManageTracksResultSchema,
  PremierePlaceClipsResultSchema,
  PremierePlaceMogrtResultSchema,
  PremiereRazorTimelineResultSchema,
  PremiereSetClipMotionResultSchema,
  PulseError,
  type ExecutionContext,
} from "@pulse/protocol";
import { readAndConsumeVisionHandoffFile } from "@pulse/security";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PremiereCepHostAdapter, resolvePremiereMethodTier } from "../src/premiere-host-adapter.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createRgbaPng(width: number, height: number, rgbaPixels: Uint8Array): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + stride)] = 0;
    Buffer.from(rgbaPixels.buffer, rgbaPixels.byteOffset + y * stride, stride).copy(
      raw,
      y * (1 + stride) + 1,
    );
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function decodeRgbaPng(buf: Buffer): { width: number; height: number; pixels: Buffer } {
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

function stripCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

const TICKS_PER_SECOND = 254016000000;

function makeTime(seconds: number) {
  let _ticks = String(Math.round(seconds * TICKS_PER_SECOND));
  return {
    get seconds(): number {
      return Number(_ticks) / TICKS_PER_SECOND;
    },
    set seconds(val: number) {
      _ticks = String(Math.round(val * TICKS_PER_SECOND));
    },
    get ticks(): string {
      return _ticks;
    },
    set ticks(val: string) {
      _ticks = String(val);
    },
  };
}

class MockTime {
  private _ticks = "0";
  get seconds(): number {
    return Number(this._ticks) / TICKS_PER_SECOND;
  }
  set seconds(val: number) {
    this._ticks = String(Math.round(val * TICKS_PER_SECOND));
  }
  get ticks(): string {
    return this._ticks;
  }
  set ticks(val: string) {
    this._ticks = String(val);
  }
}

interface MockPremiereEnv {
  vmCtx: vm.Context;
  dispatch: (payload: string) => string;
  writeOrder: string[];
  undoCalls: number;
  openSequenceCalls: string[];
  qeEffectLookupCalls: string[];
  qeEffectListCalls: number;
  qeAddedEffects: Array<{ clipTicks: string; effectName: string }>;
  qeRemovedComponentCalls: Array<{ index: number; name: string }>;
  qeTransitionCalls: Array<{
    clipTicks: string;
    name: string;
    argCount: number;
    atStart?: boolean;
    durationTimecode?: string;
    alignment?: number;
    singleSided?: boolean;
  }>;
  qeRazorCalls: Array<{ trackIdx: number; timecode: string }>;
  qeExportCalls: Array<{ timecode: string; outputStem: string }>;
  encoderCalls: Array<{ outputPath: string; presetPath: string; range: number }>;
  captionTrackCalls: Array<{ itemNodeId: string; startSec: number; argCount: number }>;
  motionWrites: Array<{ prop: string; value: unknown; timeSec?: number }>;
  newSequenceCalls: Array<{ name: string; presetPath: string }>;
  importMgtCalls: Array<{
    mogrtPath: string;
    ticks: string;
    videoTrackOffset: number;
    audioTrackOffset: number;
  }>;
  mgtWrites: Array<{ prop: string; value: unknown }>;
}

function createMockPremiereVm(
  bundle: string,
  options?: {
    timebase?: string;
    undoStackIndex?: number;
    omitQeUndoStackIndex?: boolean;
    existingFiles?: string[];
    domTrackAddSupported?: boolean;
    noActiveSequence?: boolean;
    clip0Selected?: boolean;
    clip0InPointSec?: number;
    clip0OutPointSec?: number;
    clip0ProjectItemOutPointSec?: number;
    clip0ProjectItemOutPointTime?: { seconds: number; ticks: string };
    clip0ProjectItemDurationSec?: number;
    qeComponentRemoveNoop?: boolean;
    qeComponentAccessSupported?: boolean;
    qeMissingNumComponents?: boolean;
    qeThrowOutOfRangeComponent?: boolean;
    qeAddTransitionNoop?: boolean;
    qeAddTransitionPushesUndo?: boolean;
    domClipRemoveNoop?: boolean;
    domAudioRemoveNoop?: boolean;
    domClipRemoveRipples?: boolean;
    domClipRemovePushesUndo?: boolean;
    domClipWritePushesUndo?: boolean;
    domClipWriteMutatesInOut?: boolean;
    videoTrackLocked?: boolean;
    audioTrackLocked?: boolean;
    qeSequenceListMissing?: boolean;
    qeActiveSequenceGuidOverride?: string | null;
    initialVideoTransitions?: Array<{
      name: string;
      startSec: number;
      endSec?: number;
    }>;
    initialAudioTransitions?: Array<{
      name: string;
      startSec: number;
      endSec?: number;
    }>;
    extraVideoClips?: Array<{
      name: string;
      nodeId: string;
      mediaPath: string;
      startSec: number;
      endSec: number;
      inPointSec?: number;
      outPointSec?: number;
      projectItemOutPointSec?: number;
      projectItemOutPointTime?: { seconds: number; ticks: string };
      projectItemDurationSec?: number;
      selected?: boolean;
    }>;
    extraAudioClips?: Array<{
      name: string;
      nodeId: string;
      mediaPath: string;
      startSec: number;
      endSec: number;
      inPointSec?: number;
      outPointSec?: number;
      selected?: boolean;
    }>;
    extraVideoTracks?: Array<{
      name: string;
      locked?: boolean;
      clips?: Array<{
        name: string;
        nodeId: string;
        mediaPath: string;
        startSec: number;
        endSec: number;
        inPointSec?: number;
        outPointSec?: number;
      }>;
      transitions?: Array<{
        name: string;
        startSec: number;
        endSec?: number;
      }>;
    }>;
    extraAudioTracks?: Array<{
      name: string;
      locked?: boolean;
      clips?: Array<{
        name: string;
        nodeId: string;
        mediaPath: string;
        startSec: number;
        endSec: number;
        inPointSec?: number;
        outPointSec?: number;
      }>;
      transitions?: Array<{
        name: string;
        startSec: number;
        endSec?: number;
      }>;
    }>;
    linkClip0ToAudio0?: boolean;
    unlinkedClip0EmptyLinked?: boolean;
    unlinkedClip0SelfOnlyLinked?: boolean;
    freshClipWrappers?: boolean;
    extraClip0Components?: Array<{
      displayName: string;
      matchName?: string;
      properties: Array<{
        displayName: string;
        matchName?: string;
        value?: unknown;
        isTimeVarying?: boolean;
        throwsOnGet?: boolean;
      }>;
    }>;
    extraAudioClip0Components?: Array<{
      displayName: string;
      matchName?: string;
      properties: Array<{
        displayName: string;
        matchName?: string;
        value?: unknown;
        isTimeVarying?: boolean;
        throwsOnGet?: boolean;
      }>;
    }>;
  },
): MockPremiereEnv {
  const timebase = options?.timebase ?? "8467200000"; // 30 fps exact
  let undoStackIndex = options?.undoStackIndex ?? 5;
  const existingFiles = new Set(options?.existingFiles ?? ["C:\\presets\\h264.epr"]);
  const writeOrder: string[] = [];
  let suppressWriteOrder = false;
  let undoCalls = 0;
  const openSequenceCalls: string[] = [];
  const qeEffectLookupCalls: string[] = [];
  let qeEffectListCalls = 0;
  const qeAddedEffects: Array<{ clipTicks: string; effectName: string }> = [];
  const qeRemovedComponentCalls: Array<{ index: number; name: string }> = [];
  const qeTransitionCalls: Array<{
    clipTicks: string;
    name: string;
    argCount: number;
    atStart?: boolean;
    durationTimecode?: string;
    alignment?: number;
    singleSided?: boolean;
  }> = [];
  const qeRazorCalls: Array<{ trackIdx: number; timecode: string }> = [];
  const qeExportCalls: Array<{ timecode: string; outputStem: string }> = [];
  const encoderCalls: Array<{ outputPath: string; presetPath: string; range: number }> = [];
  const captionTrackCalls: Array<{ itemNodeId: string; startSec: number; argCount: number }> = [];
  const motionWrites: Array<{ prop: string; value: unknown; timeSec?: number }> = [];
  const newSequenceCalls: Array<{ name: string; presetPath: string }> = [];
  const importMgtCalls: Array<{
    mogrtPath: string;
    ticks: string;
    videoTrackOffset: number;
    audioTrackOffset: number;
  }> = [];
  const mgtWrites: Array<{ prop: string; value: unknown }> = [];

  function makeProp(
    displayName: string,
    initialVal: unknown,
    propOpts?: {
      matchName?: string;
      isTimeVarying?: boolean;
      throwsOnGet?: boolean;
      writeLog?: Array<{ prop: string; value: unknown; timeSec?: number }>;
    },
  ) {
    let val = initialVal;
    let timeVarying = propOpts?.isTimeVarying ?? false;
    const keys: Array<{ time: number; value: unknown }> = [];
    const targetLog = propOpts?.writeLog ?? motionWrites;
    return {
      displayName,
      ...(propOpts?.matchName ? { matchName: propOpts.matchName } : {}),
      getValue: () => {
        if (propOpts?.throwsOnGet) {
          throw new Error(`Premiere internal unreadable property: ${displayName}`);
        }
        return val;
      },
      setValue: (next: unknown) => {
        val = next;
        targetLog.push({ prop: displayName, value: next });
      },
      isTimeVarying: () => timeVarying,
      setTimeVarying: (v: boolean) => {
        timeVarying = v;
      },
      addKey: (time: number) => {
        keys.push({ time, value: val });
      },
      setValueAtKey: (time: number, next: unknown) => {
        targetLog.push({ prop: displayName, value: next, timeSec: time });
      },
      setInterpolationTypeAtKey: () => undefined,
    };
  }

  function makeDomClip(opts: {
    name: string;
    nodeId: string;
    mediaPath: string;
    startSec: number;
    endSec: number;
    inPointSec?: number;
    outPointSec?: number;
    projectItemOutPointSec?: number;
    projectItemOutPointTime?: { seconds: number; ticks: string };
    projectItemDurationSec?: number;
    selected?: boolean;
    extraComponents?: Array<{
      displayName: string;
      matchName?: string;
      properties: Array<{
        displayName: string;
        matchName?: string;
        value?: unknown;
        isTimeVarying?: boolean;
        throwsOnGet?: boolean;
      }>;
    }>;
  }) {
    let startObj = makeTime(opts.startSec);
    let endObj = makeTime(opts.endSec);
    let inObj = makeTime(opts.inPointSec ?? 1.5);
    let outObj = makeTime(
      opts.outPointSec ?? (opts.inPointSec ?? 1.5) + (opts.endSec - opts.startSec),
    );
    const selected = Boolean(opts.selected);

    const motionProps = [
      makeProp("Position", [0.5, 0.5]),
      makeProp("Scale", 100),
      makeProp("Scale Width", 100),
      makeProp("Uniform Scale", true),
      makeProp("Rotation", 0),
      makeProp("Anchor Point", [0.5, 0.5]),
    ];
    const opacityProps = [makeProp("Opacity", 100)];
    const volumeProps = [makeProp("Level", 0.17782794)];

    const componentsList: Array<Record<string, unknown>> = [
      {
        displayName: "Motion",
        matchName: "AE.ADBE Motion",
        properties: Object.assign(motionProps, { numItems: motionProps.length }),
      },
      {
        displayName: "Opacity",
        matchName: "AE.ADBE Opacity",
        properties: Object.assign(opacityProps, { numItems: opacityProps.length }),
      },
      {
        displayName: "Volume",
        matchName: "AE.ADBE Volume",
        properties: Object.assign(volumeProps, { numItems: volumeProps.length }),
      },
    ];

    if (opts.extraComponents) {
      for (const comp of opts.extraComponents) {
        const compProps = comp.properties.map((p) =>
          makeProp(p.displayName, p.value ?? null, {
            matchName: p.matchName,
            isTimeVarying: p.isTimeVarying,
            throwsOnGet: p.throwsOnGet,
          }),
        );
        componentsList.push({
          displayName: comp.displayName,
          ...(comp.matchName ? { matchName: comp.matchName } : {}),
          properties: Object.assign(compProps, { numItems: compProps.length }),
        });
      }
    }

    const clipObj: Record<string, unknown> = {
      name: opts.name,
      disabled: false,
      isSelected: () => selected,
      projectItem: {
        nodeId: opts.nodeId,
        name: opts.name,
        type: 1,
        getMediaPath: () => opts.mediaPath,
        ...(opts.projectItemOutPointTime
          ? { getOutPoint: () => opts.projectItemOutPointTime }
          : typeof opts.projectItemOutPointSec === "number"
            ? { getOutPoint: () => makeTime(opts.projectItemOutPointSec!) }
            : {}),
        ...(typeof opts.projectItemDurationSec === "number"
          ? { duration: makeTime(opts.projectItemDurationSec) }
          : {}),
      },
      get start() {
        return startObj;
      },
      set start(next: { seconds: number; ticks: string }) {
        if (!suppressWriteOrder) {
          writeOrder.push(`start:${next.seconds.toFixed(3)}`);
        }
        const delta = next.seconds - startObj.seconds;
        startObj = makeTime(next.seconds);
        if (options?.domClipWriteMutatesInOut) {
          inObj = makeTime(Math.max(0, inObj.seconds + delta));
        }
        if (options?.domClipWritePushesUndo) {
          undoStackIndex += 1;
        }
      },
      get end() {
        return endObj;
      },
      set end(next: { seconds: number; ticks: string }) {
        if (!suppressWriteOrder) {
          writeOrder.push(`end:${next.seconds.toFixed(3)}`);
        }
        const delta = next.seconds - endObj.seconds;
        endObj = makeTime(next.seconds);
        if (options?.domClipWriteMutatesInOut) {
          outObj = makeTime(Math.max(0, outObj.seconds + delta));
        }
      },
      get inPoint() {
        return inObj;
      },
      set inPoint(next: { seconds: number; ticks: string }) {
        inObj = makeTime(next.seconds);
      },
      get outPoint() {
        return outObj;
      },
      set outPoint(next: { seconds: number; ticks: string }) {
        outObj = makeTime(next.seconds);
      },
      components: new Proxy(componentsList, {
        get(target, prop) {
          if (prop === "numItems") return target.length;
          return Reflect.get(target, prop);
        },
      }),
      remove: vi.fn((ripple: boolean, align: boolean) => {
        if (options?.domClipRemovePushesUndo) {
          undoStackIndex += 1;
        }
        if (options?.domClipRemoveNoop) {
          return true;
        }
        if (options?.domAudioRemoveNoop) {
          for (const at of audioTracksArr) {
            const arr = at.clips as unknown as Array<Record<string, unknown>>;
            if (arr.indexOf(clipObj) >= 0) {
              return true;
            }
          }
        }
        const delStart = startObj.seconds;
        const delEnd = endObj.seconds;
        const gap = delEnd - delStart;
        const allClipArrays: Array<Array<Record<string, unknown>>> = [];
        for (const t of videoTracksArr) {
          allClipArrays.push(t.clips as unknown as Array<Record<string, unknown>>);
        }
        for (const t of audioTracksArr) {
          allClipArrays.push(t.clips as unknown as Array<Record<string, unknown>>);
        }
        let ownerArr: Array<Record<string, unknown>> | null = null;
        for (const arr of allClipArrays) {
          const exactIdx = arr.indexOf(clipObj);
          if (exactIdx >= 0) {
            arr.splice(exactIdx, 1);
            ownerArr = arr;
            break;
          }
        }
        if (!ownerArr) {
          for (const arr of allClipArrays) {
            const idx = arr.findIndex(
              (c) =>
                (c.start as { ticks: string }).ticks === startObj.ticks &&
                (c.end as { ticks: string }).ticks === endObj.ticks &&
                (c.projectItem as { nodeId?: string } | undefined)?.nodeId === opts.nodeId,
            );
            if (idx >= 0) {
              arr.splice(idx, 1);
              ownerArr = arr;
              break;
            }
          }
        }
        if (options?.domClipRemoveRipples && ripple && gap > 0) {
          const shiftArr = (arr: Array<Record<string, unknown>>) => {
            suppressWriteOrder = true;
            try {
              for (const c of arr) {
                const cs = (c.start as { seconds: number }).seconds;
                const ce = (c.end as { seconds: number }).seconds;
                if (cs >= delEnd - 0.01) {
                  c.start = makeTime(cs - gap);
                  c.end = makeTime(ce - gap);
                }
              }
            } finally {
              suppressWriteOrder = false;
            }
          };
          if (align) {
            for (const arr of allClipArrays) {
              for (let i = arr.length - 1; i >= 0; i -= 1) {
                const c = arr[i]!;
                const cs = (c.start as { seconds: number }).seconds;
                const ce = (c.end as { seconds: number }).seconds;
                if (Math.abs(cs - delStart) <= 0.02 && Math.abs(ce - delEnd) <= 0.02) {
                  arr.splice(i, 1);
                }
              }
              shiftArr(arr);
            }
          } else if (ownerArr) {
            shiftArr(ownerArr);
          }
        }
        return true;
      }),
    };

    return clipObj;
  }

  const v1Clips: Array<Record<string, unknown>> = [
    makeDomClip({
      name: "ClipA.mp4",
      nodeId: "item-1",
      mediaPath: "C:\\media\\ClipA.mp4",
      startSec: 2,
      endSec: 6,
      inPointSec: options?.clip0InPointSec ?? 1.5,
      outPointSec: options?.clip0OutPointSec,
      projectItemOutPointSec: options?.clip0ProjectItemOutPointSec,
      projectItemOutPointTime: options?.clip0ProjectItemOutPointTime,
      projectItemDurationSec: options?.clip0ProjectItemDurationSec,
      selected: options?.clip0Selected ?? false,
      extraComponents: options?.extraClip0Components,
    }),
    ...(options?.extraVideoClips ?? []).map((c) => makeDomClip(c)),
  ];
  const a1Clips: Array<Record<string, unknown>> = (options?.extraAudioClips ?? []).map((c, idx) =>
    makeDomClip({
      ...c,
      extraComponents: idx === 0 ? options?.extraAudioClip0Components : undefined,
    }),
  );
  if (options?.linkClip0ToAudio0 && v1Clips[0] && a1Clips[0]) {
    const v0 = v1Clips[0];
    const a0 = a1Clips[0];
    if (options.freshClipWrappers) {
      v0.getLinkedItems = () => wrapFreshClipCollection([v0, a0]);
      a0.getLinkedItems = () => wrapFreshClipCollection([a0, v0]);
    } else {
      v0.getLinkedItems = () => wrapCollection([v0, a0]);
      a0.getLinkedItems = () => wrapCollection([a0, v0]);
    }
  } else if (options?.unlinkedClip0EmptyLinked && v1Clips[0]) {
    v1Clips[0].getLinkedItems = () =>
      options.freshClipWrappers ? wrapFreshClipCollection([]) : wrapCollection([]);
  } else if (options?.unlinkedClip0SelfOnlyLinked && v1Clips[0]) {
    const v0 = v1Clips[0];
    v0.getLinkedItems = () =>
      options.freshClipWrappers ? wrapFreshClipCollection([v0]) : wrapCollection([v0]);
  }

  function wrapFreshClipProxy(clip: Record<string, unknown>): Record<string, unknown> {
    return new Proxy(clip, {
      get(target, prop, receiver) {
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, value, receiver) {
        return Reflect.set(target, prop, value, receiver);
      },
    });
  }

  function wrapFreshClipCollection(arr: Array<Record<string, unknown>>) {
    return new Proxy(arr, {
      get(target, prop) {
        if (prop === "numItems") return target.length;
        if (prop === "numTracks") return target.length;
        if (prop === "numSequences") return target.length;
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          const item = target[Number(prop)];
          return item ? wrapFreshClipProxy(item) : undefined;
        }
        return Reflect.get(target, prop);
      },
    });
  }

  function wrapCollection<T>(arr: T[]) {
    return new Proxy(arr, {
      get(target, prop) {
        if (prop === "numItems") return target.length;
        if (prop === "numTracks") return target.length;
        if (prop === "numSequences") return target.length;
        return Reflect.get(target, prop);
      },
    });
  }

  function makeTrack(
    name: string,
    clipsArr: Array<Record<string, unknown>>,
    initialTransitions?: Array<{ name: string; startSec: number; endSec?: number }>,
  ) {
    let muted = false;
    let locked = false;
    const transitionsArr: Array<Record<string, unknown>> = (initialTransitions ?? []).map((t) => ({
      name: t.name,
      start: makeTime(t.startSec),
      ...(typeof t.endSec === "number" ? { end: makeTime(t.endSec) } : {}),
      remove: () => {
        transitionsArr.pop();
        return true;
      },
    }));
    return {
      name,
      clips: options?.freshClipWrappers
        ? wrapFreshClipCollection(clipsArr)
        : wrapCollection(clipsArr),
      transitions: wrapCollection(transitionsArr),
      isMuted: () => muted,
      setMute: (m: number | boolean) => {
        muted = Boolean(m);
      },
      isLocked: () => locked,
      setLocked: (l: number | boolean) => {
        locked = Boolean(l);
      },
      overwriteClip: (
        item: { name: string; nodeId: string; getMediaPath: () => string },
        time: number | { seconds: number },
      ) => {
        const startSec = typeof time === "number" ? time : time.seconds;
        clipsArr.push(
          makeDomClip({
            name: item.name,
            nodeId: item.nodeId,
            mediaPath: item.getMediaPath(),
            startSec,
            endSec: startSec + 4,
          }),
        );
        return true;
      },
      insertClip: (
        item: { name: string; nodeId: string; getMediaPath: () => string },
        time: number | { seconds: number },
      ) => {
        const startSec = typeof time === "number" ? time : time.seconds;
        clipsArr.push(
          makeDomClip({
            name: item.name,
            nodeId: item.nodeId,
            mediaPath: item.getMediaPath(),
            startSec,
            endSec: startSec + 4,
          }),
        );
        return true;
      },
    };
  }

  const v1Track = makeTrack("Video 1", v1Clips, options?.initialVideoTransitions);
  if (options?.videoTrackLocked) {
    v1Track.setLocked(1);
  }
  const a1Track = makeTrack("Audio 1", a1Clips, options?.initialAudioTransitions);
  if (options?.audioTrackLocked) {
    a1Track.setLocked(1);
  }
  const videoTracksArr = [v1Track];
  for (const vt of options?.extraVideoTracks ?? []) {
    const track = makeTrack(
      vt.name,
      (vt.clips ?? []).map((c) => makeDomClip(c)),
      vt.transitions,
    );
    if (vt.locked) {
      track.setLocked(1);
    }
    videoTracksArr.push(track);
  }
  const audioTracksArr = [a1Track];
  for (const at of options?.extraAudioTracks ?? []) {
    const track = makeTrack(
      at.name,
      (at.clips ?? []).map((c) => makeDomClip(c)),
      at.transitions,
    );
    if (at.locked) {
      track.setLocked(1);
    }
    audioTracksArr.push(track);
  }

  const markersList: Array<Record<string, unknown>> = [];
  function makeMarker(startSec: number) {
    let colorIndex = -1;
    const m: Record<string, unknown> = {
      guid: `m-${markersList.length + 1}`,
      start: makeTime(startSec),
      end: makeTime(startSec),
      name: "",
      comments: "",
      getColorByIndex: () => colorIndex,
      setColorByIndex: (idx: number) => {
        colorIndex = idx;
      },
    };
    return m;
  }
  const initialMarker = makeMarker(1.0);
  initialMarker.name = "Intro";
  initialMarker.comments = "No color yet";
  markersList.push(initialMarker);

  const markersCollection = {
    numMarkers: () => markersList.length,
    getFirstMarker: () => markersList[0] ?? undefined,
    getNextMarker: (curr: Record<string, unknown>) => {
      const idx = markersList.indexOf(curr);
      return idx >= 0 ? markersList[idx + 1] : undefined;
    },
    createMarker: (timeSec: number) => {
      const m = makeMarker(timeSec);
      markersList.push(m);
      return m;
    },
    deleteMarker: (m: Record<string, unknown>) => {
      const idx = markersList.indexOf(m);
      if (idx >= 0) markersList.splice(idx, 1);
    },
  };

  let seqCounter = 1;
  const sequencesArr: Array<Record<string, unknown>> = [];

  function makeSequence(
    id: string,
    name: string,
    vTracks: typeof videoTracksArr,
    aTracks: typeof audioTracksArr,
  ) {
    const seq: Record<string, unknown> = {
      sequenceID: id,
      name,
      timebase,
      frameSizeHorizontal: 1920,
      frameSizeVertical: 1080,
      end: String(10 * TICKS_PER_SECOND),
      videoTracks: wrapCollection(vTracks),
      audioTracks: wrapCollection(aTracks),
      markers: markersCollection,
      getPlayerPosition: () => makeTime(2.5),
      setPlayerPosition: () => undefined,
      clone: () => {
        seqCounter += 1;
        const clonedV = vTracks.map((t) =>
          makeTrack(t.name, [...(t.clips as unknown as Array<Record<string, unknown>>)]),
        );
        const clonedA = aTracks.map((t) =>
          makeTrack(t.name, [...(t.clips as unknown as Array<Record<string, unknown>>)]),
        );
        const cloned = makeSequence(`seq-${seqCounter}`, `${name} Copy`, clonedV, clonedA);
        sequencesArr.push(cloned);
        // Intentionally leave project.activeSequence pointing to ORIGINAL to prove ID-diff logic!
        return true;
      },
      createCaptionTrack: function (
        item: { nodeId: string },
        startSec: number,
        _formatCode?: number,
      ) {
        captionTrackCalls.push({
          itemNodeId: item.nodeId,
          startSec,
          argCount: arguments.length,
        });
        return true;
      },
      importMGT: (
        mogrtPath: string,
        ticks: string,
        videoTrackOffset: number,
        audioTrackOffset: number,
      ) => {
        importMgtCalls.push({ mogrtPath, ticks, videoTrackOffset, audioTrackOffset });
        while (vTracks.length <= videoTrackOffset) {
          vTracks.push(makeTrack(`Video ${vTracks.length + 1}`, []));
        }
        const targetTrack = vTracks[videoTrackOffset]!;
        const startSec = Number(ticks) / TICKS_PER_SECOND;
        const mgtClip = makeDomClip({
          name: mogrtPath.split(/[\\/]/).pop() ?? "Template.mogrt",
          nodeId: `mogrt-${importMgtCalls.length}`,
          mediaPath: mogrtPath,
          startSec,
          endSec: startSec + 5,
          inPointSec: 0,
        });
        const mgtProps = [
          makeProp(
            "Title",
            JSON.stringify({
              textEditValue: "Default Title",
              fontSizeEditValue: 72,
              fontEditValue: "Inter-Bold",
            }),
            { writeLog: mgtWrites },
          ),
          makeProp("Subtitle", "Default Subtitle", { writeLog: mgtWrites }),
          makeProp("Scale", 100, { writeLog: mgtWrites }),
        ];
        const mgtComponent = {
          displayName: "Graphic Parameters",
          matchName: "AE.ADBE Graphic Parameters",
          properties: Object.assign(mgtProps, { numItems: mgtProps.length }),
        };
        mgtClip.getMGTComponent = () => mgtComponent;
        (targetTrack.clips as unknown as Array<Record<string, unknown>>).push(mgtClip);
        return mgtClip;
      },
    };
    if (options?.domTrackAddSupported !== false) {
      seq.insertVideoTrackAt = () => {
        vTracks.push(makeTrack(`Video ${vTracks.length + 1}`, []));
        return true;
      };
      seq.insertAudioTrackAt = () => {
        aTracks.push(makeTrack(`Audio ${aTracks.length + 1}`, []));
        return true;
      };
    }
    return seq;
  }

  const mainSeq = makeSequence("seq-1", "Main Edit", videoTracksArr, audioTracksArr);
  sequencesArr.push(mainSeq);

  const rootChildren: Array<Record<string, unknown>> = [
    {
      nodeId: "item-1",
      name: "ClipA.mp4",
      type: 1,
      getMediaPath: () => "C:\\media\\ClipA.mp4",
      setInPoint: vi.fn(),
      setOutPoint: vi.fn(),
      children: wrapCollection([]),
    },
  ];

  const rootItem = {
    nodeId: "root-0",
    name: "Root",
    type: 2,
    children: wrapCollection(rootChildren),
    createBin: (name: string) => {
      const bin = {
        nodeId: `bin-${rootChildren.length + 1}`,
        name,
        type: 2,
        children: wrapCollection([]),
      };
      rootChildren.push(bin);
      return bin;
    },
  };

  let activeSeq: Record<string, unknown> | null = options?.noActiveSequence ? null : mainSeq;

  const projectObj = {
    name: "PulseDemo.prproj",
    path: "C:\\Projects\\PulseDemo.prproj",
    rootItem,
    sequences: wrapCollection(sequencesArr),
    get activeSequence() {
      return activeSeq;
    },
    set activeSequence(s: Record<string, unknown> | null) {
      activeSeq = s;
    },
    openSequence: (id: string) => {
      openSequenceCalls.push(id);
      const found = sequencesArr.find((s) => s.sequenceID === id);
      if (found) {
        activeSeq = found;
        return true;
      }
      return false;
    },
    importFiles: (files: string[]) => {
      for (const f of files) {
        const base = f.split(/[\\/]/).pop() ?? f;
        rootChildren.push({
          nodeId: `item-${rootChildren.length + 1}`,
          name: base,
          type: 1,
          getMediaPath: () => f,
          setInPoint: vi.fn(),
          setOutPoint: vi.fn(),
          children: wrapCollection([]),
        });
      }
      return true;
    },
    newSequence: (name: string, presetPath: string) => {
      newSequenceCalls.push({ name, presetPath });
      seqCounter += 1;
      const created = makeSequence(
        `seq-${seqCounter}`,
        name,
        [makeTrack("Video 1", [])],
        [makeTrack("Audio 1", [])],
      );
      sequencesArr.push(created);
      activeSeq = created;
      return created;
    },
    createNewSequenceFromClips: (name: string) => {
      seqCounter += 1;
      const created = makeSequence(
        `seq-${seqCounter}`,
        name,
        [makeTrack("Video 1", [])],
        [makeTrack("Audio 1", [])],
      );
      sequencesArr.push(created);
      activeSeq = created;
      return created;
    },
  };

  function makeLumetriProps() {
    return [
      makeProp("Basic Correction", null),
      makeProp("Input LUT", ""),
      makeProp("Intensity", 100),
      makeProp("Auto", false),
      makeProp("Temperature", 0),
      makeProp("Tint", 0),
      makeProp("Exposure", 0),
      makeProp("Contrast", 0),
      makeProp("Highlights", 0),
      makeProp("Shadows", 0),
      makeProp("Whites", 0),
      makeProp("Blacks", 0),
      makeProp("Saturation", 100),
      makeProp("Creative", null),
      makeProp("Look", ""),
      makeProp("Intensity", 100),
      makeProp("Faded Film", 0),
      makeProp("Sharpen", 0),
      makeProp("Vibrance", 0),
      makeProp("Saturation", 100),
      makeProp("Tint Balance", 0),
      makeProp("Curves", null),
      makeProp("RGB Curves", [0, 0]),
      makeProp("Color Wheels & Match", null),
      makeProp("Shadows", 0),
      makeProp("Midtones", 0),
      makeProp("Highlights", 0),
      makeProp("HSL Secondary", null),
      makeProp("Denoise", 0),
      makeProp("Blur", 0),
      makeProp("Temperature", 0),
      makeProp("Tint", 0),
      makeProp("Contrast", 0),
      makeProp("Sharpen", 0),
      makeProp("Saturation", 100),
      makeProp("Vignette", null),
      makeProp("Amount", 0),
      makeProp("Midpoint", 50),
      makeProp("Roundness", 0),
      makeProp("Feather", 50),
    ];
  }

  function makeQeClip(
    domTrack: ReturnType<typeof makeTrack>,
    domClip: Record<string, unknown>,
    isAudio: boolean,
  ) {
    const qeClipObj: Record<string, unknown> = {
      type: "Clip",
      name: domClip.name,
      start: domClip.start,
      addVideoEffect: (eff: { name: string }) => {
        const startTicks = (domClip.start as { ticks: string }).ticks;
        qeAddedEffects.push({ clipTicks: startTicks, effectName: eff.name });
        const comps = domClip.components as unknown as Array<Record<string, unknown>>;
        const newProps =
          eff.name === "Lumetri Color" ? makeLumetriProps() : [makeProp("Blurriness", 0)];
        comps.push({
          displayName: eff.name,
          matchName: eff.name === "Lumetri Color" ? "AE.ADBE Lumetri" : eff.name,
          properties: Object.assign(newProps, { numItems: newProps.length }),
        });
        return true;
      },
      addAudioEffect: (eff: { name: string }) => {
        const startTicks = (domClip.start as { ticks: string }).ticks;
        qeAddedEffects.push({ clipTicks: startTicks, effectName: eff.name });
        const comps = domClip.components as unknown as Array<Record<string, unknown>>;
        const newProps = [makeProp("Cutoff", 0.5)];
        comps.push({
          displayName: eff.name,
          matchName: eff.name,
          properties: Object.assign(newProps, { numItems: newProps.length }),
        });
        return true;
      },
      addTransition: function (
        tr: { name: string },
        atStart?: boolean,
        durationTimecode?: string,
        alignment?: number,
        singleSided?: boolean,
      ) {
        qeTransitionCalls.push({
          clipTicks: (domClip.start as { ticks: string }).ticks,
          name: tr.name,
          argCount: arguments.length,
          ...(typeof atStart === "boolean" ? { atStart } : {}),
          ...(typeof durationTimecode === "string" ? { durationTimecode } : {}),
          ...(typeof alignment === "number" ? { alignment } : {}),
          ...(typeof singleSided === "boolean" ? { singleSided } : {}),
        });
        if (options?.qeAddTransitionPushesUndo) {
          undoStackIndex += 1;
        }
        if (options?.qeAddTransitionNoop) {
          return true;
        }
        const transitions = domTrack.transitions as unknown as Array<Record<string, unknown>>;
        transitions.push({
          name: tr.name,
          start: atStart === false ? domClip.end : domClip.start,
          remove: () => {
            transitions.pop();
            return true;
          },
        });
        return true;
      },
    };
    if (options?.qeComponentAccessSupported !== false) {
      if (!options?.qeMissingNumComponents) {
        Object.defineProperty(qeClipObj, "numComponents", {
          get: () => (domClip.components as unknown as Array<Record<string, unknown>>).length,
        });
      }
      qeClipObj.getComponentAt = (compIdx: number) => {
        const comps = domClip.components as unknown as Array<Record<string, unknown>>;
        const comp = comps[compIdx];
        if (!comp) {
          if (options?.qeThrowOutOfRangeComponent) {
            throw new RangeError(`QE component index out of range: ${compIdx}`);
          }
          return null;
        }
        const compName = String(comp.displayName ?? "");
        const compMatch = typeof comp.matchName === "string" ? comp.matchName : undefined;
        return {
          name: isAudio && compName === "Volume" ? "Internal Volume Stereo" : compName,
          ...(compMatch ? { matchName: compMatch } : {}),
          remove: () => {
            qeRemovedComponentCalls.push({ index: compIdx, name: compName });
            if (options?.qeComponentRemoveNoop) {
              return false;
            }
            const curIdx = comps.indexOf(comp);
            if (curIdx >= 0) {
              comps.splice(curIdx, 1);
            }
            return true;
          },
        };
      };
    }
    return qeClipObj;
  }

  function makeQeVideoTrack(trackIdx: number) {
    const domTrack = videoTracksArr[trackIdx]!;
    const domClips = domTrack.clips as unknown as Array<Record<string, unknown>>;
    return {
      // Simulate QE having an Empty gap at index 0 and a Transition at index 1 BEFORE the real Clip at index 2!
      numItems: domClips.length + 2,
      getItemAt: (idx: number) => {
        if (idx === 0) {
          return { type: "Empty", start: makeTime(0) };
        }
        if (idx === 1) {
          return { type: "Transition", start: makeTime(2) };
        }
        const domClip = domClips[idx - 2];
        if (!domClip) return null;
        return makeQeClip(domTrack, domClip, false);
      },
      razor: (tc: string) => {
        qeRazorCalls.push({ trackIdx, timecode: tc });
        const first = domClips[0];
        if (first) {
          domClips.push(
            makeDomClip({
              name: `${String(first.name)} (split)`,
              nodeId: "item-1",
              mediaPath: "C:\\media\\ClipA.mp4",
              startSec: 4,
              endSec: 6,
            }),
          );
        }
        return true;
      },
    };
  }

  function makeQeAudioTrack(trackIdx: number) {
    const domTrack = audioTracksArr[trackIdx];
    if (!domTrack) {
      return {
        numItems: 0,
        getItemAt: () => null,
        razor: () => true,
      };
    }
    const domClips = domTrack.clips as unknown as Array<Record<string, unknown>>;
    return {
      numItems: domClips.length,
      getItemAt: (idx: number) => {
        const domClip = domClips[idx];
        if (!domClip) return null;
        return makeQeClip(domTrack, domClip, true);
      },
      razor: () => true,
    };
  }

  function makeQeSequence(domSeq: Record<string, unknown>) {
    return {
      guid: domSeq.sequenceID,
      name: domSeq.name,
      numVideoTracks: (domSeq.videoTracks as { numTracks: number }).numTracks,
      numAudioTracks: (domSeq.audioTracks as { numTracks: number }).numTracks,
      getVideoTrackAt: (idx: number) => makeQeVideoTrack(idx),
      getAudioTrackAt: (idx: number) => makeQeAudioTrack(idx),
      addTracks: (numVideo: number, _vPos: number, numAudio: number) => {
        for (let i = 0; i < numVideo; i += 1) {
          videoTracksArr.push(makeTrack(`Video ${videoTracksArr.length + 1}`, []));
        }
        for (let i = 0; i < numAudio; i += 1) {
          audioTracksArr.push(makeTrack(`Audio ${audioTracksArr.length + 1}`, []));
        }
        return true;
      },
      removeVideoTrack: (idx: number) => {
        videoTracksArr.splice(idx, 1);
        return true;
      },
      removeAudioTrack: (idx: number) => {
        audioTracksArr.splice(idx, 1);
        return true;
      },
      exportFramePNG: (timecode: string, outputStem: string) => {
        qeExportCalls.push({ timecode, outputStem });
        return true;
      },
    };
  }

  let qeEnabled = false;
  const qeObj = {
    project: {
      numSequences: () => (options?.qeSequenceListMissing ? 0 : sequencesArr.length),
      getSequenceAt: (i: number) => {
        if (options?.qeSequenceListMissing) return null;
        const s = sequencesArr[i];
        return s ? makeQeSequence(s) : null;
      },
      getActiveSequence: () => {
        if (!activeSeq) return null;
        const qeSeq = makeQeSequence(activeSeq);
        if (options && "qeActiveSequenceGuidOverride" in options) {
          if (options.qeActiveSequenceGuidOverride === null) {
            delete (qeSeq as { guid?: unknown }).guid;
          } else {
            qeSeq.guid = options.qeActiveSequenceGuidOverride;
          }
        }
        return qeSeq;
      },
      ...(options?.omitQeUndoStackIndex
        ? {}
        : {
            undoStackIndex: () => undoStackIndex,
          }),
      undo: () => {
        undoCalls += 1;
        undoStackIndex = Math.max(0, undoStackIndex - 1);
        return true;
      },
      getVideoEffectByName: (name: string) => {
        qeEffectLookupCalls.push(name);
        if (name === "Gaussian Blur" || name === "Lumetri Color") {
          return { name };
        }
        return null;
      },
      getAudioEffectByName: (name: string) => {
        qeEffectLookupCalls.push(name);
        if (name === "Parametric Equalizer") {
          return { name };
        }
        return null;
      },
      getVideoEffectList: () => {
        qeEffectListCalls += 1;
        return [];
      },
      getAudioEffectList: () => {
        qeEffectListCalls += 1;
        return [];
      },
      getVideoTransitionByName: (name: string) => {
        if (name === "Cross Dissolve") {
          return { name };
        }
        return null;
      },
      getAudioTransitionByName: (name: string) => {
        if (name === "Constant Power") {
          return { name };
        }
        return null;
      },
    },
  };

  const context: Record<string, unknown> = {
    $: { global: {} },
    app: {
      version: "25.1.0",
      project: projectObj,
      enableQE: () => {
        qeEnabled = true;
        context.qe = qeObj;
        return true;
      },
      encoder: {
        ENCODE_ENTIRE: 0,
        ENCODE_IN_TO_OUT: 1,
        ENCODE_WORKAREA: 2,
        encodeSequence: (
          _seq: unknown,
          outputPath: string,
          presetPath: string,
          range: number,
          _removeOnCompletion: number,
        ) => {
          encoderCalls.push({ outputPath, presetPath, range });
          return "job-42";
        },
        startBatch: () => true,
      },
    },
    Time: MockTime,
    File: function File(this: { fsName: string; exists: boolean }, p: string) {
      this.fsName = p;
      this.exists = existingFiles.has(p);
    },
  };

  Object.defineProperty(context, "__qeEnabled", {
    get: () => qeEnabled,
  });

  const vmCtx = vm.createContext(context);
  vm.runInContext(bundle, vmCtx);
  const dispatch = vmCtx.__pulsePremiereDispatch as (payload: string) => string;

  return {
    vmCtx,
    dispatch,
    writeOrder,
    get undoCalls() {
      return undoCalls;
    },
    openSequenceCalls,
    qeEffectLookupCalls,
    get qeEffectListCalls() {
      return qeEffectListCalls;
    },
    qeAddedEffects,
    qeRemovedComponentCalls,
    qeTransitionCalls,
    qeRazorCalls,
    qeExportCalls,
    encoderCalls,
    captionTrackCalls,
    motionWrites,
    newSequenceCalls,
    importMgtCalls,
    mgtWrites,
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pluginRoot = path.resolve(__dirname, "..");
const hostBuildScript = path.join(pluginRoot, "host", "build-host.mjs");
const hostBundlePath = path.join(pluginRoot, "dist", "cep", "host", "pulse-premiere-host.jsx");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-premiere-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const readCtx: ExecutionContext = { requestId: "req-r", clientId: "client-1", tier: "read" };
const mutateCtx: ExecutionContext = { requestId: "req-m", clientId: "client-1", tier: "mutate" };
const destructiveCtx: ExecutionContext = {
  requestId: "req-d",
  clientId: "client-1",
  tier: "destructive",
};

describe("Premiere Pro ExtendScript ES3 host bundle", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("builds dist/cep/host/pulse-premiere-host.jsx with strict ES3 syntax and required invariants", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    expect(bundle).toMatch(/function\s+__pulsePremiereDispatch\s*\(/);
    expect(bundle).toMatch(/__PULSE_PREMIERE_HOST_HASH\s*=\s*"[a-f0-9]{64}"/);

    const stripped = stripCommentsAndStrings(bundle);
    expect(stripped).not.toMatch(/\b(const|let|class|import|export|async|await)\b/);
    expect(stripped).not.toContain("=>");
    expect(stripped).not.toContain("`");
    expect(stripped).not.toMatch(/\bSymbol\b/);
    expect(stripped).not.toMatch(/\bPromise\b/);
    expect(stripped).not.toMatch(/\bObject\.defineProperty\b/);
    expect(stripped).not.toMatch(/\bJSON\.(stringify|parse)\b/);

    // Required Premiere architectural invariants
    expect(bundle).toContain("254016000000");
    expect(bundle).toMatch(/0x2028|8232/);
    expect(bundle).toMatch(/0x2029|8233/);
    expect(bundle).toContain("start.ticks");
    expect(bundle).toContain(".clone(");
    expect(bundle).toContain("getVideoEffectByName");
    expect(bundle).toContain("exportFramePNG");
  });

  it("rejects prototype-pollution keys in ES3 JSON parser and handles health/project/timeline introspection", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    const protoErr = JSON.parse(
      env.dispatch('{"method":"premiere.health_check","params":{"__proto__":{"polluted":true}}}'),
    ) as { ok: boolean; error?: { code: string } };
    expect(protoErr.ok).toBe(false);
    expect(protoErr.error?.code).toBe("ERR_INVALID_PARAMS");

    const healthRaw = JSON.parse(
      env.dispatch(JSON.stringify({ method: PREMIERE_METHODS.HEALTH_CHECK, params: {} })),
    ) as { ok: boolean; data: unknown };
    expect(healthRaw.ok).toBe(true);
    const health = PremiereHealthCheckResultSchema.parse(healthRaw.data);
    expect(health.ok).toBe(true);
    expect(health.appVersion).toBe("25.1.0");
    expect(health.qeEnabled).toBe(true);
    expect(health.activeSequenceId).toBe("seq-1");

    const projRaw = JSON.parse(
      env.dispatch(JSON.stringify({ method: PREMIERE_METHODS.GET_PROJECT_STATE, params: {} })),
    ) as { ok: boolean; data: unknown };
    expect(projRaw.ok).toBe(true);
    const proj = PremiereGetProjectStateResultSchema.parse(projRaw.data);
    expect(proj.projectName).toBe("PulseDemo.prproj");
    expect(proj.sequences).toHaveLength(1);
    expect(proj.items.length).toBeGreaterThanOrEqual(1);

    const tlRaw = JSON.parse(
      env.dispatch(JSON.stringify({ method: PREMIERE_METHODS.GET_TIMELINE_STATE, params: {} })),
    ) as { ok: boolean; data: unknown };
    expect(tlRaw.ok).toBe(true);
    const tl = PremiereGetTimelineStateResultSchema.parse(tlRaw.data);
    expect(tl.videoTracks[0]?.clips).toHaveLength(1);
    // Marker with getColorByIndex() === -1 must omit colorIndex cleanly
    expect(tl.markers[0]?.colorIndex).toBeUndefined();
  });

  it("writes clip end BEFORE start when moving right and start BEFORE end when moving left", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    // ClipA currently spans [2, 6]. Move right to [5, 9] -> end must be written before start!
    const moveRightRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "move",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            startSec: 5,
            endSec: 9,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(moveRightRaw.ok).toBe(true);
    const moveRight = PremiereEditClipsResultSchema.parse(moveRightRaw.data);
    expect(moveRight.verified).toBe(true);
    expect(env.writeOrder.slice(0, 2)).toEqual(["end:9.000", "start:5.000"]);

    // Now move left from [5, 9] to [1, 5] -> start must be written before end!
    env.writeOrder.length = 0;
    const moveLeftRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "move",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            startSec: 1,
            endSec: 5,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(moveLeftRaw.ok).toBe(true);
    PremiereEditClipsResultSchema.parse(moveLeftRaw.data);
    expect(env.writeOrder.slice(0, 2)).toEqual(["start:1.000", "end:5.000"]);
  });

  it("matches QE track items strictly by start.ticks (skipping Empty/Transition items) and probes getVideoEffectByName directly", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    const resRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(resRaw.ok).toBe(true);
    const res = PremiereApplyEffectOrTransitionResultSchema.parse(resRaw.data);
    expect(res.verified).toBe(true);
    expect(res.componentCountAfter).toBe((res.componentCountBefore ?? 0) + 1);
    expect(env.qeEffectLookupCalls).toContain("Gaussian Blur");
    expect(env.qeEffectListCalls).toBe(0);
    expect(env.qeAddedEffects).toEqual([
      { clipTicks: String(2 * TICKS_PER_SECOND), effectName: "Gaussian Blur" },
    ]);

    // Removing the applied non-intrinsic effect via QE getComponentAt(i).remove() succeeds with DOM readback
    const removeEffRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(removeEffRaw.ok).toBe(true);
    const removeEffRes = PremiereApplyEffectOrTransitionResultSchema.parse(removeEffRaw.data);
    expect(removeEffRes.action).toBe("remove");
    expect(removeEffRes.verified).toBe(true);
    expect(removeEffRes.componentCountAfter).toBe((removeEffRes.componentCountBefore ?? 0) - 1);
    expect(env.qeRemovedComponentCalls).toEqual([{ index: 3, name: "Gaussian Blur" }]);
  });

  it("removes duplicate effects highest-index-first, detects QE silent no-op via DOM readback, blocks true intrinsics, and allows Internal Highpass / Parametric EQ removal", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      extraClip0Components: [
        { displayName: "Gaussian Blur", properties: [{ displayName: "Blurriness", value: 10 }] },
        { displayName: "Sharpen", properties: [{ displayName: "Amount", value: 25 }] },
        { displayName: "Gaussian Blur", properties: [{ displayName: "Blurriness", value: 30 }] },
        {
          displayName: "Bewegung",
          matchName: "AE.ADBE Motion",
          properties: [{ displayName: "Scale", value: 100 }],
        },
        { displayName: "Time Remapping", properties: [{ displayName: "Speed", value: 100 }] },
      ],
      extraAudioClips: [
        {
          name: "VO.wav",
          nodeId: "audio-1",
          mediaPath: "C:\\media\\VO.wav",
          startSec: 0,
          endSec: 5,
        },
      ],
      extraAudioClip0Components: [
        { displayName: "Channel Volume", properties: [{ displayName: "Left", value: 1 }] },
        { displayName: "Panner", properties: [{ displayName: "Balance", value: 0 }] },
        {
          displayName: "Internal Volume Stereo",
          properties: [{ displayName: "Level", value: 0.17782794 }],
        },
        {
          displayName: "Internal Channel Volume 5.1",
          properties: [{ displayName: "Left", value: 1 }],
        },
        {
          displayName: "Internal Audio Balance",
          properties: [{ displayName: "Balance", value: 0 }],
        },
        { displayName: "Internal Audio Panner", properties: [{ displayName: "Pan", value: 0 }] },
        { displayName: "Internal Highpass", properties: [{ displayName: "Cutoff", value: 0.25 }] },
        {
          displayName: "Internal Parametric EQ",
          properties: [{ displayName: "Gain 1", value: 0.5 }],
        },
        {
          displayName: "Internal Parameteric EQ",
          properties: [{ displayName: "Gain 2", value: 0.5 }],
        },
      ],
    });

    // Duplicate Gaussian Blur must be removed highest-index-first (index 5 before index 3)
    const dupResRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(dupResRaw.ok).toBe(true);
    const dupRes = PremiereApplyEffectOrTransitionResultSchema.parse(dupResRaw.data);
    expect(dupRes.verified).toBe(true);
    expect(dupRes.componentCountBefore).toBe(8);
    expect(dupRes.componentCountAfter).toBe(6);
    expect(env.qeRemovedComponentCalls).toEqual([
      { index: 5, name: "Gaussian Blur" },
      { index: 3, name: "Gaussian Blur" },
    ]);

    // True intrinsics (including wildcard Internal Volume* / Internal Channel Volume* and localized matchName) MUST be blocked
    const blockedIntrinsics = [
      { mediaType: "video", name: "Motion" },
      { mediaType: "video", name: "Opacity" },
      { mediaType: "video", name: "Time Remapping" },
      { mediaType: "video", name: "Bewegung" },
      { mediaType: "audio", name: "Volume" },
      { mediaType: "audio", name: "Internal Volume" },
      { mediaType: "audio", name: "Internal Volume Stereo" },
      { mediaType: "audio", name: "Internal Channel Volume" },
      { mediaType: "audio", name: "Internal Channel Volume 5.1" },
      { mediaType: "audio", name: "Internal Audio Balance" },
      { mediaType: "audio", name: "Internal Audio Panner" },
    ];
    for (const item of blockedIntrinsics) {
      const blockedRaw = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "effect",
              action: "remove",
              mediaType: item.mediaType,
              trackIndex: 0,
              clipIndex: 0,
              name: item.name,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(blockedRaw.ok, `expected block for ${item.name}`).toBe(false);
      expect(blockedRaw.error?.message.toLowerCase()).toContain("intrinsic");
    }

    // Real "Internal " audio effects MUST be allowed to be removed
    for (const allowedName of [
      "Internal Highpass",
      "Internal Parametric EQ",
      "Internal Parameteric EQ",
    ]) {
      const allowedRaw = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "effect",
              action: "remove",
              mediaType: "audio",
              trackIndex: 0,
              clipIndex: 0,
              name: allowedName,
            },
          }),
        ),
      ) as { ok: boolean; data: unknown };
      expect(allowedRaw.ok, `expected allow for ${allowedName}`).toBe(true);
      const allowedRes = PremiereApplyEffectOrTransitionResultSchema.parse(allowedRaw.data);
      expect(allowedRes.verified).toBe(true);
      expect(allowedRes.componentCountAfter).toBe((allowedRes.componentCountBefore ?? 0) - 1);
    }

    // Silent QE remove() no-op must surface verified: false + warning via DOM readback
    const noopEnv = createMockPremiereVm(bundle, {
      qeComponentRemoveNoop: true,
      extraClip0Components: [
        { displayName: "Sharpen", properties: [{ displayName: "Amount", value: 15 }] },
      ],
    });
    const noopRaw = JSON.parse(
      noopEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Sharpen",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(noopRaw.ok).toBe(true);
    const noopRes = PremiereApplyEffectOrTransitionResultSchema.parse(noopRaw.data);
    expect(noopRes.verified).toBe(false);
    expect(noopRes.warnings.length).toBeGreaterThanOrEqual(1);

    // Missing QE getComponentAt() must fail cleanly
    const noApiEnv = createMockPremiereVm(bundle, {
      qeComponentAccessSupported: false,
      extraClip0Components: [
        { displayName: "Sharpen", properties: [{ displayName: "Amount", value: 15 }] },
      ],
    });
    const noApiRaw = JSON.parse(
      noApiEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Sharpen",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(noApiRaw.ok).toBe(false);
    expect(noApiRaw.error?.code).toBe("ERR_HOST_EXECUTION");
  });

  it("tracks all 6 Lumetri sections, supports action='set' and clamped delta=true, and refuses silent .cube LUT no-op", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    // Apply Lumetri with lumetriLutPath: must NOT silently call setValue on Input LUT, MUST warn, and MUST apply Exposure/Saturation by section+name (not basicIndex+1/2/4)
    env.motionWrites.length = 0;
    const applyRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Lumetri Color",
            lumetriLutPath: "C:\\luts\\Rec709.cube",
            params: { Exposure: 1.5, Saturation: 120 },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(applyRaw.ok).toBe(true);
    const applyRes = PremiereApplyEffectOrTransitionResultSchema.parse(applyRaw.data);
    expect(applyRes.verified).toBe(true);
    expect(env.motionWrites).toEqual([
      { prop: "Exposure", value: 1.5 },
      { prop: "Saturation", value: 120 },
    ]);
    expect(applyRes.warnings.some((w) => w.includes(".cube") || w.includes("LUT"))).toBe(true);

    // Update each of the 6 sections via action: "set" without adding another Lumetri instance
    const countBeforeSet = applyRes.componentCountAfter;
    const sectionUpdates: Array<{
      lumetriSection:
        "basic" | "creative" | "curves" | "color_wheels" | "hsl_secondary" | "vignette";
      params: Record<string, unknown>;
      expectedWrites: Array<{ prop: string; value: unknown }>;
    }> = [
      {
        lumetriSection: "basic",
        params: { Contrast: 30 },
        expectedWrites: [{ prop: "Contrast", value: 30 }],
      },
      {
        lumetriSection: "creative",
        params: { Saturation: 145, Sharpen: 25, "Faded Film": 15 },
        expectedWrites: [
          { prop: "Saturation", value: 145 },
          { prop: "Sharpen", value: 25 },
          { prop: "Faded Film", value: 15 },
        ],
      },
      {
        lumetriSection: "curves",
        params: { "RGB Curves": [0, 0.5, 1] },
        expectedWrites: [{ prop: "RGB Curves", value: [0, 0.5, 1] }],
      },
      {
        lumetriSection: "color_wheels",
        params: { Midtones: 12 },
        expectedWrites: [{ prop: "Midtones", value: 12 }],
      },
      {
        lumetriSection: "hsl_secondary",
        params: { Denoise: 20, Saturation: 80 },
        expectedWrites: [
          { prop: "Denoise", value: 20 },
          { prop: "Saturation", value: 80 },
        ],
      },
      {
        lumetriSection: "vignette",
        params: { Amount: -2.0, Midpoint: 40, Feather: 65 },
        expectedWrites: [
          { prop: "Amount", value: -2.0 },
          { prop: "Midpoint", value: 40 },
          { prop: "Feather", value: 65 },
        ],
      },
    ];

    for (const u of sectionUpdates) {
      env.motionWrites.length = 0;
      const setRaw = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "effect",
              action: "set",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: 0,
              name: "Lumetri Color",
              lumetriSection: u.lumetriSection,
              params: u.params,
            },
          }),
        ),
      ) as { ok: boolean; data: unknown };
      expect(setRaw.ok, `set section ${u.lumetriSection}`).toBe(true);
      const setRes = PremiereApplyEffectOrTransitionResultSchema.parse(setRaw.data);
      expect(setRes.action).toBe("set");
      expect(setRes.verified).toBe(true);
      expect(setRes.componentCountAfter).toBe(countBeforeSet);
      expect(env.motionWrites).toEqual(u.expectedWrites);
    }

    // Readback confirms Creative Saturation (145) and HSL Secondary Saturation (80) did NOT overwrite Basic Saturation (120)
    const inspectRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
          params: { target: { mediaType: "video", trackIndex: 0, clipIndex: 0 } },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    const inspected = PremiereInspectClipEffectsResultSchema.parse(inspectRaw.data);
    const lumetriComp = inspected.components.find((c) => c.displayName === "Lumetri Color")!;
    const satValues = lumetriComp.properties
      .filter((p) => p.displayName === "Saturation")
      .map((p) => p.value);
    expect(satValues).toEqual([120, 145, 80]);

    // delta: true adds to current value and clamps to measured Premiere bounds
    env.motionWrites.length = 0;
    const deltaBasicRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "set",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Lumetri Color",
            lumetriSection: "basic",
            delta: true,
            params: { Exposure: 10, Saturation: 120, Contrast: -200 },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(deltaBasicRaw.ok).toBe(true);
    const deltaBasicRes = PremiereApplyEffectOrTransitionResultSchema.parse(deltaBasicRaw.data);
    expect(deltaBasicRes.verified).toBe(true);
    // Exposure: 1.5 + 10 -> clamped 5; Saturation: 120 + 120 -> clamped 200; Contrast: 30 - 200 -> clamped -100
    expect(env.motionWrites).toEqual([
      { prop: "Exposure", value: 5 },
      { prop: "Saturation", value: 200 },
      { prop: "Contrast", value: -100 },
    ]);
    expect(deltaBasicRes.warnings.length).toBe(3);

    env.motionWrites.length = 0;
    const deltaVignetteRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "set",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Lumetri Color",
            lumetriSection: "vignette",
            delta: true,
            params: { Amount: -10, Midpoint: -100 },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(deltaVignetteRaw.ok).toBe(true);
    // Amount: -2 - 10 -> clamped -5; Midpoint: 40 - 100 -> clamped 0
    expect(env.motionWrites).toEqual([
      { prop: "Amount", value: -5 },
      { prop: "Midpoint", value: 0 },
    ]);

    // action: "set" with only lumetriLutPath must return verified: false and actionable warning (no silent write)
    env.motionWrites.length = 0;
    const lutOnlyRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "set",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Lumetri Color",
            lumetriLutPath: "C:\\luts\\Only.cube",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(lutOnlyRaw.ok).toBe(true);
    const lutOnlyRes = PremiereApplyEffectOrTransitionResultSchema.parse(lutOnlyRaw.data);
    expect(lutOnlyRes.verified).toBe(false);
    expect(env.motionWrites).toEqual([]);
    expect(lutOnlyRes.warnings.some((w) => w.includes(".cube"))).toBe(true);
  });

  it("guards fallback QE getComponentAt() scan on throw when numComponents is absent, applies delta=true on non-Lumetri effects, and rejects empty/whitespace effect names", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // Finding #1: fallback scan breaks cleanly on out-of-range getComponentAt() throws when numComponents is absent
    const fallbackEnv = createMockPremiereVm(bundle, {
      qeMissingNumComponents: true,
      qeThrowOutOfRangeComponent: true,
      extraClip0Components: [
        { displayName: "Sharpen", properties: [{ displayName: "Amount", value: 15 }] },
      ],
    });
    const rmFallbackRaw = JSON.parse(
      fallbackEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Sharpen",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmFallbackRaw.ok).toBe(true);
    const rmFallbackRes = PremiereApplyEffectOrTransitionResultSchema.parse(rmFallbackRaw.data);
    expect(rmFallbackRes.verified).toBe(true);
    expect(rmFallbackRes.componentCountAfter).toBe((rmFallbackRes.componentCountBefore ?? 0) - 1);

    const rmMissingRaw = JSON.parse(
      fallbackEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(rmMissingRaw.ok).toBe(false);
    expect(rmMissingRaw.error?.message).toContain("Effect not found on clip to remove");

    // Finding #2: delta=true works relatively on non-Lumetri effects for both apply and set, and warns/skips non-numeric deltas
    const deltaEnv = createMockPremiereVm(bundle);
    deltaEnv.motionWrites.length = 0;
    const applyDeltaRaw = JSON.parse(
      deltaEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
            delta: true,
            params: { Blurriness: 12.5 },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(applyDeltaRaw.ok).toBe(true);
    expect(deltaEnv.motionWrites).toEqual([{ prop: "Blurriness", value: 12.5 }]);

    deltaEnv.motionWrites.length = 0;
    const setDeltaRaw = JSON.parse(
      deltaEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "set",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
            delta: true,
            params: { Blurriness: 7.5 },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(setDeltaRaw.ok).toBe(true);
    expect(deltaEnv.motionWrites).toEqual([{ prop: "Blurriness", value: 20 }]);

    deltaEnv.motionWrites.length = 0;
    const badDeltaRaw = JSON.parse(
      deltaEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "set",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
            delta: true,
            params: { Blurriness: "invalid" },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(badDeltaRaw.ok).toBe(true);
    const badDeltaRes = PremiereApplyEffectOrTransitionResultSchema.parse(badDeltaRaw.data);
    expect(badDeltaRes.verified).toBe(false);
    expect(deltaEnv.motionWrites).toEqual([]);
    expect(badDeltaRes.warnings.some((w) => w.toLowerCase().includes("delta"))).toBe(true);

    // Finding #3: empty/whitespace name on direct host calls must fail ERR_INVALID_PARAMS and never remove unnamed components
    const emptyNameEnv = createMockPremiereVm(bundle, {
      extraClip0Components: [
        { displayName: "", properties: [{ displayName: "Secret", value: 1 }] },
      ],
    });
    for (const blankName of ["", "   "]) {
      const blankRaw = JSON.parse(
        emptyNameEnv.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "effect",
              action: "remove",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: 0,
              name: blankName,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(blankRaw.ok, `expected rejection for blank name '${blankName}'`).toBe(false);
      expect(blankRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    }
    expect(emptyNameEnv.qeRemovedComponentCalls).toEqual([]);
  });

  it("handles checkpoint_sequence create (ID diff + re-activate original) and undo (expectedUndoStackIndex guard)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, { undoStackIndex: 7 });

    const createRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          params: { action: "create", label: "before-cut" },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(createRaw.ok).toBe(true);
    const created = PremiereCheckpointSequenceResultSchema.parse(createRaw.data);
    expect(created.action).toBe("create");
    if (created.action === "create") {
      expect(created.sourceSequenceId).toBe("seq-1");
      expect(created.checkpointSequenceId).toBe("seq-2");
      expect(created.checkpointName).toMatch(/^\[checkpoint\] Main Edit - before-cut - /);
      expect(created.clipCount).toBe(1);
    }
    expect(env.openSequenceCalls).toContain("seq-1");

    // Undo mismatch MUST fail without calling qe.project.undo()
    const badUndoRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          params: { action: "undo", steps: 1, expectedUndoStackIndex: 99 },
        }),
      ),
    ) as { ok: boolean; error?: { code: string } };
    expect(badUndoRaw.ok).toBe(false);
    expect(badUndoRaw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(env.undoCalls).toBe(0);

    // Undo with matching index executes steps
    const okUndoRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          params: { action: "undo", steps: 2, expectedUndoStackIndex: 7 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(okUndoRaw.ok).toBe(true);
    const undone = PremiereCheckpointSequenceResultSchema.parse(okUndoRaw.data);
    expect(undone).toEqual({
      action: "undo",
      undoneSteps: 2,
      previousUndoStackIndex: 7,
      currentUndoStackIndex: 5,
    });
    expect(env.undoCalls).toBe(2);
  });

  it("formats exact HH:MM:SS:FF timecodes for razor_timeline and capture_frame and rejects dots in outputStem basename", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    // 29.97 NTSC timebase: 8475667200 ticks/frame -> 254016000000 / 8475667200 = 30000/1001
    const env = createMockPremiereVm(bundle, { timebase: "8475667200" });

    const razorRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.RAZOR_TIMELINE,
          params: { timeSec: 65.5, tracks: [{ mediaType: "video", trackIndex: 0 }] },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(razorRaw.ok).toBe(true);
    const razor = PremiereRazorTimelineResultSchema.parse(razorRaw.data);
    expect(razor.timecode).toMatch(/^\d{2}:\d{2}:\d{2}:\d{2}$/);
    expect(razor.clipsCreated).toBe(1);
    expect(env.qeRazorCalls[0]?.timecode).toBe(razor.timecode);

    // Dot in basename must be rejected in host capture_frame
    const badCaptureRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CAPTURE_FRAME,
          params: { timeSec: 1.5, outputStem: "C:\\tmp\\frame.with.dot" },
        }),
      ),
    ) as { ok: boolean; error?: { code: string } };
    expect(badCaptureRaw.ok).toBe(false);
    expect(badCaptureRaw.error?.code).toBe("ERR_INVALID_PARAMS");

    // Clean dot-free basename works even if parent dir has a dot (e.g., C:\Users\v1.0\tmp\pulseframe_abc)
    const okCaptureRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CAPTURE_FRAME,
          params: { timeSec: 1.5, outputStem: "C:\\Users\\v1.0\\tmp\\pulseframe_abc123" },
        }),
      ),
    ) as { ok: boolean; data: { outputPath: string; timecode: string } };
    expect(okCaptureRaw.ok).toBe(true);
    expect(okCaptureRaw.data.outputPath).toBe("C:\\Users\\v1.0\\tmp\\pulseframe_abc123.png");
    expect(okCaptureRaw.data.timecode).toMatch(/^\d{2}:\d{2}:\d{2}:\d{2}$/);
  });

  it("supports remaining Premiere host handlers (import, create_sequence, manage_tracks, place_clips, set_clip_motion, markers, captions, export)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    const imp = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.IMPORT_MEDIA,
          params: { files: ["C:\\media\\Broll.mp4"] },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(imp.ok).toBe(true);
    PremiereImportMediaResultSchema.parse(imp.data);

    const seqRes = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CREATE_SEQUENCE,
          params: { name: "Cut 2", mode: "clone", clearContents: true },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(seqRes.ok).toBe(true);
    PremiereCreateSequenceResultSchema.parse(seqRes.data);

    const trackAdd = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.MANAGE_TRACKS,
          params: { sequenceId: "seq-1", action: "add", mediaType: "video", count: 1 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(trackAdd.ok).toBe(true);
    PremiereManageTracksResultSchema.parse(trackAdd.data);

    const placed = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.PLACE_CLIPS,
          params: {
            sequenceId: "seq-1",
            mode: "overwrite",
            items: [
              {
                projectItemNodeId: "item-1",
                trackIndex: 0,
                mediaType: "video",
                timeSec: 10,
                linkAudio: true,
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(placed.ok).toBe(true);
    PremierePlaceClipsResultSchema.parse(placed.data);

    const motion = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.SET_CLIP_MOTION,
          params: {
            sequenceId: "seq-1",
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                position: [960, 540],
                scale: 120,
                keyframes: [
                  { property: "opacity", timeOffsetSec: 0.5, value: 80, interpolation: "linear" },
                ],
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(motion.ok).toBe(true);
    PremiereSetClipMotionResultSchema.parse(motion.data);
    // Position normalized to [0.5, 0.5] and keyframe at clip.inPoint (1.5) + 0.5 = 2.0
    expect(env.motionWrites).toContainEqual({ prop: "Position", value: [0.5, 0.5] });
    expect(env.motionWrites).toContainEqual({ prop: "Opacity", value: 80, timeSec: 2 });

    const markerAdd = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.MANAGE_MARKERS,
          params: { sequenceId: "seq-1", action: "add", timeSec: 3, name: "Beat", colorIndex: 2 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(markerAdd.ok).toBe(true);
    PremiereManageMarkersResultSchema.parse(markerAdd.data);

    const captions = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CREATE_CAPTION_TRACK,
          params: { sequenceId: "seq-1", srtPath: "C:\\subs\\intro.srt", startSec: 0 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(captions.ok).toBe(true);
    PremiereCreateCaptionTrackResultSchema.parse(captions.data);
    // When formatCode is omitted, argCount must be 2 so Premiere uses default Subtitle format
    expect(env.captionTrackCalls[0]?.argCount).toBe(2);

    const exported = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EXPORT_SEQUENCE,
          params: {
            sequenceId: "seq-1",
            outputPath: "C:\\out\\final.mp4",
            presetPath: "C:\\presets\\h264.epr",
            range: "entire",
            startBatch: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(exported.ok).toBe(true);
    PremiereExportSequenceResultSchema.parse(exported.data);
    expect(env.encoderCalls).toHaveLength(1);
  });

  it("handles manage_tracks QE fallback, non-empty track delete guard, Lumetri LUT params, transitions, and U+2028/U+2029 JSON escaping", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, { domTrackAddSupported: false });

    // QE fallback for track add
    const qeAddRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.MANAGE_TRACKS,
          params: { action: "add", mediaType: "video", count: 1 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(qeAddRaw.ok).toBe(true);
    const qeAdd = PremiereManageTracksResultSchema.parse(qeAddRaw.data);
    expect(qeAdd.usedQeFallback).toBe(true);
    expect(qeAdd.currentTrackCount).toBe(qeAdd.previousTrackCount + 1);

    // Deleting non-empty track 0 must be rejected
    const delNonEmpty = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.MANAGE_TRACKS,
          params: { action: "delete", mediaType: "video", trackIndex: 0 },
        }),
      ),
    ) as { ok: boolean; error?: { code: string } };
    expect(delNonEmpty.ok).toBe(false);
    expect(delNonEmpty.error?.code).toBe("ERR_HOST_EXECUTION");

    // Deleting empty track 1 succeeds
    const delEmpty = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.MANAGE_TRACKS,
          params: { action: "delete", mediaType: "video", trackIndex: 1 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(delEmpty.ok).toBe(true);
    expect(PremiereManageTracksResultSchema.parse(delEmpty.data).currentTrackCount).toBe(1);

    // Lumetri Color + LUT path + exposure/saturation (must refuse silent .cube write with warning, still applying exposure/saturation)
    env.motionWrites.length = 0;
    const lumetriRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Lumetri Color",
            lumetriLutPath: "C:\\luts\\Rec709.cube",
            params: { exposure: 0.5, saturation: 110 },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(lumetriRaw.ok).toBe(true);
    const lumetriRes = PremiereApplyEffectOrTransitionResultSchema.parse(lumetriRaw.data);
    expect(lumetriRes.verified).toBe(true);
    expect(lumetriRes.warnings.some((w) => w.includes(".cube"))).toBe(true);
    expect(env.motionWrites).toEqual([
      { prop: "Exposure", value: 0.5 },
      { prop: "Saturation", value: 110 },
    ]);

    // Transition apply & remove
    const trApplyRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(trApplyRaw.ok).toBe(true);
    expect(PremiereApplyEffectOrTransitionResultSchema.parse(trApplyRaw.data).verified).toBe(true);

    const trRemoveRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "remove",
            mediaType: "video",
            trackIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(trRemoveRaw.ok).toBe(true);
    expect(PremiereApplyEffectOrTransitionResultSchema.parse(trRemoveRaw.data).verified).toBe(true);

    // Verify U+2028 / U+2029 are escaped as \u2028 / \u2029 in raw JSON response
    const lineSepStr = "line\u2028sep\u2029end";
    const markerWithLineSep = env.dispatch(
      JSON.stringify({
        method: PREMIERE_METHODS.MANAGE_MARKERS,
        params: { action: "add", timeSec: 4, name: lineSepStr },
      }),
    );
    expect(markerWithLineSep).toContain("\\u2028");
    expect(markerWithLineSep).toContain("\\u2029");
    expect(markerWithLineSep).not.toContain("\u2028");
    expect(markerWithLineSep).not.toContain("\u2029");
  });

  it("executes set_clip_motion with keyframes and checkpoint_sequence under strict ES3 VM (Array.prototype.indexOf deleted)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    // Strip ES5-only runtime methods inside the VM context to simulate Adobe ExtendScript ES3
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.prototype.reduce;",
        "delete Array.isArray;",
        "delete Object.keys;",
        "delete Date.now;",
        "delete Date.prototype.toISOString;",
      ].join("\n"),
      env.vmCtx,
    );

    const motionRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.SET_CLIP_MOTION,
          params: {
            sequenceId: "seq-1",
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                opacity: 90,
                keyframes: [
                  { property: "opacity", timeOffsetSec: 0, value: 90, interpolation: "linear" },
                  { property: "opacity", timeOffsetSec: 1, value: 100, interpolation: "bezier" },
                  { property: "scale", timeOffsetSec: 0.5, value: 115, interpolation: "hold" },
                ],
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(motionRaw.ok).toBe(true);
    const motion = PremiereSetClipMotionResultSchema.parse(motionRaw.data);
    expect(motion.updated[0]?.keyframesSet).toBe(3);
    expect(motion.updated[0]?.updatedProperties).toEqual(["opacity", "scale"]);
  });

  it("guards create_sequence preset mode against missing .sqpreset files before calling newSequence()", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      existingFiles: ["C:\\presets\\1080p30.sqpreset"],
    });

    const missingRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CREATE_SEQUENCE,
          params: {
            name: "Should Fail",
            mode: "preset",
            presetPath: "C:\\presets\\missing.sqpreset",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };

    expect(missingRaw.ok).toBe(false);
    expect(missingRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(env.newSequenceCalls).toHaveLength(0);

    const existingRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.CREATE_SEQUENCE,
          params: {
            name: "Valid Preset Seq",
            mode: "preset",
            presetPath: "C:\\presets\\1080p30.sqpreset",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(existingRaw.ok).toBe(true);
    PremiereCreateSequenceResultSchema.parse(existingRaw.data);
    expect(env.newSequenceCalls).toEqual([
      { name: "Valid Preset Seq", presetPath: "C:\\presets\\1080p30.sqpreset" },
    ]);
  });

  it("converts volumeDb to Premiere Pro normalized linear gain (0 dB -> ~0.1778, -6 dB -> ~0.0891, -96 dB -> 0, +20 dB -> 1)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    const cases = [
      { db: 0, expected: Math.pow(10, -15 / 20) },
      { db: -6, expected: Math.pow(10, -21 / 20) },
      { db: -14, expected: Math.pow(10, -29 / 20) },
      { db: 15, expected: 1 },
      { db: -96, expected: 0 },
      { db: 20, expected: 1 },
    ];

    for (const c of cases) {
      env.motionWrites.length = 0;
      const raw = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.SET_CLIP_MOTION,
            params: {
              sequenceId: "seq-1",
              items: [
                {
                  target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                  volumeDb: c.db,
                },
              ],
            },
          }),
        ),
      ) as { ok: boolean; data: unknown };
      expect(raw.ok).toBe(true);
      PremiereSetClipMotionResultSchema.parse(raw.data);
      const write = env.motionWrites.find((w) => w.prop === "Level");
      expect(write).toBeDefined();
      expect(Math.abs(Number(write!.value) - c.expected)).toBeLessThan(1e-9);
    }

    // Also verify volumeDb keyframes use normalized linear gain
    env.motionWrites.length = 0;
    const kfRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.SET_CLIP_MOTION,
          params: {
            sequenceId: "seq-1",
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                keyframes: [
                  { property: "volumeDb", timeOffsetSec: 0, value: 0, interpolation: "linear" },
                  { property: "volumeDb", timeOffsetSec: 1, value: -6, interpolation: "linear" },
                ],
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(kfRaw.ok).toBe(true);
    PremiereSetClipMotionResultSchema.parse(kfRaw.data);
    expect(env.motionWrites).toHaveLength(2);
    expect(Number(env.motionWrites[0]!.value)).toBeCloseTo(0.17782794, 4);
    expect(Number(env.motionWrites[1]!.value)).toBeCloseTo(0.0891, 4);
  });

  it("handles premiere.get_live_context returning only selected clips, playhead timecode, and empty state when no active sequence", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      undoStackIndex: 9,
      clip0Selected: true,
      extraVideoClips: [
        {
          name: "UnselectedBroll.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\UnselectedBroll.mp4",
          startSec: 6,
          endSec: 9,
          selected: false,
        },
      ],
      extraAudioClips: [
        {
          name: "Voiceover.wav",
          nodeId: "item-3",
          mediaPath: "C:\\media\\Voiceover.wav",
          startSec: 0,
          endSec: 8,
          selected: true,
        },
        {
          name: "RoomTone.wav",
          nodeId: "item-4",
          mediaPath: "C:\\media\\RoomTone.wav",
          startSec: 8,
          endSec: 12,
          selected: false,
        },
      ],
    });

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_LIVE_CONTEXT,
          params: {},
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(raw.ok).toBe(true);
    const ctx = PremiereGetLiveContextResultSchema.parse(raw.data);
    expect(ctx.hasActiveSequence).toBe(true);
    expect(ctx.sequence?.sequenceId).toBe("seq-1");
    expect(ctx.playheadSec).toBeCloseTo(2.5, 4);
    expect(ctx.timecode).toBe("00:00:02:15");
    expect(ctx.undoStackIndex).toBe(9);
    expect(ctx.selectedVideoClips).toHaveLength(1);
    expect(ctx.selectedVideoClips[0]?.name).toBe("ClipA.mp4");
    expect(ctx.selectedVideoClips[0]?.clipIndex).toBe(0);
    expect(ctx.selectedAudioClips).toHaveLength(1);
    expect(ctx.selectedAudioClips[0]?.name).toBe("Voiceover.wav");
    expect(ctx.selectedAudioClips[0]?.clipIndex).toBe(0);

    // No active sequence degrades cleanly
    const noSeqEnv = createMockPremiereVm(bundle, { noActiveSequence: true });
    const noSeqRaw = JSON.parse(
      noSeqEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_LIVE_CONTEXT,
          params: {},
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(noSeqRaw.ok).toBe(true);
    const noSeqCtx = PremiereGetLiveContextResultSchema.parse(noSeqRaw.data);
    expect(noSeqCtx.hasActiveSequence).toBe(false);
    expect(noSeqCtx.sequence).toBeNull();
    expect(noSeqCtx.selectedVideoClips).toEqual([]);
    expect(noSeqCtx.selectedAudioClips).toEqual([]);
  });

  it("handles premiere.inspect_clip_effects returning component properties and degrading cleanly on unreadable properties", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      extraClip0Components: [
        {
          displayName: "Sharpen",
          matchName: "AE.ADBE Sharpen",
          properties: [
            {
              displayName: "Amount",
              matchName: "AE.ADBE Sharpen-0001",
              value: 25,
              isTimeVarying: true,
            },
            { displayName: "Internal Broken", throwsOnGet: true },
          ],
        },
      ],
    });

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
          params: {
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            includePropertyValues: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(raw.ok).toBe(true);
    const inspected = PremiereInspectClipEffectsResultSchema.parse(raw.data);
    expect(inspected.clipName).toBe("ClipA.mp4");
    const sharpen = inspected.components.find((c) => c.displayName === "Sharpen");
    expect(sharpen).toBeDefined();
    expect(sharpen?.matchName).toBe("AE.ADBE Sharpen");
    const amount = sharpen?.properties.find((p) => p.displayName === "Amount");
    expect(amount).toMatchObject({ displayName: "Amount", value: 25, isTimeVarying: true });
    const broken = sharpen?.properties.find((p) => p.displayName === "Internal Broken");
    expect(broken).toMatchObject({ displayName: "Internal Broken", value: null });
    expect(inspected.warnings.length).toBeGreaterThanOrEqual(1);
  });

  it("tags audio effect params with valueScale='normalized_0_1' and Volume > Level with valueScale='linear_db_unity_0_1778'", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      extraAudioClips: [
        {
          name: "VO.wav",
          nodeId: "audio-1",
          mediaPath: "C:\\media\\VO.wav",
          startSec: 0,
          endSec: 5,
        },
      ],
      extraAudioClip0Components: [
        {
          displayName: "Panner",
          matchName: "ADBE Audio Panner",
          properties: [{ displayName: "Balance", value: 0 }],
        },
        {
          displayName: "Internal Highpass",
          properties: [{ displayName: "Cutoff", value: 0.25 }],
        },
        {
          displayName: "Internal Parametric EQ",
          properties: [{ displayName: "Gain 1", value: 0.5 }],
        },
      ],
    });

    const raw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
          params: {
            target: { mediaType: "audio", trackIndex: 0, clipIndex: 0 },
            includePropertyValues: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(raw.ok).toBe(true);
    const inspected = PremiereInspectClipEffectsResultSchema.parse(raw.data);

    const vol = inspected.components.find((c) => c.displayName === "Volume");
    expect(vol?.properties.find((p) => p.displayName === "Level")?.valueScale).toBe(
      "linear_db_unity_0_1778",
    );

    const panner = inspected.components.find((c) => c.displayName === "Panner");
    expect(panner?.properties.find((p) => p.displayName === "Balance")?.valueScale).toBe("native");

    const highpass = inspected.components.find((c) => c.displayName === "Internal Highpass");
    expect(highpass?.properties.find((p) => p.displayName === "Cutoff")?.valueScale).toBe(
      "normalized_0_1",
    );

    const eq = inspected.components.find((c) => c.displayName === "Internal Parametric EQ");
    expect(eq?.properties.find((p) => p.displayName === "Gain 1")?.valueScale).toBe(
      "normalized_0_1",
    );
  });

  it("handles premiere.place_mogrt verifying disk file, calling importMGT, and preserving Essential Graphics JSON text format", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      existingFiles: ["C:\\mogrts\\LowerThird.mogrt"],
    });

    // Missing file rejected cleanly before importMGT
    const missingRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.PLACE_MOGRT,
          params: {
            mogrtPath: "C:\\mogrts\\Missing.mogrt",
            timeSec: 1.5,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string } };
    expect(missingRaw.ok).toBe(false);
    expect(missingRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(env.importMgtCalls).toHaveLength(0);

    // Existing file calls importMGT and updates JSON text + plain text + numeric control
    const okRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.PLACE_MOGRT,
          params: {
            mogrtPath: "C:\\mogrts\\LowerThird.mogrt",
            timeSec: 3,
            videoTrackOffset: 1,
            audioTrackOffset: 0,
            textParams: {
              Title: "Breaking News",
              Subtitle: "Live Coverage",
            },
            params: {
              Scale: 115,
              MissingControl: "ignored",
            },
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(okRaw.ok).toBe(true);
    const placed = PremierePlaceMogrtResultSchema.parse(okRaw.data);
    expect(env.importMgtCalls).toHaveLength(1);
    expect(env.importMgtCalls[0]).toEqual({
      mogrtPath: "C:\\mogrts\\LowerThird.mogrt",
      ticks: String(3 * TICKS_PER_SECOND),
      videoTrackOffset: 1,
      audioTrackOffset: 0,
    });
    expect(placed.videoTrackIndex).toBe(1);
    expect(placed.availableControls).toEqual(["Title", "Subtitle", "Scale"]);
    expect(placed.updatedParams).toEqual(["Title", "Subtitle", "Scale"]);
    expect(placed.warnings.some((w) => w.includes("MissingControl"))).toBe(true);

    // Essential Graphics JSON text control MUST preserve existing styling keys (fontSizeEditValue, fontEditValue)
    const titleWrite = env.mgtWrites.find((w) => w.prop === "Title");
    expect(titleWrite).toBeDefined();
    const parsedTitleJson = JSON.parse(String(titleWrite!.value)) as Record<string, unknown>;
    expect(parsedTitleJson).toEqual({
      textEditValue: "Breaking News",
      fontSizeEditValue: 72,
      fontEditValue: "Inter-Bold",
    });

    // Plain-string and numeric controls written directly
    expect(env.mgtWrites).toContainEqual({ prop: "Subtitle", value: "Live Coverage" });
    expect(env.mgtWrites).toContainEqual({ prop: "Scale", value: 115 });
  });

  it("handles premiere.batch_execute with autoCheckpoint, stopOnError halting, stopOnError=false continuation, and nested/unknown rejection", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle);

    // Strip ES5 methods to ensure all new M3 handlers are strict ES3!
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.isArray;",
        "delete Object.keys;",
      ].join("\n"),
      env.vmCtx,
    );

    // 1. Happy path with autoCheckpoint: true
    const okRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            sequenceId: "seq-1",
            autoCheckpoint: true,
            checkpointLabel: "pre-batch",
            steps: [
              {
                id: "s1",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 2, name: "Batch Beat" },
              },
              {
                id: "s2",
                method: PREMIERE_METHODS.SET_CLIP_MOTION,
                params: {
                  items: [
                    {
                      target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                      volumeDb: -6,
                    },
                  ],
                },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(okRaw.ok).toBe(true);
    const batchOk = PremiereBatchExecuteResultSchema.parse(okRaw.data);
    expect(batchOk.ok).toBe(true);
    expect(batchOk.checkpointSequenceId).toBe("seq-2");
    expect(batchOk.totalSteps).toBe(2);
    expect(batchOk.completedSteps).toBe(2);
    expect(batchOk.failedStepIndex).toBeNull();
    expect(batchOk.receipts).toHaveLength(2);
    expect(batchOk.receipts[0]).toMatchObject({ index: 0, id: "s1", ok: true });
    expect(batchOk.receipts[1]).toMatchObject({ index: 1, id: "s2", ok: true });

    // 2. Mid-batch failure with stopOnError: true (default) halts remaining steps and sets failedStepIndex
    const failStopRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            sequenceId: "seq-1",
            stopOnError: true,
            steps: [
              {
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 4, name: "Before Fail" },
              },
              {
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  action: "move",
                  target: { mediaType: "video", trackIndex: 0, clipIndex: 99 },
                  startSec: 1,
                },
              },
              {
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 5, name: "Must Not Run" },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(failStopRaw.ok).toBe(true);
    const failStop = PremiereBatchExecuteResultSchema.parse(failStopRaw.data);
    expect(failStop.ok).toBe(false);
    expect(failStop.totalSteps).toBe(3);
    expect(failStop.completedSteps).toBe(1);
    expect(failStop.failedStepIndex).toBe(1);
    expect(failStop.receipts).toHaveLength(2);
    expect(failStop.receipts[0]?.ok).toBe(true);
    expect(failStop.receipts[1]?.ok).toBe(false);
    expect(failStop.receipts[1]?.errorCode).toBe("ERR_HOST_EXECUTION");

    // 3. Mid-batch failure with stopOnError: false continues remaining steps
    const failContRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            sequenceId: "seq-1",
            stopOnError: false,
            steps: [
              {
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 6, name: "Step 0" },
              },
              {
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  action: "move",
                  target: { mediaType: "video", trackIndex: 0, clipIndex: 99 },
                  startSec: 1,
                },
              },
              {
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 7, name: "Step 2 Continues" },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(failContRaw.ok).toBe(true);
    const failCont = PremiereBatchExecuteResultSchema.parse(failContRaw.data);
    expect(failCont.ok).toBe(false);
    expect(failCont.completedSteps).toBe(2);
    expect(failCont.failedStepIndex).toBe(1);
    expect(failCont.receipts).toHaveLength(3);
    expect(failCont.receipts[2]?.ok).toBe(true);

    // 4. Rejects nested batch_execute and unknown sub-step method upfront
    const nestedRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            steps: [{ method: PREMIERE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string } };
    expect(nestedRaw.ok).toBe(false);
    expect(nestedRaw.error?.code).toBe("ERR_INVALID_PARAMS");

    const unknownRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            steps: [{ method: "premiere.does_not_exist", params: {} }],
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string } };
    expect(unknownRaw.ok).toBe(false);
    expect(unknownRaw.error?.code).toBe("ERR_INVALID_PARAMS");
  });

  it("supports ES3 batch step-output chaining ($steps[i], $steps.<id>, $<id>, nested arrays) and blocks unsafe/forward refs upfront", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, { clip0Selected: true });
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.isArray;",
        "delete Object.keys;",
      ].join("\n"),
      env.vmCtx,
    );

    // 1. Chaining across all 3 syntaxes:
    //    step 0 (id: "place") places a clip -> result.placed[0].startTicks & result.sequenceId
    //    step 1 (id: "edit") uses $steps[0].sequenceId and $steps.place.placed[0].startTicks to trim/inspect
    //    step 2 uses shorthand $edit.clip.clipIndex (native number!) to inspect_clip_effects
    //    step 3 runs read-only premiere.get_edit_context inside batch_execute using $steps[0].sequenceId
    const chainRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            steps: [
              {
                id: "place",
                method: PREMIERE_METHODS.PLACE_CLIPS,
                params: {
                  mode: "overwrite",
                  items: [
                    {
                      projectItemNodeId: "item-1",
                      trackIndex: 0,
                      mediaType: "video",
                      timeSec: 12,
                    },
                  ],
                },
              },
              {
                id: "edit",
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  sequenceId: "$steps[0].sequenceId",
                  action: "set_enabled",
                  target: {
                    mediaType: "video",
                    trackIndex: 0,
                    startTicks: "$steps.place.placed[0].startTicks",
                  },
                  enabled: true,
                },
              },
              {
                id: "inspect",
                method: PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
                params: {
                  sequenceId: "$place.sequenceId",
                  target: {
                    mediaType: "video",
                    trackIndex: 0,
                    clipIndex: "$edit.clip.clipIndex",
                  },
                },
              },
              {
                method: PREMIERE_METHODS.GET_EDIT_CONTEXT,
                params: {
                  sequenceId: "$steps[0].sequenceId",
                  windowSec: 5,
                  maxSelectedInspect: 2,
                },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };

    expect(chainRaw.ok).toBe(true);
    const chainRes = PremiereBatchExecuteResultSchema.parse(chainRaw.data);
    expect(chainRes.ok).toBe(true);
    expect(chainRes.completedSteps).toBe(4);
    expect(chainRes.failedStepIndex).toBeNull();
    expect(chainRes.receipts[2]?.ok).toBe(true);
    expect((chainRes.receipts[2]?.result as { clipIndex?: number })?.clipIndex).toBe(1);
    expect(chainRes.receipts[3]?.ok).toBe(true);
    const editCtxInBatch = PremiereGetEditContextResultSchema.parse(chainRes.receipts[3]?.result);
    expect(editCtxInBatch.liveContext.hasActiveSequence).toBe(true);

    // 2. Upfront rejections (must reject BEFORE creating checkpoint or running step 0!)
    const badRefCases: Array<{ label: string; steps: Array<Record<string, unknown>> }> = [
      {
        label: "forward indexed ref",
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps[1].sequenceId" },
          },
          { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
        ],
      },
      {
        label: "self indexed ref",
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps[0].sequenceId" },
          },
        ],
      },
      {
        label: "unknown named ref",
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps.missing.sequenceId" },
          },
        ],
      },
      {
        label: "unknown shorthand ref",
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$missing.sequenceId" },
          },
        ],
      },
      {
        label: "negative index",
        steps: [
          { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps[-1].sequenceId" },
          },
        ],
      },
      {
        label: "malformed $steps[abc]",
        steps: [
          { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps[abc].sequenceId" },
          },
        ],
      },
      {
        label: "malformed bare $steps[0]",
        steps: [
          { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps[0]" },
          },
        ],
      },
      {
        label: "__proto__ key blocked",
        steps: [
          { id: "s0", method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps[0].__proto__.polluted" },
          },
        ],
      },
      {
        label: "constructor key blocked",
        steps: [
          { id: "s0", method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$steps.s0.constructor.name" },
          },
        ],
      },
      {
        label: "prototype key blocked in shorthand",
        steps: [
          { id: "s0", method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "$s0.prototype.toString" },
          },
        ],
      },
      {
        label: "step reference in action parameter blocked upfront",
        steps: [
          {
            id: "m",
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "remove" },
          },
          {
            method: PREMIERE_METHODS.EDIT_CLIPS,
            params: {
              action: "$m.marker.name",
              target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            },
          },
        ],
      },
    ];

    for (const tc of badRefCases) {
      const seqCountBefore = (env.vmCtx.app as { project: { sequences: { numSequences: number } } })
        .project.sequences.numSequences;
      const res = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.BATCH_EXECUTE,
            params: {
              autoCheckpoint: true,
              steps: tc.steps,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string } };
      expect(res.ok, tc.label).toBe(false);
      expect(res.error?.code, tc.label).toBe("ERR_INVALID_PARAMS");
      // Checkpoint must NOT have been created when upfront validation fails
      const seqCountAfter = (env.vmCtx.app as { project: { sequences: { numSequences: number } } })
        .project.sequences.numSequences;
      expect(seqCountAfter, `${tc.label} must not create checkpoint`).toBe(seqCountBefore);
    }

    // 3. Runtime failure when referenced prior step failed (stopOnError: false) or field path missing
    const runtimeFailRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.BATCH_EXECUTE,
          params: {
            stopOnError: false,
            steps: [
              {
                id: "broken",
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  action: "move",
                  target: { mediaType: "video", trackIndex: 0, clipIndex: 99 },
                  startSec: 1,
                },
              },
              {
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 1, name: "$broken.sequenceId" },
              },
              {
                id: "okstep",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "list" },
              },
              {
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 2, name: "$okstep.nonExistentField" },
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(runtimeFailRaw.ok).toBe(true);
    const runtimeFail = PremiereBatchExecuteResultSchema.parse(runtimeFailRaw.data);
    expect(runtimeFail.ok).toBe(false);
    expect(runtimeFail.completedSteps).toBe(1);
    expect(runtimeFail.receipts[0]?.ok).toBe(false);
    expect(runtimeFail.receipts[1]?.ok).toBe(false);
    expect(runtimeFail.receipts[1]?.errorCode).toBe("ERR_HOST_EXECUTION");
    expect(runtimeFail.receipts[2]?.ok).toBe(true);
    expect(runtimeFail.receipts[3]?.ok).toBe(false);
    expect(runtimeFail.receipts[3]?.errorCode).toBe("ERR_INVALID_PARAMS");
  });

  it("handles premiere.get_edit_context across idle, active playhead window, selected effects cap, and 100-clip truncation", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    // 1. Idle (no active sequence)
    const idleEnv = createMockPremiereVm(bundle, { noActiveSequence: true });
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.isArray;",
        "delete Object.keys;",
      ].join("\n"),
      idleEnv.vmCtx,
    );
    const idleRaw = JSON.parse(
      idleEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_EDIT_CONTEXT,
          params: {},
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(idleRaw.ok).toBe(true);
    const idleCtx = PremiereGetEditContextResultSchema.parse(idleRaw.data);
    expect(idleCtx.liveContext.hasActiveSequence).toBe(false);
    expect(idleCtx.windowStartSec).toBeNull();
    expect(idleCtx.windowEndSec).toBeNull();
    expect(idleCtx.nearbyClips).toEqual([]);
    expect(idleCtx.selectedClipEffects).toEqual([]);
    expect(idleCtx.truncatedClips).toBe(false);
    expect(idleCtx.truncatedEffects).toBe(false);

    // 2. Active sequence: playhead is at 2.5s; ClipA is 2..6 (selected); add nearby audio clip (selected) and far clip (20..25)
    const activeEnv = createMockPremiereVm(bundle, {
      clip0Selected: true,
      extraVideoClips: [
        {
          name: "FarClip.mp4",
          nodeId: "item-far",
          mediaPath: "C:\\media\\FarClip.mp4",
          startSec: 20,
          endSec: 25,
          selected: false,
        },
      ],
      extraAudioClips: [
        {
          name: "VO.wav",
          nodeId: "item-vo",
          mediaPath: "C:\\media\\VO.wav",
          startSec: 1,
          endSec: 4,
          selected: true,
        },
      ],
    });

    // windowSec = 2 -> [0.5, 4.5], maxSelectedInspect = 1 (2 clips selected -> truncatedEffects = true)
    const activeRaw = JSON.parse(
      activeEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_EDIT_CONTEXT,
          params: { windowSec: 2, maxSelectedInspect: 1, includeClipEffects: true },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(activeRaw.ok).toBe(true);
    const activeCtx = PremiereGetEditContextResultSchema.parse(activeRaw.data);
    expect(activeCtx.liveContext.hasActiveSequence).toBe(true);
    expect(activeCtx.windowStartSec).toBeCloseTo(0.5, 4);
    expect(activeCtx.windowEndSec).toBeCloseTo(4.5, 4);
    expect(activeCtx.nearbyClips.map((c) => c.name)).toEqual(["ClipA.mp4", "VO.wav"]);
    expect(activeCtx.truncatedClips).toBe(false);
    expect(activeCtx.selectedClipEffects).toHaveLength(1);
    expect(activeCtx.selectedClipEffects[0]?.clipName).toBe("ClipA.mp4");
    expect(activeCtx.truncatedEffects).toBe(true);

    // includeClipEffects: false skips selectedClipEffects inspection
    const noFxRaw = JSON.parse(
      activeEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_EDIT_CONTEXT,
          params: { windowSec: 2, maxSelectedInspect: 5, includeClipEffects: false },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(noFxRaw.ok).toBe(true);
    const noFxCtx = PremiereGetEditContextResultSchema.parse(noFxRaw.data);
    expect(noFxCtx.selectedClipEffects).toEqual([]);
    expect(noFxCtx.truncatedEffects).toBe(false);

    // 3. Nearby clip cap at 100 clips sets truncatedClips = true
    const manyVideoClips = Array.from({ length: 105 }, (_, idx) => ({
      name: `Extra_${idx}.mp4`,
      nodeId: `item-extra-${idx}`,
      mediaPath: `C:\\media\\Extra_${idx}.mp4`,
      startSec: 2,
      endSec: 3,
      selected: false,
    }));
    const capEnv = createMockPremiereVm(bundle, { extraVideoClips: manyVideoClips });
    const capRaw = JSON.parse(
      capEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_EDIT_CONTEXT,
          params: { windowSec: 5, includeClipEffects: false },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(capRaw.ok).toBe(true);
    const capCtx = PremiereGetEditContextResultSchema.parse(capRaw.data);
    expect(capCtx.nearbyClips).toHaveLength(100);
    expect(capCtx.truncatedClips).toBe(true);
  });

  it("maps addTransition edge to atStart, formats durationSec to frame-grid HH:MM:SS:FF with 1-frame floor, and validates transition edge/duration", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 24 fps exact: 254016000000 / 24 = 10584000000 ticks/frame
    const env24 = createMockPremiereVm(bundle, {
      timebase: "10584000000",
      undoStackIndex: 10,
    });
    vm.runInContext(
      [
        "delete Array.prototype.indexOf;",
        "delete Array.prototype.forEach;",
        "delete Array.prototype.map;",
        "delete Array.prototype.filter;",
        "delete Array.isArray;",
        "delete Object.keys;",
      ].join("\n"),
      env24.vmCtx,
    );

    // 1. Omitted durationSec uses 2-arg call and defaults edge to "start" (atStart = true)
    const defaultRaw = JSON.parse(
      env24.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(defaultRaw.ok).toBe(true);
    const defaultRes = PremiereApplyEffectOrTransitionResultSchema.parse(defaultRaw.data);
    expect(defaultRes.verified).toBe(true);
    expect(defaultRes.commitState).toBe("verified");
    expect(defaultRes.undoStackBefore).toBe(10);
    expect(defaultRes.undoStackAfter).toBe(10);
    expect(env24.qeTransitionCalls[0]).toMatchObject({
      argCount: 2,
      atStart: true,
    });

    // 2. edge: "end" -> atStart: false, tiny durationSec clamps to minimum 1 frame ("00:00:00:01")
    const endRaw = JSON.parse(
      env24.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 0.001,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(endRaw.ok).toBe(true);
    const endRes = PremiereApplyEffectOrTransitionResultSchema.parse(endRaw.data);
    expect(endRes.verified).toBe(true);
    expect(endRes.commitState).toBe("verified");
    expect(env24.qeTransitionCalls[1]).toMatchObject({
      argCount: 3,
      atStart: false,
      durationTimecode: "00:00:00:01",
    });

    // 3. 24 fps 1.5s -> 36 frames -> "00:00:01:12"
    const env24b = createMockPremiereVm(bundle, { timebase: "10584000000" });
    const start15Raw = JSON.parse(
      env24b.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "start",
            durationSec: 1.5,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(start15Raw.ok).toBe(true);
    expect(env24b.qeTransitionCalls[0]).toMatchObject({
      argCount: 3,
      atStart: true,
      durationTimecode: "00:00:01:12",
    });

    // 4. 29.97 fps NTSC 0.5s -> 15 frames -> "00:00:00:15"
    const envNtsc = createMockPremiereVm(bundle, { timebase: "8475667200" });
    const ntscRaw = JSON.parse(
      envNtsc.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 0.5,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(ntscRaw.ok).toBe(true);
    expect(envNtsc.qeTransitionCalls[0]).toMatchObject({
      argCount: 3,
      atStart: false,
      durationTimecode: "00:00:00:15",
    });

    // 5. Invalid edge or non-positive durationSec rejected before QE
    for (const badParams of [
      { edge: "middle", durationSec: 1.0 },
      { edge: "start", durationSec: 0 },
      { edge: "end", durationSec: -0.5 },
    ]) {
      const callsBefore = envNtsc.qeTransitionCalls.length;
      const badRaw = JSON.parse(
        envNtsc.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "transition",
              action: "apply",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: 0,
              name: "Cross Dissolve",
              ...badParams,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string } };
      expect(badRaw.ok).toBe(false);
      expect(badRaw.error?.code).toBe("ERR_INVALID_PARAMS");
      expect(envNtsc.qeTransitionCalls.length).toBe(callsBefore);
    }
  });

  it("rejects occupied cuts and insufficient source handles before calling QE addTransition()", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Existing transition at ClipA start (2.0s, no end property) blocks edge: "start" but allows edge: "end" (6.0s)
    const occStartEnv = createMockPremiereVm(bundle, {
      initialVideoTransitions: [{ name: "Cross Dissolve", startSec: 2.0 }],
    });
    const occStartRaw = JSON.parse(
      occStartEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "start",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(occStartRaw.ok).toBe(false);
    expect(occStartRaw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(occStartRaw.error?.message.toLowerCase()).toContain("occup");
    expect(occStartEnv.qeTransitionCalls).toHaveLength(0);

    const openEndRaw = JSON.parse(
      occStartEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(openEndRaw.ok).toBe(true);
    expect(occStartEnv.qeTransitionCalls).toHaveLength(1);

    // 2. Centered transition straddling cut [5.5, 6.5] blocks ClipA edge: "end" (6.0s) AND ClipB edge: "start" (6.0s)
    const occCenterEnv = createMockPremiereVm(bundle, {
      initialVideoTransitions: [{ name: "Cross Dissolve", startSec: 5.5, endSec: 6.5 }],
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 2,
          outPointSec: 6,
          projectItemOutPointSec: 10,
        },
      ],
    });
    for (const req of [
      { clipIndex: 0, edge: "end" },
      { clipIndex: 1, edge: "start" },
    ]) {
      const blocked = JSON.parse(
        occCenterEnv.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "transition",
              action: "apply",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: req.clipIndex,
              name: "Cross Dissolve",
              edge: req.edge,
              durationSec: 1.0,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(blocked.ok).toBe(false);
      expect(blocked.error?.message.toLowerCase()).toContain("occup");
    }
    expect(occCenterEnv.qeTransitionCalls).toHaveLength(0);

    // 3. Two-sided abutting cut: outgoing ClipA tail handle 0.2s < 0.5s (authoritative item.duration = 5.2s) -> REJECT before QE
    const shortTailEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemDurationSec: 5.2,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.5,
          outPointSec: 5.5,
          projectItemDurationSec: 10,
        },
      ],
    });
    for (const req of [
      { clipIndex: 0, edge: "end" },
      { clipIndex: 1, edge: "start" },
    ]) {
      const shortTailRaw = JSON.parse(
        shortTailEnv.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "transition",
              action: "apply",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: req.clipIndex,
              name: "Cross Dissolve",
              edge: req.edge,
              durationSec: 1.0,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(shortTailRaw.ok).toBe(false);
      expect(shortTailRaw.error?.code).toBe("ERR_INVALID_PARAMS");
      expect(shortTailRaw.error?.message.toLowerCase()).toContain("handle");
    }
    expect(shortTailEnv.qeTransitionCalls).toHaveLength(0);

    // 4. Two-sided abutting cut: incoming ClipB head handle 0.2s < 0.5s -> REJECT before QE
    const shortHeadEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemDurationSec: 8.0,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 0.2,
          outPointSec: 4.2,
          projectItemDurationSec: 8.0,
        },
      ],
    });
    const shortHeadRaw = JSON.parse(
      shortHeadEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(shortHeadRaw.ok).toBe(false);
    expect(shortHeadRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(shortHeadRaw.error?.message.toLowerCase()).toContain("handle");
    expect(shortHeadEnv.qeTransitionCalls).toHaveLength(0);

    // 5. Two-sided abutting cut: exact 0.5s handles on both sides for 1.0s dissolve -> ALLOWED
    const exactEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemDurationSec: 5.5,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 0.5,
          outPointSec: 4.5,
          projectItemDurationSec: 8.0,
        },
      ],
    });
    const exactRaw = JSON.parse(
      exactEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(exactRaw.ok).toBe(true);
    expect(exactEnv.qeTransitionCalls).toHaveLength(1);

    // 6. Missing projectItem.getOutPoint() must NOT false-reject abutting clip when incoming head handle is adequate
    const missingMetaEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.0,
          outPointSec: 5.0,
        },
      ],
    });
    const missingMetaRaw = JSON.parse(
      missingMetaEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(missingMetaRaw.ok).toBe(true);
    expect(missingMetaEnv.qeTransitionCalls).toHaveLength(1);

    // 7. Single-sided fade-in from black (inPoint=0, no preceding clip, 4s clip): 1.0s allowed, 5.0s rejected
    const loneEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 0,
      clip0OutPointSec: 4,
      clip0ProjectItemDurationSec: 4,
    });
    const loneOkRaw = JSON.parse(
      loneEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "start",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(loneOkRaw.ok).toBe(true);
    expect(loneEnv.qeTransitionCalls).toHaveLength(1);

    const loneTooLongRaw = JSON.parse(
      loneEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 5.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(loneTooLongRaw.ok).toBe(false);
    expect(loneTooLongRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(loneEnv.qeTransitionCalls).toHaveLength(1);

    // 8. 3-point edit where getOutPoint(4) === clip.outPoint (5.0s) with longer item.duration (10.0s) -> ALLOWED
    const markEqEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemOutPointSec: 5.0,
      clip0ProjectItemDurationSec: 10.0,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.5,
          outPointSec: 5.5,
          projectItemDurationSec: 10.0,
        },
      ],
    });
    const markEqRaw = JSON.parse(
      markEqEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(markEqRaw.ok).toBe(true);
    expect(markEqEnv.qeTransitionCalls).toHaveLength(1);

    // 9. Zero/cleared Time { seconds: 0, ticks: "0" } from getOutPoint(4) falls back to longer item.duration (10.0s) -> ALLOWED
    const zeroTimeAllowEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemOutPointTime: { seconds: 0, ticks: "0" },
      clip0ProjectItemDurationSec: 10.0,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.5,
          outPointSec: 5.5,
          projectItemDurationSec: 10.0,
        },
      ],
    });
    const zeroTimeAllowRaw = JSON.parse(
      zeroTimeAllowEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(zeroTimeAllowRaw.ok).toBe(true);
    expect(zeroTimeAllowEnv.qeTransitionCalls).toHaveLength(1);

    // 10. Zero/cleared Time { seconds: 0, ticks: "0" } from getOutPoint(4) falls back to short item.duration (5.2s) -> REJECT before QE
    const zeroTimeRejectEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemOutPointTime: { seconds: 0, ticks: "0" },
      clip0ProjectItemDurationSec: 5.2,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.5,
          outPointSec: 5.5,
          projectItemDurationSec: 10.0,
        },
      ],
    });
    const zeroTimeRejectRaw = JSON.parse(
      zeroTimeRejectEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(zeroTimeRejectRaw.ok).toBe(false);
    expect(zeroTimeRejectRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(zeroTimeRejectRaw.error?.message.toLowerCase()).toContain("handle");
    expect(zeroTimeRejectEnv.qeTransitionCalls).toHaveLength(0);

    // 11. Stale getOutPoint(4) mark < clip.outPoint (3.0s < 5.0s) still falls back to short item.duration (5.2s) -> REJECT before QE
    const staleMarkRejectEnv = createMockPremiereVm(bundle, {
      clip0InPointSec: 1.0,
      clip0OutPointSec: 5.0,
      clip0ProjectItemOutPointSec: 3.0,
      clip0ProjectItemDurationSec: 5.2,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-2",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.5,
          outPointSec: 5.5,
          projectItemDurationSec: 10.0,
        },
      ],
    });
    const staleMarkRejectRaw = JSON.parse(
      staleMarkRejectEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
            edge: "end",
            durationSec: 1.0,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(staleMarkRejectRaw.ok).toBe(false);
    expect(staleMarkRejectRaw.error?.code).toBe("ERR_INVALID_PARAMS");
    expect(staleMarkRejectRaw.error?.message.toLowerCase()).toContain("handle");
    expect(staleMarkRejectEnv.qeTransitionCalls).toHaveLength(0);

    // 12. Source Monitor Out marks WITHOUT item.duration (equal 5.0s or trimmed 5.2s) must NOT false-reject
    for (const outMark of [5.0, 5.2]) {
      const markOnlyEnv = createMockPremiereVm(bundle, {
        clip0InPointSec: 1.0,
        clip0OutPointSec: 5.0,
        clip0ProjectItemOutPointSec: outMark,
        extraVideoClips: [
          {
            name: "ClipB.mp4",
            nodeId: "item-2",
            mediaPath: "C:\\media\\ClipB.mp4",
            startSec: 6,
            endSec: 10,
            inPointSec: 1.5,
            outPointSec: 5.5,
          },
        ],
      });
      const markOnlyRaw = JSON.parse(
        markOnlyEnv.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "transition",
              action: "apply",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: 0,
              name: "Cross Dissolve",
              edge: "end",
              durationSec: 1.0,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(markOnlyRaw.ok, `outMark=${outMark} without item.duration must not reject`).toBe(true);
      expect(markOnlyEnv.qeTransitionCalls).toHaveLength(1);
    }
  });

  it("refuses findQeSequence() getActiveSequence() fallback when active.guid mismatches targetId or is missing", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Mismatched active.guid -> ERR_HOST_EXECUTION, zero QE mutations
    const mismatchEnv = createMockPremiereVm(bundle, {
      qeSequenceListMissing: true,
      qeActiveSequenceGuidOverride: "seq-WRONG",
    });
    const mismatchRaw = JSON.parse(
      mismatchEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(mismatchRaw.ok).toBe(false);
    expect(mismatchRaw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(mismatchRaw.error?.message.toLowerCase()).toContain("guid");
    expect(mismatchEnv.qeTransitionCalls).toHaveLength(0);

    // 2. Missing active.guid -> ERR_HOST_EXECUTION, zero QE mutations
    const missingGuidEnv = createMockPremiereVm(bundle, {
      qeSequenceListMissing: true,
      qeActiveSequenceGuidOverride: null,
    });
    const missingGuidRaw = JSON.parse(
      missingGuidEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.RAZOR_TIMELINE,
          params: { timeSec: 3, tracks: [{ mediaType: "video", trackIndex: 0 }] },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(missingGuidRaw.ok).toBe(false);
    expect(missingGuidRaw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(missingGuidEnv.qeRazorCalls).toHaveLength(0);

    // 3. Matching active.guid -> fallback succeeds
    const matchEnv = createMockPremiereVm(bundle, {
      qeSequenceListMissing: true,
      qeActiveSequenceGuidOverride: "seq-1",
    });
    const matchRaw = JSON.parse(
      matchEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.RAZOR_TIMELINE,
          params: { timeSec: 3, tracks: [{ mediaType: "video", trackIndex: 0 }] },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(matchRaw.ok).toBe(true);
    expect(matchEnv.qeRazorCalls).toHaveLength(1);
  });

  it("records undoStackBefore/undoStackAfter and distinguishes verified, not_applied, and committed_unverified across mutations", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // 1. Transition silent no-op without undo push -> not_applied
    const trNotAppliedEnv = createMockPremiereVm(bundle, {
      undoStackIndex: 5,
      qeAddTransitionNoop: true,
      qeAddTransitionPushesUndo: false,
    });
    const trNotAppliedRaw = JSON.parse(
      trNotAppliedEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(trNotAppliedRaw.ok).toBe(true);
    const trNotApplied = PremiereApplyEffectOrTransitionResultSchema.parse(trNotAppliedRaw.data);
    expect(trNotApplied.verified).toBe(false);
    expect(trNotApplied.undoStackBefore).toBe(5);
    expect(trNotApplied.undoStackAfter).toBe(5);
    expect(trNotApplied.commitState).toBe("not_applied");
    expect(trNotApplied.warnings.length).toBeGreaterThanOrEqual(1);

    // 2. Transition silent no-op WITH undo push -> committed_unverified
    const trUnverifiedEnv = createMockPremiereVm(bundle, {
      undoStackIndex: 5,
      qeAddTransitionNoop: true,
      qeAddTransitionPushesUndo: true,
    });
    const trUnverifiedRaw = JSON.parse(
      trUnverifiedEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(trUnverifiedRaw.ok).toBe(true);
    const trUnverified = PremiereApplyEffectOrTransitionResultSchema.parse(trUnverifiedRaw.data);
    expect(trUnverified.verified).toBe(false);
    expect(trUnverified.undoStackBefore).toBe(5);
    expect(trUnverified.undoStackAfter).toBe(6);
    expect(trUnverified.commitState).toBe("committed_unverified");

    // 3. edit_clips remove silent no-op without undo push -> not_applied
    const rmNoopEnv = createMockPremiereVm(bundle, {
      undoStackIndex: 4,
      domClipRemoveNoop: true,
      domClipRemovePushesUndo: false,
    });
    const rmNoopRaw = JSON.parse(
      rmNoopEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmNoopRaw.ok).toBe(true);
    const rmNoop = PremiereEditClipsResultSchema.parse(rmNoopRaw.data);
    expect(rmNoop.verified).toBe(false);
    expect(rmNoop.undoStackBefore).toBe(4);
    expect(rmNoop.undoStackAfter).toBe(4);
    expect(rmNoop.commitState).toBe("not_applied");

    // 4. edit_clips remove silent no-op WITH undo push -> committed_unverified
    const rmUnverifiedEnv = createMockPremiereVm(bundle, {
      undoStackIndex: 4,
      domClipRemoveNoop: true,
      domClipRemovePushesUndo: true,
    });
    const rmUnverifiedRaw = JSON.parse(
      rmUnverifiedEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmUnverifiedRaw.ok).toBe(true);
    const rmUnverified = PremiereEditClipsResultSchema.parse(rmUnverifiedRaw.data);
    expect(rmUnverified.verified).toBe(false);
    expect(rmUnverified.undoStackBefore).toBe(4);
    expect(rmUnverified.undoStackAfter).toBe(5);
    expect(rmUnverified.commitState).toBe("committed_unverified");

    // 5. Verified edit_clips move, manage_tracks add, place_clips overwrite all emit undoStackBefore/After + commitState: "verified"
    const okEnv = createMockPremiereVm(bundle, {
      undoStackIndex: 8,
      domClipWritePushesUndo: true,
    });
    const moveRaw = JSON.parse(
      okEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "move",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            startSec: 4,
            endSec: 8,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    const moveRes = PremiereEditClipsResultSchema.parse(moveRaw.data);
    expect(moveRes.verified).toBe(true);
    expect(moveRes.undoStackBefore).toBe(8);
    expect(moveRes.undoStackAfter).toBe(9);
    expect(moveRes.commitState).toBe("verified");

    const trkRaw = JSON.parse(
      okEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.MANAGE_TRACKS,
          params: { sequenceId: "seq-1", action: "add", mediaType: "video", count: 1 },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    const trkRes = PremiereManageTracksResultSchema.parse(trkRaw.data);
    expect(trkRes.undoStackBefore).toBe(9);
    expect(trkRes.undoStackAfter).toBe(9);
    expect(trkRes.commitState).toBe("verified");

    const placeRaw = JSON.parse(
      okEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.PLACE_CLIPS,
          params: {
            sequenceId: "seq-1",
            mode: "overwrite",
            items: [
              {
                projectItemNodeId: "item-1",
                trackIndex: 0,
                mediaType: "video",
                timeSec: 12,
                linkAudio: true,
              },
            ],
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    const placeRes = PremierePlaceClipsResultSchema.parse(placeRaw.data);
    expect(placeRes.undoStackBefore).toBe(9);
    expect(placeRes.undoStackAfter).toBe(9);
    expect(placeRes.commitState).toBe("verified");

    // 6. Unavailable undoStackIndex omits undoStackBefore/undoStackAfter cleanly
    const noUndoEnv = createMockPremiereVm(bundle, {
      omitQeUndoStackIndex: true,
      qeAddTransitionNoop: true,
    });
    const noUndoRaw = JSON.parse(
      noUndoEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          params: {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    const noUndoRes = PremiereApplyEffectOrTransitionResultSchema.parse(noUndoRaw.data);
    expect(noUndoRes.undoStackBefore).toBeUndefined();
    expect(noUndoRes.undoStackAfter).toBeUndefined();
    expect(noUndoRes.commitState).toBe("not_applied");
  });

  it("closes downstream gaps and preserves in/out/duration on Premiere 26.x silent ripple no-op (single track)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      undoStackIndex: 10,
      domClipRemoveRipples: false,
      domClipRemovePushesUndo: true,
      domClipWriteMutatesInOut: true,
      audioTrackLocked: true, // unrelated locked audio track must NOT block alignToVideo: false
      initialVideoTransitions: [{ name: "Dip to Black", startSec: 0.0, endSec: 0.5 }],
      extraVideoClips: [
        {
          name: "Intro.mp4",
          nodeId: "item-intro",
          mediaPath: "C:\\media\\Intro.mp4",
          startSec: 0,
          endSec: 2,
          inPointSec: 0,
          outPointSec: 2,
        },
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 1.25,
          outPointSec: 5.25,
        },
        {
          name: "ClipC.mp4",
          nodeId: "item-c",
          mediaPath: "C:\\media\\ClipC.mp4",
          startSec: 12, // intentional 2s editorial gap after ClipB
          endSec: 15,
          inPointSec: 2.0,
          outPointSec: 5.0,
        },
      ],
      extraAudioClips: [
        {
          name: "BedMusic.wav",
          nodeId: "item-music",
          mediaPath: "C:\\media\\BedMusic.wav",
          startSec: 0,
          endSec: 16,
        },
      ],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 }, // ClipA [2, 6]
            ripple: true,
            alignToVideo: false,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(true);
    expect(rmRes.commitState).toBe("verified");
    expect(rmRes.undoStackBefore).toBe(10);
    expect(rmRes.undoStackAfter).toBeGreaterThanOrEqual(11);
    expect(rmRes.warnings.join(" ").toLowerCase()).toContain("explicit shift");

    // Must shift in ascending start order, writing start BEFORE end when moving earlier
    expect(env.writeOrder).toEqual(["start:2.000", "end:6.000", "start:8.000", "end:11.000"]);

    const tlRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.GET_TIMELINE_STATE,
          params: { includeMarkers: false, includeEffects: false },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    const tl = PremiereGetTimelineStateResultSchema.parse(tlRaw.data);
    const vClips = tl.videoTracks[0]!.clips;
    expect(vClips).toHaveLength(3);
    const byName = new Map(vClips.map((c) => [c.name, c]));
    expect(byName.get("Intro.mp4")?.startSec).toBeCloseTo(0, 3);
    expect(byName.get("Intro.mp4")?.endSec).toBeCloseTo(2, 3);
    expect(byName.get("ClipB.mp4")?.startSec).toBeCloseTo(2, 3);
    expect(byName.get("ClipB.mp4")?.endSec).toBeCloseTo(6, 3);
    expect(byName.get("ClipB.mp4")?.inPointSec).toBeCloseTo(1.25, 3);
    expect(byName.get("ClipB.mp4")?.outPointSec).toBeCloseTo(5.25, 3);
    expect(byName.get("ClipC.mp4")?.startSec).toBeCloseTo(8, 3);
    expect(byName.get("ClipC.mp4")?.endSec).toBeCloseTo(11, 3);
    expect(byName.get("ClipC.mp4")?.inPointSec).toBeCloseTo(2.0, 3);
    expect(byName.get("ClipC.mp4")?.outPointSec).toBeCloseTo(5.0, 3);
    // Unrelated audio track untouched
    expect(tl.audioTracks[0]!.clips).toHaveLength(1);
    expect(tl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(0, 3);
    expect(tl.audioTracks[0]!.clips[0]!.endSec).toBeCloseTo(16, 3);
  });

  it("ripple-deletes linked audio/video partners and shifts aligned tracks when alignToVideo is true", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");

    // Case A: heuristic nodeId + span matching without getLinkedItems()
    const heurEnv = createMockPremiereVm(bundle, {
      domClipRemoveRipples: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 0.5,
          outPointSec: 4.5,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
          inPointSec: 1.5,
          outPointSec: 5.5,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 0.5,
          outPointSec: 4.5,
        },
      ],
    });

    const heurRaw = JSON.parse(
      heurEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(heurRaw.ok).toBe(true);
    const heurRes = PremiereEditClipsResultSchema.parse(heurRaw.data);
    expect(heurRes.verified).toBe(true);
    expect(heurRes.commitState).toBe("verified");

    const heurTl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          heurEnv.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(heurTl.videoTracks[0]!.clips).toHaveLength(1);
    expect(heurTl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(heurTl.videoTracks[0]!.clips[0]!.endSec).toBeCloseTo(6, 3);
    expect(heurTl.audioTracks[0]!.clips).toHaveLength(1);
    expect(heurTl.audioTracks[0]!.clips[0]!.name).toBe("ClipB.wav");
    expect(heurTl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(heurTl.audioTracks[0]!.clips[0]!.endSec).toBeCloseTo(6, 3);
    expect(heurTl.audioTracks[0]!.clips[0]!.inPointSec).toBeCloseTo(0.5, 3);
    expect(heurTl.audioTracks[0]!.clips[0]!.outPointSec).toBeCloseTo(4.5, 3);

    // Case B: explicit getLinkedItems() with distinct nodeIds (deleting audio removes linked video too)
    const linkedEnv = createMockPremiereVm(bundle, {
      domClipRemoveRipples: false,
      linkClip0ToAudio0: true,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 9,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA_ExtMic.wav",
          nodeId: "item-ext-mic",
          mediaPath: "C:\\media\\ClipA_ExtMic.wav",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB_ExtMic.wav",
          nodeId: "item-ext-mic-b",
          mediaPath: "C:\\media\\ClipB_ExtMic.wav",
          startSec: 6,
          endSec: 9,
        },
      ],
    });

    const linkedRaw = JSON.parse(
      linkedEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "audio", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(linkedRaw.ok).toBe(true);
    const linkedRes = PremiereEditClipsResultSchema.parse(linkedRaw.data);
    expect(linkedRes.verified).toBe(true);
    const linkedTl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          linkedEnv.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(linkedTl.videoTracks[0]!.clips).toHaveLength(1);
    expect(linkedTl.videoTracks[0]!.clips[0]!.name).toBe("ClipB.mp4");
    expect(linkedTl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(linkedTl.videoTracks[0]!.clips[0]!.endSec).toBeCloseTo(5, 3);
    expect(linkedTl.audioTracks[0]!.clips).toHaveLength(1);
    expect(linkedTl.audioTracks[0]!.clips[0]!.name).toBe("ClipB_ExtMic.wav");
    expect(linkedTl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(linkedTl.audioTracks[0]!.clips[0]!.endSec).toBeCloseTo(5, 3);
  });

  it("does not double-shift when Premiere natively ripples downstream clips", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      domClipRemoveRipples: true,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
          inPointSec: 0.5,
          outPointSec: 4.5,
        },
        {
          name: "ClipC.mp4",
          nodeId: "item-c",
          mediaPath: "C:\\media\\ClipC.mp4",
          startSec: 10,
          endSec: 14,
          inPointSec: 1.0,
          outPointSec: 5.0,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(true);
    expect(rmRes.commitState).toBe("verified");
    expect(env.writeOrder).toEqual([]);
    expect(rmRes.warnings).toEqual([]);

    const tl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          env.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(tl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(tl.videoTracks[0]!.clips[0]!.endSec).toBeCloseTo(6, 3);
    expect(tl.videoTracks[0]!.clips[1]!.startSec).toBeCloseTo(6, 3);
    expect(tl.videoTracks[0]!.clips[1]!.endSec).toBeCloseTo(10, 3);
    expect(tl.audioTracks[0]!.clips).toHaveLength(1);
    expect(tl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(tl.audioTracks[0]!.clips[0]!.endSec).toBeCloseTo(6, 3);
  });

  it("refuses ripple delete with zero mutation when tracks are locked, clips straddle, or transitions would be corrupted", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const cases: Array<{
      label: string;
      envOpts: Parameters<typeof createMockPremiereVm>[1];
      alignToVideo: boolean;
      expectedErrSubstring: string;
    }> = [
      {
        label: "locked target track",
        envOpts: { videoTrackLocked: true },
        alignToVideo: false,
        expectedErrSubstring: "locked",
      },
      {
        label: "locked aligned audio track",
        envOpts: {
          audioTrackLocked: true,
          extraVideoClips: [
            {
              name: "ClipB.mp4",
              nodeId: "item-b",
              mediaPath: "C:\\media\\ClipB.mp4",
              startSec: 6,
              endSec: 9,
            },
          ],
        },
        alignToVideo: true,
        expectedErrSubstring: "locked",
      },
      {
        label: "straddling clip spanning cut window on aligned track",
        envOpts: {
          extraAudioClips: [
            {
              name: "Music.wav",
              nodeId: "item-music",
              mediaPath: "C:\\media\\Music.wav",
              startSec: 0,
              endSec: 12,
            },
          ],
        },
        alignToVideo: true,
        expectedErrSubstring: "straddl",
      },
      {
        label: "clip straddling deleteEnd boundary on aligned track",
        envOpts: {
          extraAudioClips: [
            {
              name: "JCut.wav",
              nodeId: "item-jcut",
              mediaPath: "C:\\media\\JCut.wav",
              startSec: 5,
              endSec: 9,
            },
          ],
        },
        alignToVideo: true,
        expectedErrSubstring: "straddl",
      },
      {
        label: "unlinked audio clip with same span but distinct nodeId",
        envOpts: {
          extraAudioClips: [
            {
              name: "SFX.wav",
              nodeId: "item-sfx",
              mediaPath: "C:\\media\\SFX.wav",
              startSec: 2,
              endSec: 6,
            },
          ],
        },
        alignToVideo: true,
        expectedErrSubstring: "overlap",
      },
      {
        label: "transition straddling deleteStart",
        envOpts: {
          initialVideoTransitions: [{ name: "Cross Dissolve", startSec: 1.5, endSec: 2.5 }],
        },
        alignToVideo: false,
        expectedErrSubstring: "transition",
      },
      {
        label: "transition straddling deleteEnd",
        envOpts: {
          initialVideoTransitions: [{ name: "Cross Dissolve", startSec: 5.5, endSec: 6.5 }],
        },
        alignToVideo: false,
        expectedErrSubstring: "transition",
      },
      {
        label: "point transition at deleteEnd boundary",
        envOpts: {
          initialVideoTransitions: [{ name: "Dip to Black", startSec: 6.0 }],
        },
        alignToVideo: false,
        expectedErrSubstring: "transition",
      },
      {
        label: "downstream transition between shifted clips",
        envOpts: {
          extraVideoClips: [
            {
              name: "ClipB.mp4",
              nodeId: "item-b",
              mediaPath: "C:\\media\\ClipB.mp4",
              startSec: 6,
              endSec: 10,
            },
            {
              name: "ClipC.mp4",
              nodeId: "item-c",
              mediaPath: "C:\\media\\ClipC.mp4",
              startSec: 10,
              endSec: 14,
            },
          ],
          initialVideoTransitions: [{ name: "Cross Dissolve", startSec: 9.5, endSec: 10.5 }],
        },
        alignToVideo: false,
        expectedErrSubstring: "transition",
      },
      {
        label: "linked partner clip with mismatched J/L-cut span",
        envOpts: {
          linkClip0ToAudio0: true,
          extraAudioClips: [
            {
              name: "ClipA_LCut.wav",
              nodeId: "item-1",
              mediaPath: "C:\\media\\ClipA.mp4",
              startSec: 1,
              endSec: 6,
            },
          ],
        },
        alignToVideo: true,
        expectedErrSubstring: "linked",
      },
    ];

    for (const tc of cases) {
      const env = createMockPremiereVm(bundle, tc.envOpts);
      const raw = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.EDIT_CLIPS,
            params: {
              action: "remove",
              target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
              ripple: true,
              alignToVideo: tc.alignToVideo,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(raw.ok, `expected refusal for ${tc.label}`).toBe(false);
      expect(raw.error?.code, `expected ERR_HOST_EXECUTION for ${tc.label}`).toBe(
        "ERR_HOST_EXECUTION",
      );
      expect(raw.error?.message.toLowerCase(), `unexpected message for ${tc.label}`).toContain(
        tc.expectedErrSubstring,
      );
      // Zero mutation: writeOrder must be empty and ClipA must still exist on V1
      expect(env.writeOrder, `expected zero clip writes for ${tc.label}`).toEqual([]);
      const tl = PremiereGetTimelineStateResultSchema.parse(
        (
          JSON.parse(
            env.dispatch(
              JSON.stringify({
                method: PREMIERE_METHODS.GET_TIMELINE_STATE,
                params: { includeMarkers: false, includeEffects: false },
              }),
            ),
          ) as { ok: boolean; data: unknown }
        ).data,
      );
      expect(tl.videoTracks[0]!.clips[0]!.name, `ClipA must remain for ${tc.label}`).toBe(
        "ClipA.mp4",
      );
    }
  });

  it("keeps standard non-ripple remove behavior when ripple is false even if another track is locked", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      audioTrackLocked: true,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      initialVideoTransitions: [{ name: "Cross Dissolve", startSec: 5.5, endSec: 6.5 }],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: false,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(true);
    expect(rmRes.commitState).toBe("verified");
    expect(env.writeOrder).toEqual([]);

    const tl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          env.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(tl.videoTracks[0]!.clips).toHaveLength(1);
    expect(tl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(6, 3);
  });

  it("aborts shifting all aligned tracks when linked partner removal silently fails (preserving A/V sync)", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      domClipRemoveRipples: false,
      domAudioRemoveNoop: true,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(false);
    expect(rmRes.warnings.join(" ").toLowerCase()).toContain("avoiding overwrite and a/v desync");
    expect(env.writeOrder).toEqual([]);

    const tl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          env.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    // Video track removed ClipA but kept ClipB at [6, 10] in sync with Audio 1
    expect(tl.videoTracks[0]!.clips).toHaveLength(1);
    expect(tl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(6, 3);
    // Audio track kept both ClipA.wav and ClipB.wav in place (no overwrite, no desync)
    expect(tl.audioTracks[0]!.clips).toHaveLength(2);
    expect(tl.audioTracks[0]!.clips[0]!.name).toBe("ClipA.wav");
    expect(tl.audioTracks[0]!.clips[1]!.startSec).toBeCloseTo(6, 3);
  });

  it("matches target and linked clips even when ExtendScript returns fresh JS wrapper instances per access", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      freshClipWrappers: true,
      linkClip0ToAudio0: true,
      domClipRemoveRipples: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 9,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA_ExtMic.wav",
          nodeId: "item-ext-mic",
          mediaPath: "C:\\media\\ClipA_ExtMic.wav",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB_ExtMic.wav",
          nodeId: "item-ext-mic-b",
          mediaPath: "C:\\media\\ClipB_ExtMic.wav",
          startSec: 6,
          endSec: 9,
        },
      ],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(true);
    expect(rmRes.commitState).toBe("verified");

    const tl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          env.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(tl.videoTracks[0]!.clips).toHaveLength(1);
    expect(tl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(tl.videoTracks[0]!.clips[0]!.endSec).toBeCloseTo(5, 3);
    expect(tl.audioTracks[0]!.clips).toHaveLength(1);
    expect(tl.audioTracks[0]!.clips[0]!.name).toBe("ClipB_ExtMic.wav");
    expect(tl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(tl.audioTracks[0]!.clips[0]!.endSec).toBeCloseTo(5, 3);
  });

  it("does not fall back to nodeId+span heuristic when getLinkedItems() explicitly returns empty or self-only", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    for (const variant of [
      { label: "empty getLinkedItems()", opts: { unlinkedClip0EmptyLinked: true } },
      { label: "self-only getLinkedItems()", opts: { unlinkedClip0SelfOnlyLinked: true } },
      {
        label: "self-only getLinkedItems() with freshClipWrappers",
        opts: { unlinkedClip0SelfOnlyLinked: true, freshClipWrappers: true },
      },
      {
        label: "self-only getLinkedItems() with freshClipWrappers and unlinked V2 duplicate",
        opts: {
          unlinkedClip0SelfOnlyLinked: true,
          freshClipWrappers: true,
          extraVideoTracks: [
            {
              name: "Video 2",
              clips: [
                {
                  name: "UnlinkedV2.mp4",
                  nodeId: "item-1",
                  mediaPath: "C:\\media\\ClipA.mp4",
                  startSec: 2,
                  endSec: 6,
                },
              ],
            },
          ],
        },
      },
    ]) {
      const env = createMockPremiereVm(bundle, {
        ...variant.opts,
        extraAudioClips: [
          {
            name: "UnlinkedClipA.wav",
            nodeId: "item-1", // same nodeId and exact [2, 6] span, but explicitly unlinked
            mediaPath: "C:\\media\\ClipA.mp4",
            startSec: 2,
            endSec: 6,
          },
        ],
      });

      const raw = JSON.parse(
        env.dispatch(
          JSON.stringify({
            method: PREMIERE_METHODS.EDIT_CLIPS,
            params: {
              action: "remove",
              target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
              ripple: true,
              alignToVideo: true,
            },
          }),
        ),
      ) as { ok: boolean; error?: { code: string; message: string } };
      expect(raw.ok, `expected refusal for ${variant.label}`).toBe(false);
      expect(raw.error?.code, `expected ERR_HOST_EXECUTION for ${variant.label}`).toBe(
        "ERR_HOST_EXECUTION",
      );
      expect(raw.error?.message.toLowerCase()).toContain("overlap");
      expect(env.writeOrder).toEqual([]);

      const tl = PremiereGetTimelineStateResultSchema.parse(
        (
          JSON.parse(
            env.dispatch(
              JSON.stringify({
                method: PREMIERE_METHODS.GET_TIMELINE_STATE,
                params: { includeMarkers: false, includeEffects: false },
              }),
            ),
          ) as { ok: boolean; data: unknown }
        ).data,
      );
      expect(tl.videoTracks[0]!.clips).toHaveLength(1);
      expect(tl.audioTracks[0]!.clips).toHaveLength(1);
      if (tl.videoTracks[1]) {
        expect(tl.videoTracks[1].clips).toHaveLength(1);
      }
    }

    // Fresh wrappers MUST still keep a genuine linked audio partner sharing the same projectItem.nodeId
    const sameNodeEnv = createMockPremiereVm(bundle, {
      freshClipWrappers: true,
      linkClip0ToAudio0: true,
      domClipRemoveRipples: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1", // same projectItem.nodeId and [2, 6] span as ClipA.mp4
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
    });
    const sameNodeRaw = JSON.parse(
      sameNodeEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(sameNodeRaw.ok).toBe(true);
    const sameNodeRes = PremiereEditClipsResultSchema.parse(sameNodeRaw.data);
    expect(sameNodeRes.verified).toBe(true);
    const sameNodeTl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          sameNodeEnv.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(sameNodeTl.videoTracks[0]!.clips).toHaveLength(1);
    expect(sameNodeTl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(sameNodeTl.audioTracks[0]!.clips).toHaveLength(1);
    expect(sameNodeTl.audioTracks[0]!.clips[0]!.name).toBe("ClipB.wav");
    expect(sameNodeTl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
  });

  it("keeps linked partners with distinct TrackItem.nodeId when listed before targetClip in getLinkedItems()", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const makeFresh = (obj: Record<string, unknown>) =>
      new Proxy(obj, {
        get(t, p, r) {
          return Reflect.get(t, p, r);
        },
        set(t, p, v, r) {
          return Reflect.set(t, p, v, r);
        },
      });
    const makeCol = (items: Array<Record<string, unknown>>) =>
      new Proxy(items, {
        get(t, p) {
          if (p === "numItems") return t.length;
          return Reflect.get(t, p);
        },
      });

    // Case 1: dual-mono linked audio V1 + A1 + A2 sharing projectItem.nodeId="item-1" at [2, 6];
    // delete A2 while getLinkedItems() returns fresh wrappers [v0, a1, a2] (partner a1 before target a2).
    const dualMonoEnv = createMockPremiereVm(bundle, {
      domClipRemoveRipples: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA_Ch1.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB_Ch1.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioTracks: [
        {
          name: "Audio 2",
          clips: [
            {
              name: "ClipA_Ch2.wav",
              nodeId: "item-1",
              mediaPath: "C:\\media\\ClipA.mp4",
              startSec: 2,
              endSec: 6,
            },
            {
              name: "ClipB_Ch2.wav",
              nodeId: "item-b",
              mediaPath: "C:\\media\\ClipB.mp4",
              startSec: 6,
              endSec: 10,
            },
          ],
        },
      ],
    });
    const dualSeq = (
      dualMonoEnv.vmCtx.app as {
        project: {
          activeSequence: {
            videoTracks: Record<number, { clips: Record<number, Record<string, unknown>> }>;
            audioTracks: Record<number, { clips: Record<number, Record<string, unknown>> }>;
          };
        };
      }
    ).project.activeSequence;
    const dmV0 = dualSeq.videoTracks[0]!.clips[0]!;
    const dmA1 = dualSeq.audioTracks[0]!.clips[0]!;
    const dmA2 = dualSeq.audioTracks[1]!.clips[0]!;
    dmV0.nodeId = "ti-v0";
    dmV0.mediaType = "Video";
    dmA1.nodeId = "ti-a1";
    dmA1.mediaType = "Audio";
    dmA2.nodeId = "ti-a2";
    dmA2.mediaType = "Audio";
    dmA2.getLinkedItems = () => makeCol([makeFresh(dmV0), makeFresh(dmA1), makeFresh(dmA2)]);

    const dmRaw = JSON.parse(
      dualMonoEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(dmRaw.ok).toBe(true);
    const dmRes = PremiereEditClipsResultSchema.parse(dmRaw.data);
    expect(dmRes.verified).toBe(true);

    const dmTl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          dualMonoEnv.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(dmTl.videoTracks[0]!.clips).toHaveLength(1);
    expect(dmTl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(dmTl.audioTracks[0]!.clips).toHaveLength(1);
    expect(dmTl.audioTracks[0]!.clips[0]!.name).toBe("ClipB_Ch1.wav");
    expect(dmTl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(dmTl.audioTracks[1]!.clips).toHaveLength(1);
    expect(dmTl.audioTracks[1]!.clips[0]!.name).toBe("ClipB_Ch2.wav");
    expect(dmTl.audioTracks[1]!.clips[0]!.startSec).toBeCloseTo(2, 3);

    // Case 2: distinct TrackItem.nodeIds with TrackItem.mediaType omitted and [a0, v0] order
    const omitMediaEnv = createMockPremiereVm(bundle, {
      domClipRemoveRipples: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
    });
    const omitSeq = (
      omitMediaEnv.vmCtx.app as {
        project: {
          activeSequence: {
            videoTracks: Record<number, { clips: Record<number, Record<string, unknown>> }>;
            audioTracks: Record<number, { clips: Record<number, Record<string, unknown>> }>;
          };
        };
      }
    ).project.activeSequence;
    const omV0 = omitSeq.videoTracks[0]!.clips[0]!;
    const omA0 = omitSeq.audioTracks[0]!.clips[0]!;
    omV0.nodeId = "ti-v0";
    omA0.nodeId = "ti-a0";
    omV0.getLinkedItems = () => makeCol([makeFresh(omA0), makeFresh(omV0)]);

    const omRaw = JSON.parse(
      omitMediaEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(omRaw.ok).toBe(true);
    const omRes = PremiereEditClipsResultSchema.parse(omRaw.data);
    expect(omRes.verified).toBe(true);

    const omTl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          omitMediaEnv.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(omTl.videoTracks[0]!.clips).toHaveLength(1);
    expect(omTl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(omTl.audioTracks[0]!.clips).toHaveLength(1);
    expect(omTl.audioTracks[0]!.clips[0]!.name).toBe("ClipB.wav");
    expect(omTl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
  });

  it("leaves linked partner and downstream clips untouched when target clip.remove(true) is a silent no-op", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      undoStackIndex: 7,
      domClipRemoveNoop: true,
      domClipRemovePushesUndo: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(false);
    expect(rmRes.undoStackBefore).toBe(7);
    expect(rmRes.undoStackAfter).toBe(7);
    expect(rmRes.commitState).toBe("not_applied");
    expect(env.writeOrder).toEqual([]);

    const tl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          env.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(tl.videoTracks[0]!.clips).toHaveLength(2);
    expect(tl.videoTracks[0]!.clips[0]!.name).toBe("ClipA.mp4");
    expect(tl.videoTracks[0]!.clips[1]!.startSec).toBeCloseTo(6, 3);
    expect(tl.audioTracks[0]!.clips).toHaveLength(2);
    expect(tl.audioTracks[0]!.clips[0]!.name).toBe("ClipA.wav");
    expect(tl.audioTracks[0]!.clips[1]!.startSec).toBeCloseTo(6, 3);
  });

  it("shifts all participating V2/A2 tracks together and refuses when secondary track is locked", async () => {
    const bundle = await fs.readFile(hostBundlePath, "utf8");
    const env = createMockPremiereVm(bundle, {
      domClipRemoveRipples: false,
      extraVideoClips: [
        {
          name: "ClipB.mp4",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraAudioClips: [
        {
          name: "ClipA.wav",
          nodeId: "item-1",
          mediaPath: "C:\\media\\ClipA.mp4",
          startSec: 2,
          endSec: 6,
        },
        {
          name: "ClipB.wav",
          nodeId: "item-b",
          mediaPath: "C:\\media\\ClipB.mp4",
          startSec: 6,
          endSec: 10,
        },
      ],
      extraVideoTracks: [
        {
          name: "Video 2",
          clips: [
            {
              name: "Logo.png",
              nodeId: "item-logo",
              mediaPath: "C:\\media\\Logo.png",
              startSec: 0,
              endSec: 2,
            },
            {
              name: "LowerThird.png",
              nodeId: "item-lt",
              mediaPath: "C:\\media\\LowerThird.png",
              startSec: 6,
              endSec: 9,
            },
          ],
        },
      ],
      extraAudioTracks: [
        {
          name: "Audio 2",
          clips: [
            {
              name: "ClipA_Ch2.wav",
              nodeId: "item-1",
              mediaPath: "C:\\media\\ClipA.mp4",
              startSec: 2,
              endSec: 6,
            },
            {
              name: "VO_Late.wav",
              nodeId: "item-vo",
              mediaPath: "C:\\media\\VO_Late.wav",
              startSec: 7,
              endSec: 11,
            },
          ],
        },
      ],
    });

    const rmRaw = JSON.parse(
      env.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; data: unknown };
    expect(rmRaw.ok).toBe(true);
    const rmRes = PremiereEditClipsResultSchema.parse(rmRaw.data);
    expect(rmRes.verified).toBe(true);
    expect(rmRes.commitState).toBe("verified");

    const tl = PremiereGetTimelineStateResultSchema.parse(
      (
        JSON.parse(
          env.dispatch(
            JSON.stringify({
              method: PREMIERE_METHODS.GET_TIMELINE_STATE,
              params: { includeMarkers: false, includeEffects: false },
            }),
          ),
        ) as { ok: boolean; data: unknown }
      ).data,
    );
    expect(tl.videoTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(tl.videoTracks[1]!.clips).toHaveLength(2);
    expect(tl.videoTracks[1]!.clips[0]!.startSec).toBeCloseTo(0, 3);
    expect(tl.videoTracks[1]!.clips[1]!.startSec).toBeCloseTo(2, 3);
    expect(tl.videoTracks[1]!.clips[1]!.endSec).toBeCloseTo(5, 3);
    expect(tl.audioTracks[0]!.clips[0]!.startSec).toBeCloseTo(2, 3);
    expect(tl.audioTracks[1]!.clips).toHaveLength(1);
    expect(tl.audioTracks[1]!.clips[0]!.name).toBe("VO_Late.wav");
    expect(tl.audioTracks[1]!.clips[0]!.startSec).toBeCloseTo(3, 3);
    expect(tl.audioTracks[1]!.clips[0]!.endSec).toBeCloseTo(7, 3);

    // Locked V2 must refuse alignToVideo: true with zero mutation
    const lockedEnv = createMockPremiereVm(bundle, {
      extraVideoTracks: [{ name: "Video 2", locked: true }],
    });
    const lockedRaw = JSON.parse(
      lockedEnv.dispatch(
        JSON.stringify({
          method: PREMIERE_METHODS.EDIT_CLIPS,
          params: {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            ripple: true,
            alignToVideo: true,
          },
        }),
      ),
    ) as { ok: boolean; error?: { code: string; message: string } };
    expect(lockedRaw.ok).toBe(false);
    expect(lockedRaw.error?.code).toBe("ERR_HOST_EXECUTION");
    expect(lockedRaw.error?.message.toLowerCase()).toContain("locked");
    expect(lockedEnv.writeOrder).toEqual([]);
  });
});

describe("PremiereCepHostAdapter", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [hostBuildScript], { cwd: pluginRoot, stdio: "pipe" });
  });

  it("classifies authoritative permission tiers (read vs mutate vs destructive) and enforces them", async () => {
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.HEALTH_CHECK)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.GET_PROJECT_STATE)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.GET_TIMELINE_STATE)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.CAPTURE_FRAME)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.MANAGE_MARKERS, { action: "list" })).toBe(
      "read",
    );
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.MANAGE_MARKERS, { action: "add" })).toBe(
      "mutate",
    );
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.MANAGE_TRACKS, { action: "add" })).toBe(
      "mutate",
    );
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.MANAGE_TRACKS, { action: "delete" })).toBe(
      "destructive",
    );
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.EDIT_CLIPS, { action: "move" })).toBe(
      "mutate",
    );
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.EDIT_CLIPS, { action: "remove" })).toBe(
      "destructive",
    );
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.CHECKPOINT_SEQUENCE, { action: "create" }),
    ).toBe("mutate");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.CHECKPOINT_SEQUENCE, { action: "undo" }),
    ).toBe("destructive");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION)).toBe("mutate");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, { action: "apply" }),
    ).toBe("mutate");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, { action: "set" }),
    ).toBe("mutate");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, { action: "remove" }),
    ).toBe("destructive");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.LIST_INSTALLED_ASSETS)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.GET_LIVE_CONTEXT)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.GET_EDIT_CONTEXT)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.INSPECT_CLIP_EFFECTS)).toBe("read");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.PLACE_MOGRT)).toBe("mutate");

    // Batch tier elevation (Review Focus #4b)
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
        steps: [
          { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "add", timeSec: 1 } },
          { method: PREMIERE_METHODS.RAZOR_TIMELINE, params: { timeSec: 2 } },
        ],
      }),
    ).toBe("mutate");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
        steps: [
          { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } },
          {
            method: PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
            params: { action: "undo", steps: 1, expectedUndoStackIndex: 4 },
          },
        ],
      }),
    ).toBe("destructive");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
        steps: [
          {
            method: PREMIERE_METHODS.EDIT_CLIPS,
            params: {
              action: "remove",
              target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            },
          },
        ],
      }),
    ).toBe("destructive");
    expect(
      resolvePremiereMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_TRACKS,
            params: { action: "delete", mediaType: "video", trackIndex: 1 },
          },
        ],
      }),
    ).toBe("destructive");

    // Fail closed to destructive when action uses step-reference indirection ($...)
    for (const method of [
      PREMIERE_METHODS.EDIT_CLIPS,
      PREMIERE_METHODS.MANAGE_TRACKS,
      PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
    ]) {
      expect(resolvePremiereMethodTier(method, { action: "$m.marker.name" })).toBe("destructive");
      expect(
        resolvePremiereMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
          steps: [{ method, params: { action: "$m.marker.name" } }],
        }),
      ).toBe("destructive");
    }
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.EDIT_CLIPS)).toBe("mutate");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.MANAGE_TRACKS)).toBe("mutate");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.CHECKPOINT_SEQUENCE)).toBe("mutate");
    expect(resolvePremiereMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION)).toBe("mutate");

    const evalScript = vi.fn();
    const adapter = new PremiereCepHostAdapter({ evalScript });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.BATCH_EXECUTE,
        {
          steps: [
            { method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "add", timeSec: 1 } },
            {
              method: PREMIERE_METHODS.EDIT_CLIPS,
              params: {
                action: "remove",
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
              },
            },
          ],
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: PREMIERE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
        },
        destructiveCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.MANAGE_TRACKS,
        { action: "delete", mediaType: "video", trackIndex: 0 },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    expect(evalScript).not.toHaveBeenCalled();

    await expect(
      adapter.execute(
        PREMIERE_METHODS.EDIT_CLIPS,
        { action: "remove", target: { mediaType: "video", trackIndex: 0, clipIndex: 0 } },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    expect(evalScript).not.toHaveBeenCalled();

    await expect(
      adapter.execute(
        PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
        { action: "undo", steps: 1, expectedUndoStackIndex: 3 },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    expect(evalScript).not.toHaveBeenCalled();

    await expect(
      adapter.execute(
        PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
        {
          kind: "effect",
          action: "remove",
          mediaType: "video",
          trackIndex: 0,
          clipIndex: 0,
          name: "Gaussian Blur",
        },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    expect(evalScript).not.toHaveBeenCalled();
  });

  it("rejects NUL bytes recursively, .ass/.ssa imports, and invalid export preset paths before evalScript", async () => {
    const evalScript = vi.fn();
    const adapter = new PremiereCepHostAdapter({ evalScript });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.MANAGE_MARKERS,
        { action: "add", timeSec: 1, name: "bad\u0000name" },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.IMPORT_MEDIA,
        { files: ["C:\\subs\\titles.ass"] },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.IMPORT_MEDIA,
        { files: ["C:\\subs\\titles.SSA"] },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.EXPORT_SEQUENCE,
        { outputPath: "C:\\out\\video.mp4", presetPath: "relative/preset.epr" },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      adapter.execute(
        PREMIERE_METHODS.EXPORT_SEQUENCE,
        { outputPath: "C:\\out\\video.mp4", presetPath: "C:\\presets\\preset.json" },
        mutateCtx,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    expect(evalScript).not.toHaveBeenCalled();
  });

  it("bootstraps host JSX once via $.evalFile guarded by __PULSE_PREMIERE_HOST_HASH and never inlines the bundle", async () => {
    const scripts: string[] = [];
    const adapter = new PremiereCepHostAdapter({
      hostJsxPath: "C:\\Pulse\\dist\\cep\\host\\pulse-premiere-host.jsx",
      hostHash: "a".repeat(64),
      evalScript: async (script) => {
        scripts.push(script);
        return JSON.stringify({
          ok: true,
          data: {
            ok: true,
            appVersion: "25.1.0",
            qeEnabled: true,
            hasActiveProject: true,
            activeSequenceName: "Main",
            activeSequenceId: "seq-1",
            undoStackIndex: 2,
          },
        });
      },
    });

    const caps = await adapter.getCapabilities();
    expect(caps).toEqual({
      app: "premiere",
      hostVersion: "25.1.0",
      adapterKind: "cep-es3",
      supportsAtomicUndoGroup: false,
      supportsSequenceSnapshot: true,
      canEnumerateInstalledEffects: true,
      canCaptureFrame: true,
    });

    expect(scripts).toHaveLength(1);
    const script = scripts[0]!;
    expect(script).toContain("__PULSE_PREMIERE_HOST_HASH");
    expect(script).toContain("$.evalFile(");
    expect(script).toContain("__pulsePremiereDispatch(");
    // Must stay small — never inlining the compiled JSX bundle
    expect(script.length).toBeLessThan(2048);
  });

  it("keeps evalScriptBusy locked across timeout until the native callback settles (non-wedging lock)", async () => {
    let resolveFirst!: (val: string) => void;
    let callCount = 0;
    const evalScript = vi.fn((_script: string) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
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
      );
    });

    const adapter = new PremiereCepHostAdapter({
      evalScript,
      hostJsxPath: "C:\\Pulse\\host.jsx",
      hostHash: "b".repeat(64),
      evalTimeoutMs: 40,
    });

    // 1. First call times out while PlugPlug callback is still pending
    await expect(adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx)).rejects.toMatchObject(
      { code: "ERR_TIMEOUT" },
    );

    // 2. While first call is still pending, second call MUST immediately fail with ERR_HOST_EXECUTION without invoking evalScript
    await expect(adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx)).rejects.toMatchObject(
      { code: "ERR_HOST_EXECUTION" },
    );
    expect(evalScript).toHaveBeenCalledTimes(1);

    // 3. Once the pending callback finally settles, lock clears after deferral and subsequent call succeeds
    resolveFirst(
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
    );
    await new Promise((r) => setTimeout(r, 20));

    const recovered = await adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx);
    expect(PremiereHealthCheckResultSchema.parse(recovered).ok).toBe(true);
    expect(evalScript).toHaveBeenCalledTimes(2);
  });

  it("maps 'EvalScript error.' to ERR_HOST_EXECUTION", async () => {
    const adapter = new PremiereCepHostAdapter({
      hostJsxPath: "C:\\Pulse\\host.jsx",
      hostHash: "c".repeat(64),
      evalScript: async () => "EvalScript error.",
    });

    await expect(adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx)).rejects.toThrow(
      PulseError,
    );
    await expect(adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx)).rejects.toMatchObject(
      { code: "ERR_HOST_EXECUTION" },
    );
  });

  it("capture_frame uses dot-free stem, composites RGBA alpha over black, validates schema, and unlinks temp PNG", async () => {
    const tempDir = await makeTempDir();
    let capturedStem = "";
    let writtenPngPath = "";

    const adapter = new PremiereCepHostAdapter({
      tempDir,
      hostJsxPath: "C:\\Pulse\\host.jsx",
      hostHash: "d".repeat(64),
      evalScript: async (script) => {
        // Extract JSON payload argument passed to __pulsePremiereDispatch(...)
        const match = /__pulsePremiereDispatch\(("(?:\\.|[^"\\])*")\)/.exec(script);
        expect(match).not.toBeNull();
        const payload = JSON.parse(JSON.parse(match![1]!) as string) as {
          method: string;
          params: { outputStem: string };
        };
        capturedStem = payload.params.outputStem;
        writtenPngPath = `${capturedStem}.png`;

        // 2x1 straight RGBA PNG: pixel 0 is semi-transparent red (200, 0, 0, 128), pixel 1 is transparent (0, 255, 0, 0)
        const rgba = new Uint8Array([200, 0, 0, 128, 0, 255, 0, 0]);
        const pngBytes = createRgbaPng(2, 1, rgba);
        await fs.writeFile(writtenPngPath, pngBytes);

        return JSON.stringify({
          ok: true,
          data: {
            outputPath: writtenPngPath,
            width: 2,
            height: 1,
            timeSec: 1.5,
            timecode: "00:00:01:15",
            sequenceName: "Main Edit",
          },
        });
      },
    });

    const result = await adapter.execute(
      PREMIERE_METHODS.CAPTURE_FRAME,
      { timeSec: 1.5, format: "png" },
      destructiveCtx,
    );

    const parsed = PremiereCaptureFrameResultSchema.parse(result);
    // Dot-free basename check
    expect(path.basename(capturedStem)).not.toContain(".");
    expect(path.basename(capturedStem)).toMatch(/^pulseframe_[a-f0-9]+$/);

    // Composited over [0, 0, 0]: output alpha must be 255 on all pixels
    expect(parsed.base64).toBeDefined();
    expect(parsed.framePath).toBeUndefined();
    expect(parsed.sha256).toBeUndefined();
    const decoded = decodeRgbaPng(Buffer.from(parsed.base64!, "base64"));
    expect(decoded.width).toBe(2);
    expect(decoded.height).toBe(1);
    expect(decoded.pixels[0]).toBe(Math.round((200 * 128) / 255));
    expect(decoded.pixels[1]).toBe(0);
    expect(decoded.pixels[2]).toBe(0);
    expect(decoded.pixels[3]).toBe(255);
    expect(decoded.pixels[4]).toBe(0);
    expect(decoded.pixels[5]).toBe(0);
    expect(decoded.pixels[6]).toBe(0);
    expect(decoded.pixels[7]).toBe(255);

    // Temp PNG must be unlinked in finally
    await expect(fs.stat(writtenPngPath)).rejects.toThrow();
  });

  it("capture_frame supports transferMode='file' loopback handoff (writes opaque PNG + SHA-256, omits base64) and transferMode='inline'", async () => {
    const tempDir = await makeTempDir();
    const handoffDir = path.join(tempDir, "vision-handoff");
    let writtenPngPath = "";

    const adapter = new PremiereCepHostAdapter({
      tempDir,
      visionHandoffDir: handoffDir,
      hostJsxPath: "C:\\Pulse\\host.jsx",
      hostHash: "d".repeat(64),
      evalScript: async (script) => {
        const match = /__pulsePremiereDispatch\(("(?:\\.|[^"\\])*")\)/.exec(script);
        expect(match).not.toBeNull();
        const payload = JSON.parse(JSON.parse(match![1]!) as string) as {
          method: string;
          params: { outputStem: string };
        };
        writtenPngPath = `${payload.params.outputStem}.png`;
        const rgba = new Uint8Array([120, 60, 240, 128, 0, 255, 0, 0]);
        await fs.writeFile(writtenPngPath, createRgbaPng(2, 1, rgba));

        return JSON.stringify({
          ok: true,
          data: {
            outputPath: writtenPngPath,
            width: 2,
            height: 1,
            timeSec: 2.25,
            timecode: "00:00:02:07",
            sequenceName: "Main Edit",
          },
        });
      },
    });

    // 1. File-backed loopback handoff
    const fileRes = PremiereCaptureFrameResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_FRAME,
        { timeSec: 2.25, format: "png", transferMode: "file" },
        readCtx,
      ),
    );
    expect(fileRes.base64).toBeUndefined();
    expect(fileRes.framePath).toBeDefined();
    expect(fileRes.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(path.dirname(fileRes.framePath!)).toBe(await fs.realpath(handoffDir));
    // Raw ExtendScript export temp PNG is already unlinked
    await expect(fs.stat(writtenPngPath)).rejects.toThrow();

    const diskBytes = await fs.readFile(fileRes.framePath!);
    expect(createHash("sha256").update(diskBytes).digest("hex")).toBe(fileRes.sha256);
    expect(fileRes.byteLength).toBe(diskBytes.byteLength);

    const consumed = await readAndConsumeVisionHandoffFile(fileRes.framePath!, fileRes.sha256!, {
      handoffDir,
    });
    const decoded = decodeRgbaPng(consumed);
    expect(decoded.pixels[0]).toBe(Math.round((120 * 128) / 255));
    expect(decoded.pixels[3]).toBe(255);
    expect(decoded.pixels[7]).toBe(255);
    // Handoff file consumed & deleted
    await expect(fs.stat(fileRes.framePath!)).rejects.toThrow();

    // 2. Explicit inline mode returns base64 and omits framePath/sha256
    const inlineRes = PremiereCaptureFrameResultSchema.parse(
      await adapter.execute(
        PREMIERE_METHODS.CAPTURE_FRAME,
        { timeSec: 2.25, format: "png", transferMode: "inline" },
        readCtx,
      ),
    );
    expect(inlineRes.base64).toBeDefined();
    expect(inlineRes.framePath).toBeUndefined();
    expect(inlineRes.sha256).toBeUndefined();
  });

  it("prevents concurrent execute() TOCTOU races before host bootstrap metadata is cached", async () => {
    let resolveEval!: (val: string) => void;
    let markEvalStarted!: () => void;
    const evalStarted = new Promise<void>((resolve) => {
      markEvalStarted = resolve;
    });
    const evalScript = vi.fn(() => {
      markEvalStarted();
      return new Promise<string>((resolve) => {
        resolveEval = resolve;
      });
    });

    // Fresh adapter without pre-populated hostHash so getHostBootstrapMeta() performs async fs.readFile
    const adapter = new PremiereCepHostAdapter({
      evalScript,
      hostJsxPath: hostBundlePath,
    });

    const p1 = adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx);
    const p2 = adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx);
    const settled = Promise.allSettled([p1, p2]);

    // Deterministically wait until the winning caller enters evalScript (zero timing flakiness under CI I/O load)
    await evalStarted;
    await Promise.resolve();
    expect(evalScript).toHaveBeenCalledTimes(1);

    resolveEval(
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
    );

    const [r1, r2] = await settled;
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected") as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "ERR_HOST_EXECUTION" });
    expect(evalScript).toHaveBeenCalledTimes(1);
  });

  it("uses 75s eval timeout budget for batch_execute while keeping 15s default for regular calls", async () => {
    vi.useFakeTimers();
    try {
      const regularAdapter = new PremiereCepHostAdapter({
        hostJsxPath: "C:\\Pulse\\host.jsx",
        hostHash: "e".repeat(64),
        evalScript: () => new Promise<string>(() => undefined),
      });

      let regularSettled = false;
      let regularErr: unknown;
      const regularPromise = regularAdapter
        .execute(PREMIERE_METHODS.HEALTH_CHECK, {}, readCtx)
        .then(
          () => {
            regularSettled = true;
          },
          (err: unknown) => {
            regularSettled = true;
            regularErr = err;
          },
        );

      await vi.advanceTimersByTimeAsync(14_999);
      expect(regularSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await regularPromise;
      expect(regularSettled).toBe(true);
      expect(regularErr).toMatchObject({ code: "ERR_TIMEOUT" });
      expect((regularErr as Error).message).toContain("15000ms");

      // batch_execute taking 30s (> 15s default, < 75s batch budget) succeeds cleanly
      const slowBatchAdapter = new PremiereCepHostAdapter({
        hostJsxPath: "C:\\Pulse\\host.jsx",
        hostHash: "e".repeat(64),
        evalScript: () =>
          new Promise<string>((resolve) => {
            setTimeout(() => {
              resolve(
                JSON.stringify({
                  ok: true,
                  data: {
                    ok: true,
                    totalSteps: 1,
                    completedSteps: 1,
                    receipts: [
                      {
                        index: 0,
                        method: PREMIERE_METHODS.MANAGE_MARKERS,
                        ok: true,
                      },
                    ],
                    warnings: [],
                  },
                }),
              );
            }, 30_000);
          }),
      });

      const slowBatchPromise = slowBatchAdapter.execute(
        PREMIERE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } }],
        },
        mutateCtx,
      );
      await vi.advanceTimersByTimeAsync(30_001);
      const slowBatchResult = PremiereBatchExecuteResultSchema.parse(await slowBatchPromise);
      expect(slowBatchResult.ok).toBe(true);
      expect(slowBatchResult.completedSteps).toBe(1);

      // Hung batch_execute stays pending past 15s and times out precisely at 75s
      const hungBatchAdapter = new PremiereCepHostAdapter({
        hostJsxPath: "C:\\Pulse\\host.jsx",
        hostHash: "e".repeat(64),
        evalScript: () => new Promise<string>(() => undefined),
      });

      let batchSettled = false;
      let batchErr: unknown;
      const hungBatchPromise = hungBatchAdapter
        .execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [{ method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } }],
          },
          mutateCtx,
        )
        .then(
          () => {
            batchSettled = true;
          },
          (err: unknown) => {
            batchSettled = true;
            batchErr = err;
          },
        );

      await vi.advanceTimersByTimeAsync(74_999);
      expect(batchSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await hungBatchPromise;
      expect(batchSettled).toBe(true);
      expect(batchErr).toMatchObject({ code: "ERR_TIMEOUT" });
      expect((batchErr as Error).message).toContain("75000ms");
    } finally {
      vi.useRealTimers();
    }
  });
});
