import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { detectSilencesFromPcm } from "@pulse/media-engine";
import { PremiereCepHostAdapter, PremierePanelRuntime } from "@pulse/premiere-cep-plugin";
import {
  ActionLogEntrySchema,
  PREMIERE_METHODS,
  type ApprovalRequest,
  type MediaProvenance,
  type SilenceAnalysis,
} from "@pulse/protocol";
import { MemorySecretStore, PulseAgentClient, redeemPairingBundle } from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPremiereAgentInvoker,
  createPremiereMcpServer,
  type PremiereMediaServices,
} from "../src/index.js";

const APP_ID = "premiere" as const;
const CLIENT_ID = "antigravity";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_TRAILER = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

type ToolResultContent = Array<
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown }
>;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const idx = (crc ^ (bytes[i] ?? 0)) & 0xff;
    crc = (CRC32_TABLE[idx] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes]);
}

/**
 * Builds a valid 2x2 8-bit straight-alpha RGBA PNG containing transparent and semi-transparent pixels
 * so PremiereCepHostAdapter's black-background compositing can be verified pixel-by-pixel.
 */
function create2x2StraightAlphaPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); // width = 2
  ihdr.writeUInt32BE(2, 4); // height = 2
  ihdr[8] = 8; // bit depth = 8
  ihdr[9] = 6; // color type = RGBA
  ihdr[10] = 0; // compression = deflate
  ihdr[11] = 0; // filter = adaptive
  ihdr[12] = 0; // interlace = none

  // Row 0: filter=0, px(0,0)=(200,100,50,128), px(1,0)=(255,0,0,0)
  // Row 1: filter=0, px(0,1)=(0,255,0,255),    px(1,1)=(100,200,250,64)
  const scanlines = Buffer.from([
    0x00, 200, 100, 50, 128, 255, 0, 0, 0, 0x00, 0, 255, 0, 255, 100, 200, 250, 64,
  ]);
  const idat = deflateSync(scanlines);

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Extracts raw RGBA pixels from a filter-0 8-bit RGBA PNG. */
function decodeFilter0RgbaPixels(pngBytes: Buffer): {
  width: number;
  height: number;
  pixels: Buffer;
} {
  expect(pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  expect(pngBytes.subarray(pngBytes.byteLength - PNG_IEND_TRAILER.byteLength)).toEqual(
    PNG_IEND_TRAILER,
  );

  let offset = 8;
  let width = 0;
  let height = 0;
  const idatChunks: Buffer[] = [];

  while (offset < pngBytes.byteLength) {
    const length = pngBytes.readUInt32BE(offset);
    const type = pngBytes.subarray(offset + 4, offset + 8).toString("ascii");
    const data = pngBytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect(data[8]).toBe(8);
      expect(data[9]).toBe(6);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * 4;
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (1 + stride);
    expect(raw[rowOffset]).toBe(0);
    raw.copy(pixels, y * stride, rowOffset + 1, rowOffset + 1 + stride);
  }
  return { width, height, pixels };
}

function parsePremiereDispatchScript(script: string): {
  method: string;
  params: Record<string, unknown>;
} {
  const marker = "return __pulsePremiereDispatch(";
  const start = script.indexOf(marker);
  const end = script.lastIndexOf(");})()");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Unexpected Premiere ExtendScript invocation: ${script}`);
  }
  const encodedLiteral = script.slice(start + marker.length, end);
  const payloadJson = JSON.parse(encodedLiteral) as string;
  const parsed = JSON.parse(payloadJson) as {
    method: string;
    params?: Record<string, unknown>;
  };
  return {
    method: parsed.method,
    params: parsed.params ?? {},
  };
}

function getTextBlock(content: ToolResultContent): string {
  const textBlock = content.find((c): c is { type: "text"; text: string } => c.type === "text");
  if (!textBlock) {
    throw new Error(`Expected text content block, got: ${JSON.stringify(content)}`);
  }
  return textBlock.text;
}

function waitForPendingApproval(
  runtime: PremierePanelRuntime,
  timeoutMs = 5_000,
): Promise<ApprovalRequest> {
  const current = runtime.getSnapshot().pendingApproval;
  if (current !== null) {
    return Promise.resolve(current);
  }

  return new Promise<ApprovalRequest>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        unsubscribe();
        reject(new Error(`Timed out waiting for pendingApproval after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const unsubscribe = runtime.subscribe(() => {
      const pending = runtime.getSnapshot().pendingApproval;
      if (pending !== null && !settled) {
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(pending);
      }
    });
  });
}

function synthesizeSpeechWithSilencePcm(sampleRate: number): Float32Array {
  // 4 seconds total: [0..1.2s] tone, [1.2..2.6s] silence, [2.6..4.0s] tone
  const totalSamples = Math.round(sampleRate * 4.0);
  const samples = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const isSilent = t >= 1.2 && t < 2.6;
    samples[i] = isSilent ? 0 : 0.4 * Math.sin(2 * Math.PI * 440 * t);
  }
  return samples;
}

interface SimulatedPremiereHost {
  executedCalls: Array<{ method: string; params: Record<string, unknown> }>;
  evalScript: (script: string) => Promise<string>;
}

function createSimulatedPremiereHost(): SimulatedPremiereHost {
  const executedCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const straightAlphaPng = create2x2StraightAlphaPng();
  let undoStackIndex = 3;
  let markerSeq = 1;
  const markers: Array<{
    guid: string;
    timeSec: number;
    durationSec: number;
    name: string;
    comments: string;
  }> = [];

  const evalScript = async (script: string): Promise<string> => {
    const { method, params } = parsePremiereDispatchScript(script);
    executedCalls.push({ method, params });

    switch (method) {
      case PREMIERE_METHODS.HEALTH_CHECK:
        return JSON.stringify({
          ok: true,
          data: {
            ok: true,
            appVersion: "25.1.0",
            qeEnabled: true,
            hasActiveProject: true,
            activeSequenceName: "Main Edit",
            activeSequenceId: "seq-main-001",
            undoStackIndex,
          },
        });

      case PREMIERE_METHODS.CHECKPOINT_SEQUENCE:
        undoStackIndex += 1;
        return JSON.stringify({
          ok: true,
          data: {
            action: "create",
            sourceSequenceId: "seq-main-001",
            checkpointSequenceId: "seq-backup-001",
            checkpointName: `_Pulse_Backups_${String(params.label ?? "auto")}`,
            videoTrackCount: 2,
            audioTrackCount: 2,
            clipCount: 2,
            undoStackIndex,
          },
        });

      case PREMIERE_METHODS.PLACE_CLIPS: {
        const items = Array.isArray(params.items)
          ? (params.items as Array<{
              projectItemNodeId: string;
              mediaType: "video" | "audio";
              trackIndex: number;
              timeSec: number;
              sourceInSec?: number;
              sourceOutSec?: number;
            }>)
          : [];
        undoStackIndex += 1;
        const placed = items.map((item, idx) => {
          const duration =
            item.sourceInSec !== undefined && item.sourceOutSec !== undefined
              ? item.sourceOutSec - item.sourceInSec
              : 2.0;
          const startSec = item.timeSec;
          const endSec = startSec + duration;
          return {
            index: idx,
            projectItemNodeId: item.projectItemNodeId,
            mediaType: item.mediaType,
            trackIndex: item.trackIndex,
            startSec,
            endSec,
            startTicks: String(Math.round(startSec * 254_016_000_000)),
            endTicks: String(Math.round(endSec * 254_016_000_000)),
          };
        });
        return JSON.stringify({
          ok: true,
          data: {
            sequenceId: "seq-main-001",
            mode: params.mode === "insert" ? "insert" : "overwrite",
            placed,
            warnings: [],
          },
        });
      }

      case PREMIERE_METHODS.MANAGE_MARKERS: {
        if (params.action === "add") {
          undoStackIndex += 1;
          const marker = {
            guid: `marker-${markerSeq++}`,
            timeSec: typeof params.timeSec === "number" ? params.timeSec : 0,
            durationSec: typeof params.durationSec === "number" ? params.durationSec : 0,
            name: typeof params.name === "string" ? params.name : "",
            comments: typeof params.comments === "string" ? params.comments : "",
          };
          markers.push(marker);
          return JSON.stringify({
            ok: true,
            data: {
              sequenceId: "seq-main-001",
              action: "add",
              markers: [...markers],
              marker,
            },
          });
        }
        return JSON.stringify({
          ok: true,
          data: {
            sequenceId: "seq-main-001",
            action: "list",
            markers: [...markers],
            marker: null,
          },
        });
      }

      case PREMIERE_METHODS.CAPTURE_FRAME: {
        const outputStem = typeof params.outputStem === "string" ? params.outputStem : "";
        if (outputStem.length === 0) {
          return JSON.stringify({
            ok: false,
            error: { code: "ERR_INVALID_PARAMS", message: "Missing outputStem" },
          });
        }
        const outputPath = `${outputStem}.png`;
        await fs.writeFile(outputPath, straightAlphaPng);
        return JSON.stringify({
          ok: true,
          data: {
            outputPath,
            width: 2,
            height: 2,
            timeSec: typeof params.timeSec === "number" ? params.timeSec : 1.0,
            timecode: "00:00:01:00",
            sequenceName: "Main Edit",
          },
        });
      }

      case PREMIERE_METHODS.LIST_INSTALLED_ASSETS:
        return JSON.stringify({
          ok: true,
          data: {
            videoEffects: ["Gaussian Blur", "Sharpen"],
            audioEffects: ["Parametric Equalizer"],
            videoTransitions: ["Cross Dissolve"],
            audioTransitions: ["Constant Power"],
            warnings: [],
          },
        });

      case PREMIERE_METHODS.GET_LIVE_CONTEXT:
        return JSON.stringify({
          ok: true,
          data: {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-main-001",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 10,
              videoTrackCount: 2,
              audioTrackCount: 2,
            },
            playheadSec: 2.0,
            playheadTicks: "508032000000",
            timecode: "00:00:02:00",
            selectedVideoClips: [
              {
                mediaType: "video",
                trackIndex: 0,
                clipIndex: 0,
                name: "ClipA.mp4",
                nodeId: "item-1",
                mediaPath: "C:\\Media\\ClipA.mp4",
                startSec: 0,
                endSec: 4,
                startTicks: "0",
                endTicks: "1016064000000",
                disabled: false,
                effects: ["Motion", "Sharpen"],
              },
            ],
            selectedAudioClips: [],
            undoStackIndex,
          },
        });

      case PREMIERE_METHODS.INSPECT_CLIP_EFFECTS:
        return JSON.stringify({
          ok: true,
          data: {
            sequenceId: "seq-main-001",
            clipName: "ClipA.mp4",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            components: [
              {
                index: 0,
                displayName: "Sharpen",
                matchName: "AE.ADBE Sharpen",
                properties: [{ displayName: "Amount", value: 25, isTimeVarying: false }],
              },
            ],
            warnings: [],
          },
        });

      case PREMIERE_METHODS.PLACE_MOGRT:
        undoStackIndex += 1;
        return JSON.stringify({
          ok: true,
          data: {
            sequenceId: "seq-main-001",
            mogrtPath: String(params.mogrtPath ?? ""),
            videoTrackIndex:
              typeof params.videoTrackOffset === "number" ? params.videoTrackOffset : 0,
            clipIndex: 0,
            startSec: typeof params.timeSec === "number" ? params.timeSec : 0,
            endSec: (typeof params.timeSec === "number" ? params.timeSec : 0) + 5,
            startTicks: String(
              Math.round(
                (typeof params.timeSec === "number" ? params.timeSec : 0) * 254_016_000_000,
              ),
            ),
            endTicks: String(
              Math.round(
                ((typeof params.timeSec === "number" ? params.timeSec : 0) + 5) * 254_016_000_000,
              ),
            ),
            updatedParams: ["Title"],
            availableControls: ["Title", "Subtitle"],
            warnings: [],
          },
        });

      case PREMIERE_METHODS.BATCH_EXECUTE: {
        const steps = Array.isArray(params.steps)
          ? (params.steps as Array<{ id?: string; method: string }>)
          : [];
        undoStackIndex += 1;
        return JSON.stringify({
          ok: true,
          data: {
            sequenceId: "seq-main-001",
            ok: true,
            checkpointSequenceId: params.autoCheckpoint ? "seq-backup-batch" : null,
            totalSteps: steps.length,
            completedSteps: steps.length,
            failedStepIndex: null,
            receipts: steps.map((s, idx) => ({
              index: idx,
              ...(s.id ? { id: s.id } : {}),
              method: s.method,
              ok: true,
            })),
            warnings: [],
          },
        });
      }

      default:
        return JSON.stringify({
          ok: false,
          error: { code: "ERR_INVALID_PARAMS", message: `Unsupported mock method: ${method}` },
        });
    }
  };

  return { executedCalls, evalScript };
}

interface E2eHarness {
  rootTempDir: string;
  frameTempDir: string;
  host: SimulatedPremiereHost;
  runtime: PremierePanelRuntime;
  agentClient: PulseAgentClient;
  mcpClient: Client;
  pairClient: (clientId: string) => Promise<void>;
  close: () => Promise<void>;
}

const activeHarnesses: E2eHarness[] = [];

async function createE2eHarness(): Promise<E2eHarness> {
  const rootTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-m2-e2e-"));
  const frameTempDir = path.join(rootTempDir, "frames");
  const discoveryFilePath = path.join(rootTempDir, "endpoints.json");
  const mockHostJsxPath = path.join(rootTempDir, "mock-premiere-host.jsx");
  await fs.mkdir(frameTempDir, { recursive: true });
  await fs.writeFile(mockHostJsxPath, "// mock host\n", "utf8");

  const host = createSimulatedPremiereHost();
  const adapter = new PremiereCepHostAdapter({
    evalScript: host.evalScript,
    hostJsxPath: mockHostJsxPath,
    hostHash: "c".repeat(64),
    tempDir: frameTempDir,
    localAssetScanOptions: {
      includeMogrt: false,
      includeLuts: false,
      includePresets: false,
    },
  });

  const hostStore = new MemorySecretStore();
  const clientStore = new MemorySecretStore();

  const runtime = new PremierePanelRuntime({
    adapter,
    secretStore: hostStore,
    port: 0,
    discoveryFilePath,
    approvalTimeoutMs: 5_000,
  });

  const agentClient = new PulseAgentClient({
    app: APP_ID,
    clientId: CLIENT_ID,
    secretStore: clientStore,
    discoveryFilePath,
  });

  const mediaServices: PremiereMediaServices = {
    probe: vi.fn(async () => {
      throw new Error("not used in e2e");
    }),
    detectSilences: vi.fn(async (filePath, opts) => {
      const sampleRate = 8000;
      const samples = synthesizeSpeechWithSilencePcm(sampleRate);
      const provenance: MediaProvenance = {
        schemaVersion: 1,
        path: filePath,
        fingerprintSha256_64k: "d".repeat(64),
        sizeBytes: 512_000,
        mtimeMs: 1_735_300_000_000,
        durationSec: 4.0,
        fps: 30,
        timebase: { numerator: 30, denominator: 1 },
      };
      return detectSilencesFromPcm(samples, sampleRate, provenance, opts);
    }),
    detectBeats: vi.fn(async () => {
      throw new Error("not used in e2e");
    }),
    detectScenes: vi.fn(async () => {
      throw new Error("not used in e2e");
    }),
    analyzeLoudness: vi.fn(async () => {
      throw new Error("not used in e2e");
    }),
    searchSfx: vi.fn(async () => ({ items: [], totalMatches: 0, warnings: [] })),
    downloadSfx: vi.fn(async () => ({ localPath: "" })),
    transcribe: vi.fn(async () => {
      throw new Error("not used in e2e");
    }),
  };

  const invoker = createPremiereAgentInvoker({ client: agentClient });
  const mcpServer = createPremiereMcpServer({ invoker, mediaServices });
  const mcpClient = new Client({ name: "m2-e2e-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const harness: E2eHarness = {
    rootTempDir,
    frameTempDir,
    host,
    runtime,
    agentClient,
    mcpClient,
    pairClient: async (clientId: string) => {
      const pairing = await runtime.startPairing(clientId);
      const redeemed = await redeemPairingBundle({
        pairingKey: pairing.pairingKey,
        pin: pairing.pin,
      });
      try {
        await clientStore.saveAgentSecret(redeemed.app, redeemed.clientId, redeemed.secret);
      } finally {
        redeemed.secret.fill(0);
      }
    },
    close: async () => {
      await Promise.allSettled([mcpClient.close(), mcpServer.close()]);
      await agentClient.disconnect();
      await runtime.stop();
      await fs.rm(rootTempDir, { recursive: true, force: true });
    },
  };
  activeHarnesses.push(harness);

  await runtime.start();
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness) {
      await harness.close();
    }
  }
});

describe("M2 full encrypted end-to-end contract suite", () => {
  it("runs health check, real silence detection, checkpoint, clip placement, Confirm Mode reject/approve, and opaque PNG frame capture with temp cleanup", async () => {
    const harness = await createE2eHarness();
    await harness.pairClient(CLIENT_ID);

    // 1. premiere_health_check succeeds
    const healthRes = await harness.mcpClient.callTool({
      name: "premiere_health_check",
      arguments: {},
    });
    expect(healthRes.isError).toBeFalsy();
    const healthPayload = JSON.parse(getTextBlock(healthRes.content as ToolResultContent)) as {
      ok: boolean;
      qeEnabled: boolean;
      activeSequenceId: string;
    };
    expect(healthPayload.ok).toBe(true);
    expect(healthPayload.qeEnabled).toBe(true);
    expect(healthPayload.activeSequenceId).toBe("seq-main-001");

    // 2. media_detect_silences runs via injected mediaServices returning real keepSegments
    const silenceRes = await harness.mcpClient.callTool({
      name: "media_detect_silences",
      arguments: {
        filePath: "C:\\Media\\raw-take.mp4",
        thresholdDb: -35,
        minDurationSec: 0.4,
        keepMarginSec: 0.1,
      },
    });
    expect(silenceRes.isError).toBeFalsy();
    const silencePayload = JSON.parse(
      getTextBlock(silenceRes.content as ToolResultContent),
    ) as SilenceAnalysis;
    expect(silencePayload.silenceRegions).toHaveLength(1);
    expect(silencePayload.keepSegments).toHaveLength(2);
    expect(silencePayload.keepSegments[0]!.startSec).toBe(0);
    expect(silencePayload.keepSegments[1]!.endSec).toBeCloseTo(4.0, 2);

    // 3. premiere_checkpoint_sequence (action: "create") succeeds
    const checkpointRes = await harness.mcpClient.callTool({
      name: "premiere_checkpoint_sequence",
      arguments: { action: "create", label: "BeforeSilenceCut" },
    });
    expect(checkpointRes.isError).toBeFalsy();
    const checkpointPayload = JSON.parse(
      getTextBlock(checkpointRes.content as ToolResultContent),
    ) as { action: string; checkpointSequenceId: string };
    expect(checkpointPayload.action).toBe("create");
    expect(checkpointPayload.checkpointSequenceId).toBe("seq-backup-001");

    // 4. premiere_place_clips batch succeeds using the real keepSegments
    const placeRes = await harness.mcpClient.callTool({
      name: "premiere_place_clips",
      arguments: {
        mode: "overwrite",
        items: silencePayload.keepSegments.map((seg, idx) => ({
          projectItemNodeId: "clip-node-1",
          mediaType: "video",
          trackIndex: 0,
          timeSec: idx === 0 ? 0 : 1.3,
          sourceInSec: seg.startSec,
          sourceOutSec: seg.endSec,
          linkAudio: true,
        })),
      },
    });
    expect(placeRes.isError).toBeFalsy();
    const placePayload = JSON.parse(getTextBlock(placeRes.content as ToolResultContent)) as {
      placed: unknown[];
    };
    expect(placePayload.placed).toHaveLength(2);

    // 5. Enable Confirm Mode: premiere_edit_clips (action: "remove") rejected by panel
    //    -> returns ERR_PERMISSION_DENIED, logs blocked, never invokes evalScript
    harness.runtime.setConfirmMutations(true);
    harness.runtime.setAllowDestructive(true);

    const editCallsBefore = harness.host.executedCalls.filter(
      (c) => c.method === PREMIERE_METHODS.EDIT_CLIPS,
    ).length;
    expect(editCallsBefore).toBe(0);

    const rejectPendingPromise = waitForPendingApproval(harness.runtime);
    const removeClipPromise = harness.mcpClient.callTool({
      name: "premiere_edit_clips",
      arguments: {
        action: "remove",
        target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
      },
    });

    const pendingReject = await rejectPendingPromise;
    expect(pendingReject.clientId).toBe(CLIENT_ID);
    expect(pendingReject.method).toBe(PREMIERE_METHODS.EDIT_CLIPS);
    expect(pendingReject.tier).toBe("destructive");
    harness.runtime.resolveApproval(pendingReject.requestId, "reject");

    const removeClipRes = await removeClipPromise;
    expect(removeClipRes.isError).toBe(true);
    expect(getTextBlock(removeClipRes.content as ToolResultContent)).toContain(
      "ERR_PERMISSION_DENIED",
    );
    expect(
      harness.host.executedCalls.filter((c) => c.method === PREMIERE_METHODS.EDIT_CLIPS),
    ).toHaveLength(0);

    const blockedLogs = harness.runtime
      .getSnapshot()
      .actionLogs.filter((entry) => entry.status === "blocked");
    expect(blockedLogs).toHaveLength(1);
    expect(blockedLogs[0]?.method).toBe(PREMIERE_METHODS.EDIT_CLIPS);
    expect(blockedLogs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");

    // 6. Approve next premiere_manage_markers (action: "add") -> succeeds and logs success
    const approvePendingPromise = waitForPendingApproval(harness.runtime);
    const addMarkerPromise = harness.mcpClient.callTool({
      name: "premiere_manage_markers",
      arguments: {
        action: "add",
        timeSec: 1.3,
        name: "Cut 1",
        comments: "Post-silence splice",
      },
    });

    const pendingApprove = await approvePendingPromise;
    expect(pendingApprove.method).toBe(PREMIERE_METHODS.MANAGE_MARKERS);
    expect(pendingApprove.tier).toBe("mutate");
    harness.runtime.resolveApproval(pendingApprove.requestId, "approve");

    const addMarkerRes = await addMarkerPromise;
    expect(addMarkerRes.isError).toBeFalsy();
    const markerPayload = JSON.parse(getTextBlock(addMarkerRes.content as ToolResultContent)) as {
      marker: { name: string };
    };
    expect(markerPayload.marker.name).toBe("Cut 1");

    // 7. premiere_capture_frame writes 2x2 straight-alpha RGBA PNG ->
    //    returns native MCP image block whose decoded PNG has opaque alpha = 255 over black,
    //    and confirms temp file was unlinked
    const captureRes = await harness.mcpClient.callTool({
      name: "premiere_capture_frame",
      arguments: { timeSec: 1.0, format: "png" },
    });
    expect(captureRes.isError).toBeFalsy();

    const captureContent = captureRes.content as ToolResultContent;
    const imageBlock = captureContent.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toBeDefined();
    expect(imageBlock?.mimeType).toBe("image/png");

    const decodedPng = Buffer.from(imageBlock?.data ?? "", "base64");
    const { width, height, pixels } = decodeFilter0RgbaPixels(decodedPng);
    expect(width).toBe(2);
    expect(height).toBe(2);

    // Every pixel must have alpha = 255 and be composited over black [0, 0, 0]:
    // px(0,0): (200,100,50,128) -> (round(200*128/255)=100, round(100*128/255)=50, round(50*128/255)=25, 255)
    // px(1,0): (255,0,0,0)      -> (0, 0, 0, 255)
    // px(0,1): (0,255,0,255)    -> (0, 255, 0, 255)
    // px(1,1): (100,200,250,64) -> (round(100*64/255)=25, round(200*64/255)=50, round(250*64/255)=63, 255)
    expect(Array.from(pixels)).toEqual([
      100, 50, 25, 255, 0, 0, 0, 255, 0, 255, 0, 255, 25, 50, 63, 255,
    ]);

    // Temp PNG file must be unlinked in finally
    expect(await fs.readdir(harness.frameTempDir)).toEqual([]);

    // Verify full Action Log integrity
    const logs = harness.runtime.getSnapshot().actionLogs;
    expect(logs.map((l) => `${l.method}:${l.status}`)).toEqual([
      `${PREMIERE_METHODS.HEALTH_CHECK}:success`,
      `${PREMIERE_METHODS.CHECKPOINT_SEQUENCE}:success`,
      `${PREMIERE_METHODS.PLACE_CLIPS}:success`,
      `${PREMIERE_METHODS.EDIT_CLIPS}:blocked`,
      `${PREMIERE_METHODS.MANAGE_MARKERS}:success`,
      `${PREMIERE_METHODS.CAPTURE_FRAME}:success`,
    ]);
    for (const log of logs) {
      expect(ActionLogEntrySchema.safeParse(log).success).toBe(true);
      expect(log.clientId).toBe(CLIENT_ID);
    }
  });

  it("executes all 5 M3 co-editor tools over encrypted WS and enforces destructive elevation on premiere_batch_execute", async () => {
    const harness = await createE2eHarness();
    await harness.pairClient(CLIENT_ID);

    const assetsRes = await harness.mcpClient.callTool({
      name: "premiere_list_installed_assets",
      arguments: { kinds: ["video_effect"] },
    });
    expect(assetsRes.isError).toBeFalsy();
    const assetsPayload = JSON.parse(getTextBlock(assetsRes.content as ToolResultContent)) as {
      totalCount: number;
    };
    expect(assetsPayload.totalCount).toBe(2);

    const liveRes = await harness.mcpClient.callTool({
      name: "premiere_get_live_context",
      arguments: {},
    });
    expect(liveRes.isError).toBeFalsy();
    const livePayload = JSON.parse(getTextBlock(liveRes.content as ToolResultContent)) as {
      hasActiveSequence: boolean;
      selectedVideoClips: Array<{ name: string }>;
    };
    expect(livePayload.hasActiveSequence).toBe(true);
    expect(livePayload.selectedVideoClips[0]?.name).toBe("ClipA.mp4");

    const inspectRes = await harness.mcpClient.callTool({
      name: "premiere_inspect_clip_effects",
      arguments: { target: { mediaType: "video", trackIndex: 0, clipIndex: 0 } },
    });
    expect(inspectRes.isError).toBeFalsy();
    const inspectPayload = JSON.parse(getTextBlock(inspectRes.content as ToolResultContent)) as {
      components: Array<{ displayName: string }>;
    };
    expect(inspectPayload.components[0]?.displayName).toBe("Sharpen");

    const mogrtRes = await harness.mcpClient.callTool({
      name: "premiere_place_mogrt",
      arguments: {
        mogrtPath: "C:\\mogrts\\LowerThird.mogrt",
        timeSec: 2,
        videoTrackOffset: 1,
        textParams: { Title: "Co-Editor" },
      },
    });
    expect(mogrtRes.isError).toBeFalsy();
    const mogrtPayload = JSON.parse(getTextBlock(mogrtRes.content as ToolResultContent)) as {
      updatedParams: string[];
    };
    expect(mogrtPayload.updatedParams).toEqual(["Title"]);

    // Benign batch runs in mutate tier
    const benignBatchRes = await harness.mcpClient.callTool({
      name: "premiere_batch_execute",
      arguments: {
        autoCheckpoint: true,
        steps: [
          {
            id: "m1",
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "Hook" },
          },
        ],
      },
    });
    expect(benignBatchRes.isError).toBeFalsy();
    const benignBatchPayload = JSON.parse(
      getTextBlock(benignBatchRes.content as ToolResultContent),
    ) as { ok: boolean; checkpointSequenceId: string };
    expect(benignBatchPayload.ok).toBe(true);
    expect(benignBatchPayload.checkpointSequenceId).toBe("seq-backup-batch");

    // Confirm Mode: batch containing destructive step MUST trigger destructive approval
    harness.runtime.setConfirmMutations(true);
    harness.runtime.setAllowDestructive(true);
    const pendingPromise = waitForPendingApproval(harness.runtime);
    const destructiveBatchPromise = harness.mcpClient.callTool({
      name: "premiere_batch_execute",
      arguments: {
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_TRACKS,
            params: { action: "delete", mediaType: "video", trackIndex: 1 },
          },
        ],
      },
    });
    const pending = await pendingPromise;
    expect(pending.method).toBe(PREMIERE_METHODS.BATCH_EXECUTE);
    expect(pending.tier).toBe("destructive");
    harness.runtime.resolveApproval(pending.requestId, "approve");
    const destructiveBatchRes = await destructiveBatchPromise;
    expect(destructiveBatchRes.isError).toBeFalsy();
  });
});
