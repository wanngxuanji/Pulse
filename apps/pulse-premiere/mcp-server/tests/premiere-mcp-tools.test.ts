import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  PREMIERE_METHODS,
  PULSE_EVENTS,
  PulseError,
  type BeatGridAnalysis,
  type LoudnessReport,
  type MediaProbeResult,
  type MediaProvenance,
  type PermissionTier,
  type RpcNotification,
  type SceneAnalysis,
  type SfxItem,
  type SfxSearchResult,
  type SilenceAnalysis,
  type TranscriptResult,
} from "@pulse/protocol";
import { writeVisionHandoffFile, type PulseAgentClient } from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../src/cli.js";
import {
  PREMIERE_LIVE_CONTEXT_RESOURCE_URI,
  createDefaultMediaServices,
  createPremiereAgentInvoker,
  createPremiereMcpServer,
  resolvePremiereToolTier,
  type PremiereMediaServices,
  type PremiereRpcInvoker,
} from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, "..", "src");

const EXPECTED_TOOL_NAMES = [
  "premiere_health_check",
  "premiere_get_project_state",
  "premiere_get_timeline_state",
  "premiere_checkpoint_sequence",
  "premiere_import_media",
  "premiere_create_sequence",
  "premiere_manage_tracks",
  "premiere_place_clips",
  "premiere_edit_clips",
  "premiere_razor_timeline",
  "premiere_set_clip_motion",
  "premiere_apply_effect_or_transition",
  "premiere_manage_markers",
  "premiere_create_caption_track",
  "premiere_capture_frame",
  "premiere_capture_clip",
  "premiere_export_sequence",
  "premiere_list_installed_assets",
  "premiere_get_live_context",
  "premiere_get_edit_context",
  "premiere_inspect_clip_effects",
  "premiere_place_mogrt",
  "premiere_batch_execute",
  "premiere_extract_project_style",
  "premiere_duck_music",
  "media_probe",
  "media_detect_silences",
  "media_detect_beats",
  "media_detect_scenes",
  "media_analyze_loudness",
  "media_search_sfx",
  "media_transcribe",
  "media_extract_reference_breakdown",
] as const;

type ToolResultContent = Array<
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown }
>;

const SAMPLE_PROVENANCE: MediaProvenance = {
  schemaVersion: 1,
  path: "C:\\Media\\interview.mp4",
  fingerprintSha256_64k: "a".repeat(64),
  sizeBytes: 1_048_576,
  mtimeMs: 1_735_300_000_000,
  durationSec: 12.0,
  fps: 30,
  timebase: { numerator: 30, denominator: 1 },
};

const SAMPLE_SFX_ITEM: SfxItem = {
  id: "cc0-whoosh-1",
  source: "cc0-manifest",
  name: "Whoosh Fast",
  tags: ["whoosh", "transition"],
  durationSec: 0.75,
  license: "CC0",
  downloadUrl: "https://example.com/sfx/whoosh.wav",
  sha256: "b".repeat(64),
};

function createMockMediaServices(
  overrides: Partial<PremiereMediaServices> = {},
): PremiereMediaServices {
  const probeResult: MediaProbeResult = {
    provenance: SAMPLE_PROVENANCE,
    formatName: "mov,mp4,m4a,3gp,3g2,mj2",
    width: 1920,
    height: 1080,
    videoCodec: "h264",
    audioCodec: "aac",
    audioSampleRate: 48_000,
    audioChannels: 2,
    hasVideo: true,
    hasAudio: true,
    warnings: [],
  };
  const silenceResult: SilenceAnalysis = {
    provenance: SAMPLE_PROVENANCE,
    thresholdDb: -35,
    minDurationSec: 0.4,
    keepMarginSec: 0.1,
    silenceRegions: [{ startSec: 2.0, endSec: 4.0, durationSec: 2.0, avgDb: -60 }],
    keepSegments: [
      { startSec: 0, endSec: 2.1, startFrame: 0, endFrame: 63 },
      { startSec: 3.9, endSec: 12.0, startFrame: 117, endFrame: 360 },
    ],
    warnings: [],
  };
  const beatResult: BeatGridAnalysis = {
    provenance: SAMPLE_PROVENANCE,
    bpm: 120,
    fps: 30,
    offsetSec: 0,
    beatsPerBar: 4,
    beats: [
      {
        index: 0,
        bar: 1,
        beat: 1,
        nominalSec: 0,
        snappedSec: 0,
        frame: 0,
        residualMs: 0,
        strength: 1,
        isDownbeat: true,
      },
    ],
    warnings: [],
  };
  const sceneResult: SceneAnalysis = {
    provenance: SAMPLE_PROVENANCE,
    method: "ffmpeg-select-scene",
    threshold: 0.35,
    cuts: [{ timestampSec: 6.0, frame: 180, confidence: 0.85 }],
    shots: [
      { index: 0, startSec: 0, endSec: 6.0, startFrame: 0, endFrame: 180 },
      { index: 1, startSec: 6.0, endSec: 12.0, startFrame: 180, endFrame: 360 },
    ],
    warnings: [],
  };
  const loudnessResult: LoudnessReport = {
    provenance: SAMPLE_PROVENANCE,
    integratedLufs: -15.8,
    truePeakDbtp: -1.4,
    loudnessRangeLu: 6.2,
    isClipping: false,
    blackLeadSec: 0,
    warnings: [],
  };
  const sfxSearchResult: SfxSearchResult = {
    items: [SAMPLE_SFX_ITEM],
    totalMatches: 1,
    warnings: [],
  };
  const transcriptResult: TranscriptResult = {
    provenance: SAMPLE_PROVENANCE,
    language: "en",
    backend: "faster-whisper",
    segments: [
      {
        index: 0,
        startSec: 0,
        endSec: 1.5,
        text: "Hello Pulse",
        words: [
          { word: "Hello", startSec: 0, endSec: 0.7, probability: 0.98 },
          { word: "Pulse", startSec: 0.8, endSec: 1.5, probability: 0.99 },
        ],
      },
    ],
    timingAdjustments: [],
    warnings: [],
  };

  return {
    probe: vi.fn(async () => probeResult),
    detectSilences: vi.fn(async () => silenceResult),
    detectBeats: vi.fn(async () => beatResult),
    detectScenes: vi.fn(async () => sceneResult),
    analyzeLoudness: vi.fn(async () => loudnessResult),
    searchSfx: vi.fn(async () => sfxSearchResult),
    downloadSfx: vi.fn(async () => ({ localPath: "C:\\SFX\\Whoosh-Fast.wav" })),
    transcribe: vi.fn(async () => transcriptResult),
    ...overrides,
  };
}

interface TestHarness {
  client: Client;
  invoker: PremiereRpcInvoker;
  invokeMock: ReturnType<typeof vi.fn>;
  emitNotification: (notification: RpcNotification) => void;
  mediaServices: PremiereMediaServices;
  close: () => Promise<void>;
}

const activeHarnesses: TestHarness[] = [];

async function createHarness(
  handler?: (
    method: string,
    params: unknown,
    opts: { tier: PermissionTier; timeoutMs?: number },
  ) => Promise<unknown>,
  mediaOverrides?: Partial<PremiereMediaServices>,
  opts?: { visionHandoffDir?: string },
): Promise<TestHarness> {
  const notificationListeners = new Set<(notification: RpcNotification) => void>();
  const invokeMock = vi.fn(
    async (method: string, params: unknown, opts: { tier: PermissionTier; timeoutMs?: number }) => {
      if (handler) {
        return await handler(method, params, opts);
      }
      return { ok: true };
    },
  );
  const invoker: PremiereRpcInvoker = {
    invoke: invokeMock as PremiereRpcInvoker["invoke"],
    onNotification(listener) {
      notificationListeners.add(listener);
      return () => {
        notificationListeners.delete(listener);
      };
    },
  };
  const mediaServices = createMockMediaServices(mediaOverrides);

  const server = createPremiereMcpServer({
    invoker,
    mediaServices,
    ...(opts?.visionHandoffDir !== undefined ? { visionHandoffDir: opts.visionHandoffDir } : {}),
  });
  const client = new Client({ name: "test-premiere-mcp-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const harness: TestHarness = {
    client,
    invoker,
    invokeMock,
    emitNotification: (notification) => {
      for (const listener of notificationListeners) {
        listener(notification);
      }
    },
    mediaServices,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
  activeHarnesses.push(harness);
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

function getTextBlock(content: ToolResultContent): string {
  const textBlock = content.find((c): c is { type: "text"; text: string } => c.type === "text");
  if (!textBlock) {
    throw new Error(`Expected text content block, got: ${JSON.stringify(content)}`);
  }
  return textBlock.text;
}

describe("@pulse/premiere-mcp tools", () => {
  it("registers all 33 exact tools with schemas and accurate MCP annotations", async () => {
    const { client } = await createHarness();
    const { tools } = await client.listTools();

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOL_NAMES].sort());
    expect(tools).toHaveLength(33);

    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description?.trim().length).toBeGreaterThan(10);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
    }

    // Discriminated union and superRefine schemas must advertise full JSON Schema properties
    const checkpointProps = Object.keys(
      byName.get("premiere_checkpoint_sequence")?.inputSchema.properties ?? {},
    ).sort();
    expect(checkpointProps).toEqual([
      "action",
      "backupBinName",
      "expectedUndoStackIndex",
      "label",
      "maxBackups",
      "sequenceId",
      "steps",
    ]);

    const editClipsProps = Object.keys(
      byName.get("premiere_edit_clips")?.inputSchema.properties ?? {},
    );
    expect(editClipsProps).toEqual(expect.arrayContaining(["action", "target", "startSec"]));

    const searchSfxProps = Object.keys(
      byName.get("media_search_sfx")?.inputSchema.properties ?? {},
    );
    expect(searchSfxProps).toEqual(
      expect.arrayContaining(["query", "downloadItemId", "targetDir", "allowedLicenses"]),
    );

    // Pure read-only tools
    const readOnlyNames = [
      "premiere_health_check",
      "premiere_get_project_state",
      "premiere_get_timeline_state",
      "premiere_capture_frame",
      "premiere_capture_clip",
      "premiere_list_installed_assets",
      "premiere_get_live_context",
      "premiere_get_edit_context",
      "premiere_inspect_clip_effects",
      "premiere_extract_project_style",
      "media_probe",
      "media_detect_silences",
      "media_detect_beats",
      "media_detect_scenes",
      "media_analyze_loudness",
      "media_transcribe",
      "media_extract_reference_breakdown",
    ];
    for (const name of readOnlyNames) {
      expect(byName.get(name)?.annotations?.readOnlyHint, `${name} readOnlyHint`).toBe(true);
    }

    // Tools capable of destructive actions advertise destructiveHint: true
    for (const name of [
      "premiere_checkpoint_sequence",
      "premiere_manage_tracks",
      "premiere_edit_clips",
      "premiere_apply_effect_or_transition",
      "premiere_batch_execute",
    ]) {
      expect(byName.get(name)?.annotations?.readOnlyHint, `${name} readOnlyHint`).toBe(false);
      expect(byName.get(name)?.annotations?.destructiveHint, `${name} destructiveHint`).toBe(true);
    }

    // Non-destructive mutating tools & media_search_sfx (which can download files)
    for (const name of [
      "premiere_import_media",
      "premiere_create_sequence",
      "premiere_place_clips",
      "premiere_razor_timeline",
      "premiere_set_clip_motion",
      "premiere_manage_markers",
      "premiere_create_caption_track",
      "premiere_export_sequence",
      "premiere_place_mogrt",
      "premiere_duck_music",
      "media_search_sfx",
    ]) {
      expect(byName.get(name)?.annotations?.readOnlyHint, `${name} readOnlyHint`).toBe(false);
      expect(byName.get(name)?.annotations?.idempotentHint, `${name} idempotentHint`).toBe(false);
    }
  });

  it("resolves dynamic permission tiers per-action matching PremiereCepHostAdapter", async () => {
    const responses = new Map<string, unknown>([
      [
        PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
        {
          action: "create",
          sourceSequenceId: "seq-1",
          checkpointSequenceId: "seq-backup-1",
          checkpointName: "_Pulse_Backups_1",
          videoTrackCount: 2,
          audioTrackCount: 2,
          clipCount: 3,
          undoStackIndex: 5,
        },
      ],
      [
        PREMIERE_METHODS.MANAGE_TRACKS,
        {
          sequenceId: "seq-1",
          action: "add",
          mediaType: "video",
          previousTrackCount: 2,
          currentTrackCount: 3,
        },
      ],
      [
        PREMIERE_METHODS.EDIT_CLIPS,
        {
          sequenceId: "seq-1",
          action: "remove",
          verified: true,
          clip: null,
          warnings: [],
        },
      ],
      [
        PREMIERE_METHODS.MANAGE_MARKERS,
        {
          sequenceId: "seq-1",
          action: "list",
          markers: [],
          marker: null,
        },
      ],
    ]);

    const { client, invokeMock } = await createHarness(async (method, params) => {
      if (
        method === PREMIERE_METHODS.CHECKPOINT_SEQUENCE &&
        (params as { action?: string }).action === "undo"
      ) {
        return {
          action: "undo",
          undoneSteps: 1,
          previousUndoStackIndex: 5,
          currentUndoStackIndex: 4,
        };
      }
      if (
        method === PREMIERE_METHODS.MANAGE_TRACKS &&
        (params as { action?: string }).action === "delete"
      ) {
        return {
          sequenceId: "seq-1",
          action: "delete",
          mediaType: "video",
          previousTrackCount: 3,
          currentTrackCount: 2,
          trackIndex: 2,
        };
      }
      if (
        method === PREMIERE_METHODS.MANAGE_MARKERS &&
        (params as { action?: string }).action === "add"
      ) {
        return {
          sequenceId: "seq-1",
          action: "add",
          markers: [{ guid: "m-1", timeSec: 1.5, durationSec: 0, name: "Beat 1", comments: "Cue" }],
          marker: { guid: "m-1", timeSec: 1.5, durationSec: 0, name: "Beat 1", comments: "Cue" },
        };
      }
      return responses.get(method);
    });

    await client.callTool({
      name: "premiere_checkpoint_sequence",
      arguments: { action: "create", label: "Pre-cut" },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      { action: "create", label: "Pre-cut" },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    await client.callTool({
      name: "premiere_checkpoint_sequence",
      arguments: { action: "undo", steps: 1, expectedUndoStackIndex: 5 },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      { action: "undo", steps: 1, expectedUndoStackIndex: 5 },
      { tier: "destructive", timeoutMs: 75_000 },
    );

    await client.callTool({
      name: "premiere_manage_tracks",
      arguments: { action: "add", mediaType: "video", count: 1 },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.MANAGE_TRACKS,
      { action: "add", mediaType: "video", count: 1 },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    await client.callTool({
      name: "premiere_manage_tracks",
      arguments: { action: "delete", mediaType: "video", trackIndex: 2 },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.MANAGE_TRACKS,
      { action: "delete", mediaType: "video", trackIndex: 2 },
      { tier: "destructive", timeoutMs: 75_000 },
    );

    await client.callTool({
      name: "premiere_edit_clips",
      arguments: {
        action: "remove",
        target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
      },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.EDIT_CLIPS,
      { action: "remove", target: { mediaType: "video", trackIndex: 0, clipIndex: 0 } },
      { tier: "destructive", timeoutMs: 75_000 },
    );

    await client.callTool({
      name: "premiere_manage_markers",
      arguments: { action: "list" },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.MANAGE_MARKERS,
      { action: "list" },
      { tier: "read", timeoutMs: 30_000 },
    );

    await client.callTool({
      name: "premiere_manage_markers",
      arguments: { action: "add", timeSec: 1.5, name: "Beat 1", comments: "Cue" },
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.MANAGE_MARKERS,
      { action: "add", timeSec: 1.5, name: "Beat 1", comments: "Cue" },
      { tier: "mutate", timeoutMs: 75_000 },
    );
  });

  it("executes M3 Premiere co-editor tools with accurate tiers (including batch destructive elevation)", async () => {
    const { client, invokeMock } = await createHarness(async (method) => {
      switch (method) {
        case PREMIERE_METHODS.LIST_INSTALLED_ASSETS:
          return {
            assets: [
              {
                kind: "video_effect",
                name: "Gaussian Blur",
                matchName: "Gaussian Blur",
                source: "qe",
                readOnly: false,
              },
            ],
            totalCount: 1,
            warnings: [],
          };
        case PREMIERE_METHODS.GET_LIVE_CONTEXT:
          return {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 10,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec: 2.5,
            playheadTicks: "635040000000",
            timecode: "00:00:02:15",
            selectedVideoClips: [],
            selectedAudioClips: [],
            undoStackIndex: 4,
          };
        case PREMIERE_METHODS.INSPECT_CLIP_EFFECTS:
          return {
            sequenceId: "seq-1",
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
          };
        case PREMIERE_METHODS.PLACE_MOGRT:
          return {
            sequenceId: "seq-1",
            mogrtPath: "C:\\mogrts\\Title.mogrt",
            videoTrackIndex: 1,
            clipIndex: 0,
            startSec: 2,
            endSec: 7,
            startTicks: "508032000000",
            endTicks: "1778112000000",
            updatedParams: ["Title"],
            availableControls: ["Title"],
            warnings: [],
          };
        case PREMIERE_METHODS.BATCH_EXECUTE:
          return {
            sequenceId: "seq-1",
            ok: true,
            checkpointSequenceId: null,
            totalSteps: 1,
            completedSteps: 1,
            failedStepIndex: null,
            receipts: [{ index: 0, method: PREMIERE_METHODS.MANAGE_MARKERS, ok: true }],
            warnings: [],
          };
        default:
          return {};
      }
    });

    const listRes = await client.callTool({
      name: "premiere_list_installed_assets",
      arguments: { kinds: ["video_effect"] },
    });
    expect(listRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
      { kinds: ["video_effect"], includeMogrtControls: true },
      { tier: "read", timeoutMs: 30_000 },
    );

    const liveRes = await client.callTool({
      name: "premiere_get_live_context",
      arguments: {},
    });
    expect(liveRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.GET_LIVE_CONTEXT,
      { includeEffects: true },
      { tier: "read", timeoutMs: 30_000 },
    );

    const inspectRes = await client.callTool({
      name: "premiere_inspect_clip_effects",
      arguments: { target: { mediaType: "video", trackIndex: 0, clipIndex: 0 } },
    });
    expect(inspectRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
      { target: { mediaType: "video", trackIndex: 0, clipIndex: 0 }, includePropertyValues: true },
      { tier: "read", timeoutMs: 30_000 },
    );

    const mogrtRes = await client.callTool({
      name: "premiere_place_mogrt",
      arguments: {
        mogrtPath: "C:\\mogrts\\Title.mogrt",
        timeSec: 2,
        videoTrackOffset: 1,
        textParams: { Title: "Hello" },
      },
    });
    expect(mogrtRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.PLACE_MOGRT,
      {
        mogrtPath: "C:\\mogrts\\Title.mogrt",
        timeSec: 2,
        videoTrackOffset: 1,
        audioTrackOffset: 0,
        textParams: { Title: "Hello" },
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // Benign batch -> mutate
    const benignBatch = await client.callTool({
      name: "premiere_batch_execute",
      arguments: {
        steps: [
          {
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 1, name: "Cut" },
          },
        ],
      },
    });
    expect(benignBatch.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.BATCH_EXECUTE,
      expect.objectContaining({ autoCheckpoint: false, stopOnError: true }),
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // Destructive batch (edit_clips remove) -> destructive
    const destructiveBatch = await client.callTool({
      name: "premiere_batch_execute",
      arguments: {
        steps: [
          {
            method: PREMIERE_METHODS.EDIT_CLIPS,
            params: {
              action: "remove",
              target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            },
          },
        ],
      },
    });
    expect(destructiveBatch.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      PREMIERE_METHODS.BATCH_EXECUTE,
      expect.objectContaining({ autoCheckpoint: false, stopOnError: true }),
      { tier: "destructive", timeoutMs: 75_000 },
    );

    // Nested batch_execute rejected before invoking host
    const callsBeforeNested = invokeMock.mock.calls.length;
    const nestedBatch = await client.callTool({
      name: "premiere_batch_execute",
      arguments: {
        steps: [{ method: PREMIERE_METHODS.BATCH_EXECUTE, params: {} }],
      },
    });
    expect(nestedBatch.isError).toBe(true);
    expect(getTextBlock(nestedBatch.content as ToolResultContent)).toContain(
      "cannot nest 'premiere.batch_execute'",
    );
    expect(invokeMock).toHaveBeenCalledTimes(callsBeforeNested);

    // Fail closed to destructive when action uses step-reference indirection ($...)
    for (const method of [
      PREMIERE_METHODS.EDIT_CLIPS,
      PREMIERE_METHODS.MANAGE_TRACKS,
      PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
      PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
    ]) {
      expect(resolvePremiereToolTier(method, { action: "$m.marker.name" })).toBe("destructive");
      expect(
        resolvePremiereToolTier(PREMIERE_METHODS.BATCH_EXECUTE, {
          steps: [{ method, params: { action: "$m.marker.name" } }],
        }),
      ).toBe("destructive");
    }
    expect(resolvePremiereToolTier(PREMIERE_METHODS.EDIT_CLIPS)).toBe("mutate");
    expect(resolvePremiereToolTier(PREMIERE_METHODS.MANAGE_TRACKS)).toBe("mutate");
    expect(resolvePremiereToolTier(PREMIERE_METHODS.CHECKPOINT_SEQUENCE)).toBe("mutate");
    expect(resolvePremiereToolTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION)).toBe("mutate");
    expect(
      resolvePremiereToolTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, { action: "apply" }),
    ).toBe("mutate");
    expect(
      resolvePremiereToolTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, { action: "set" }),
    ).toBe("mutate");
    expect(
      resolvePremiereToolTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, { action: "remove" }),
    ).toBe("destructive");
    expect(
      resolvePremiereToolTier(PREMIERE_METHODS.BATCH_EXECUTE, {
        steps: [
          {
            method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
            params: {
              kind: "effect",
              action: "remove",
              mediaType: "video",
              trackIndex: 0,
              clipIndex: 0,
              name: "Gaussian Blur",
            },
          },
        ],
      }),
    ).toBe("destructive");
  });

  it("emits native MCP image block and concise JSON metadata for premiere_capture_frame (inline fallback)", async () => {
    const fakeBase64 = Buffer.from("fake-premiere-png").toString("base64");
    const capturePayload = {
      mimeType: "image/png" as const,
      base64: fakeBase64,
      width: 1920,
      height: 1080,
      timeSec: 3.5,
      timecode: "00:00:03:15",
      sequenceName: "Main Edit",
      byteLength: 17,
    };

    const { client, invokeMock } = await createHarness(async () => capturePayload);
    const { tools } = await client.listTools();
    const captureTool = tools.find((t) => t.name === "premiere_capture_frame");
    expect(Object.keys(captureTool?.inputSchema.properties ?? {})).not.toContain("transferMode");

    const result = await client.callTool({
      name: "premiere_capture_frame",
      arguments: { sequenceId: "seq-1", timeSec: 3.5, format: "png" },
    });

    expect(result.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      PREMIERE_METHODS.CAPTURE_FRAME,
      { sequenceId: "seq-1", timeSec: 3.5, format: "png", transferMode: "file" },
      { tier: "read", timeoutMs: 45_000 },
    );

    const content = result.content as ToolResultContent;
    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toEqual({
      type: "image",
      mimeType: "image/png",
      data: fakeBase64,
    });

    const meta = JSON.parse(getTextBlock(content)) as Record<string, unknown>;
    expect(meta).toMatchObject({
      sequenceName: "Main Edit",
      timeSec: 3.5,
      timecode: "00:00:03:15",
      width: 1920,
      height: 1080,
      byteLength: 17,
    });
    expect(meta).not.toHaveProperty("base64");
    expect(meta).not.toHaveProperty("framePath");
  });

  it("consumes file-backed loopback vision handoff for premiere_capture_frame, unlinks temp file, omits framePath/base64 from JSON, and rejects tampered SHA-256", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-premiere-mcp-handoff-"));
    const handoffDir = path.join(tempRoot, "handoff");

    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      let createdFramePath = "";
      let tamperDigest = false;

      const { client, invokeMock } = await createHarness(
        async () => {
          const handoff = await writeVisionHandoffFile(pngBytes, {
            handoffDir,
            extension: "png",
            sweepStale: false,
          });
          createdFramePath = handoff.framePath;
          return {
            mimeType: "image/png" as const,
            framePath: handoff.framePath,
            sha256: tamperDigest ? "0".repeat(64) : handoff.sha256,
            width: 1920,
            height: 1080,
            timeSec: 4.25,
            timecode: "00:00:04:07",
            sequenceName: "Handoff Seq",
            byteLength: handoff.byteLength,
          };
        },
        undefined,
        { visionHandoffDir: handoffDir },
      );

      // 1. Valid file handoff
      const okRes = await client.callTool({
        name: "premiere_capture_frame",
        arguments: { sequenceId: "seq-1", timeSec: 4.25 },
      });
      expect(okRes.isError).toBeFalsy();
      expect(invokeMock).toHaveBeenCalledWith(
        PREMIERE_METHODS.CAPTURE_FRAME,
        { sequenceId: "seq-1", timeSec: 4.25, format: "png", transferMode: "file" },
        { tier: "read", timeoutMs: 45_000 },
      );

      const content = okRes.content as ToolResultContent;
      const imageBlock = content.find(
        (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
      );
      expect(imageBlock).toEqual({
        type: "image",
        mimeType: "image/png",
        data: pngBytes.toString("base64"),
      });

      const meta = JSON.parse(getTextBlock(content)) as Record<string, unknown>;
      expect(meta).toEqual({
        sequenceName: "Handoff Seq",
        timeSec: 4.25,
        timecode: "00:00:04:07",
        width: 1920,
        height: 1080,
        mimeType: "image/png",
        byteLength: pngBytes.byteLength,
      });
      expect(meta).not.toHaveProperty("base64");
      expect(meta).not.toHaveProperty("framePath");
      expect(meta).not.toHaveProperty("sha256");

      // Handoff file must be deleted after consumption
      await expect(fs.stat(createdFramePath)).rejects.toThrow();

      // 2. Tampered SHA-256 rejected with ERR_AUTH_INVALID and temp file cleaned up
      tamperDigest = true;
      const badRes = await client.callTool({
        name: "premiere_capture_frame",
        arguments: { sequenceId: "seq-1", timeSec: 4.25 },
      });
      expect(badRes.isError).toBe(true);
      expect(getTextBlock(badRes.content as ToolResultContent)).toContain("ERR_AUTH_INVALID");
      await expect(fs.stat(createdFramePath)).rejects.toThrow();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("emits JSON metadata (with clipPath, without base64 bloat) plus native MCP image block for premiere_capture_clip", async () => {
    const fakeFilmstripBase64 = Buffer.from("fake-filmstrip-png").toString("base64");
    const captureClipPayload = {
      sequenceName: "Main Edit",
      mode: "mp4" as const,
      startSec: 2,
      endSec: 7,
      durationSec: 5,
      width: 1920,
      height: 1080,
      clipPath: "C:\\Temp\\pulse-premiere-previews\\preview.mp4",
      mimeType: "video/mp4" as const,
      byteLength: 524_288,
      filmstrip: {
        mimeType: "image/png" as const,
        base64: fakeFilmstripBase64,
        width: 960,
        height: 540,
        times: [2, 3, 4, 5, 6, 7],
        byteLength: 18,
      },
      qa: {
        hasBlackFrames: false,
        blackFrameCount: 0,
        isClipping: false,
        integratedLufs: -15.4,
        truePeakDbtp: -1.6,
      },
      warnings: [],
    };

    const { client, invokeMock } = await createHarness(async () => captureClipPayload);
    const result = await client.callTool({
      name: "premiere_capture_clip",
      arguments: { sequenceId: "seq-1", startSec: 2, endSec: 7 },
    });

    expect(result.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      PREMIERE_METHODS.CAPTURE_CLIP,
      {
        sequenceId: "seq-1",
        startSec: 2,
        endSec: 7,
        durationSec: 5,
        includeFilmstrip: true,
        filmstripCount: 6,
        allowFilmstripFallback: true,
      },
      { tier: "read", timeoutMs: 95_000 },
    );

    const content = result.content as ToolResultContent;
    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toEqual({
      type: "image",
      mimeType: "image/png",
      data: fakeFilmstripBase64,
    });

    const rawText = getTextBlock(content);
    expect(rawText).not.toContain(fakeFilmstripBase64);
    const meta = JSON.parse(rawText) as Record<string, unknown>;
    expect(meta).toMatchObject({
      sequenceName: "Main Edit",
      mode: "mp4",
      clipPath: "C:\\Temp\\pulse-premiere-previews\\preview.mp4",
      byteLength: 524_288,
      qa: {
        hasBlackFrames: false,
        integratedLufs: -15.4,
      },
      filmstrip: {
        mimeType: "image/png",
        width: 960,
        height: 540,
        times: [2, 3, 4, 5, 6, 7],
        byteLength: 18,
      },
    });

    // Duration > 30s rejected before invoking host
    const callsBeforeInvalid = invokeMock.mock.calls.length;
    const invalidRes = await client.callTool({
      name: "premiere_capture_clip",
      arguments: { startSec: 0, endSec: 45 },
    });
    expect(invalidRes.isError).toBe(true);
    expect(getTextBlock(invalidRes.content as ToolResultContent)).toContain("30 seconds");
    expect(invokeMock).toHaveBeenCalledTimes(callsBeforeInvalid);

    // Without filmstrip (includeFilmstrip: false), emits only JSON metadata and no image block
    const noStripHarness = await createHarness(async () => ({
      sequenceName: "Main Edit",
      mode: "mp4" as const,
      startSec: 0,
      endSec: 4,
      durationSec: 4,
      width: 1920,
      height: 1080,
      clipPath: "C:\\Temp\\preview-nostrip.mp4",
      mimeType: "video/mp4" as const,
      byteLength: 1024,
      warnings: [],
    }));
    const noStripRes = await noStripHarness.client.callTool({
      name: "premiere_capture_clip",
      arguments: { startSec: 0, endSec: 4, includeFilmstrip: false },
    });
    expect(noStripRes.isError).toBeFalsy();
    const noStripContent = noStripRes.content as ToolResultContent;
    expect(noStripContent.some((c) => c.type === "image")).toBe(false);
    expect(JSON.parse(getTextBlock(noStripContent))).toMatchObject({
      clipPath: "C:\\Temp\\preview-nostrip.mp4",
      mode: "mp4",
    });
  });

  it("executes all 7 local media & SFX tools without touching the Premiere invoker", async () => {
    const { client, invokeMock, mediaServices } = await createHarness();

    const r1 = await client.callTool({
      name: "media_probe",
      arguments: { filePath: "C:\\Media\\interview.mp4" },
    });
    expect(r1.isError).toBeFalsy();
    expect(JSON.parse(getTextBlock(r1.content as ToolResultContent))).toMatchObject({
      hasVideo: true,
      hasAudio: true,
    });

    const r2 = await client.callTool({
      name: "media_detect_silences",
      arguments: {
        filePath: "C:\\Media\\interview.mp4",
        thresholdDb: -32,
        minDurationSec: 0.5,
        keepMarginSec: 0.12,
      },
    });
    expect(r2.isError).toBeFalsy();
    expect(mediaServices.detectSilences).toHaveBeenCalledWith("C:\\Media\\interview.mp4", {
      thresholdDb: -32,
      minDurationSec: 0.5,
      keepMarginSec: 0.12,
    });

    const r3 = await client.callTool({
      name: "media_detect_beats",
      arguments: { filePath: "C:\\Media\\track.wav", bpmHint: 120, beatsPerBar: 4 },
    });
    expect(r3.isError).toBeFalsy();
    expect(mediaServices.detectBeats).toHaveBeenCalledWith("C:\\Media\\track.wav", {
      bpmHint: 120,
      beatsPerBar: 4,
    });

    const r4 = await client.callTool({
      name: "media_detect_scenes",
      arguments: { filePath: "C:\\Media\\interview.mp4", threshold: 0.4, minSceneDurationSec: 1.0 },
    });
    expect(r4.isError).toBeFalsy();
    expect(mediaServices.detectScenes).toHaveBeenCalledWith("C:\\Media\\interview.mp4", {
      threshold: 0.4,
      minSceneDurationSec: 1.0,
    });

    const r5 = await client.callTool({
      name: "media_analyze_loudness",
      arguments: { filePath: "C:\\Media\\interview.mp4", blackLeadLookaheadSec: 2.0 },
    });
    expect(r5.isError).toBeFalsy();
    expect(mediaServices.analyzeLoudness).toHaveBeenCalledWith("C:\\Media\\interview.mp4", {
      blackLeadLookaheadSec: 2.0,
    });

    const r6 = await client.callTool({
      name: "media_transcribe",
      arguments: { filePath: "C:\\Media\\interview.mp4", model: "base", language: "en" },
    });
    expect(r6.isError).toBeFalsy();
    expect(mediaServices.transcribe).toHaveBeenCalledWith("C:\\Media\\interview.mp4", {
      model: "base",
      language: "en",
    });

    // Zero Premiere RPC calls for any local media tool
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("supports media_search_sfx search-only and search + downloadSfx flows", async () => {
    const { client, mediaServices, invokeMock } = await createHarness();

    // Search only
    const searchOnly = await client.callTool({
      name: "media_search_sfx",
      arguments: { query: "whoosh", allowedLicenses: ["CC0", "LOCAL"], limit: 5 },
    });
    expect(searchOnly.isError).toBeFalsy();
    expect(mediaServices.searchSfx).toHaveBeenCalledWith({
      query: "whoosh",
      allowedLicenses: ["CC0", "LOCAL"],
      limit: 5,
    });
    expect(mediaServices.downloadSfx).not.toHaveBeenCalled();
    const searchPayload = JSON.parse(getTextBlock(searchOnly.content as ToolResultContent)) as {
      search: SfxSearchResult;
      downloaded?: { localPath: string };
    };
    expect(searchPayload.search.items).toHaveLength(1);
    expect(searchPayload.downloaded).toBeUndefined();

    // Search + download matching item
    const searchAndDownload = await client.callTool({
      name: "media_search_sfx",
      arguments: {
        query: "whoosh",
        allowedLicenses: ["CC0"],
        downloadItemId: SAMPLE_SFX_ITEM.id,
        targetDir: "C:\\SFX",
        overwrite: true,
      },
    });
    expect(searchAndDownload.isError).toBeFalsy();
    expect(mediaServices.downloadSfx).toHaveBeenCalledWith(SAMPLE_SFX_ITEM, "C:\\SFX", {
      allowedLicenses: ["CC0"],
      overwrite: true,
    });
    const dlPayload = JSON.parse(getTextBlock(searchAndDownload.content as ToolResultContent)) as {
      search: SfxSearchResult;
      downloaded: { localPath: string };
    };
    expect(dlPayload.search.items[0]?.id).toBe(SAMPLE_SFX_ITEM.id);
    expect(dlPayload.downloaded).toEqual({ localPath: "C:\\SFX\\Whoosh-Fast.wav" });

    // Unknown downloadItemId returns ERR_INVALID_PARAMS without calling downloadSfx again
    const missingItem = await client.callTool({
      name: "media_search_sfx",
      arguments: {
        query: "whoosh",
        downloadItemId: "non-existent-id",
        targetDir: "C:\\SFX",
      },
    });
    expect(missingItem.isError).toBe(true);
    expect(getTextBlock(missingItem.content as ToolResultContent)).toContain("ERR_INVALID_PARAMS");
    expect(mediaServices.downloadSfx).toHaveBeenCalledTimes(1);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("formats actionable error hints for all 5 core error codes", async () => {
    const unreachable = await createHarness(async () => {
      throw new PulseError("ERR_HOST_UNREACHABLE", "Cannot connect to premiere panel");
    });
    const r1 = await unreachable.client.callTool({ name: "premiere_health_check", arguments: {} });
    expect(r1.isError).toBe(true);
    const t1 = getTextBlock(r1.content as ToolResultContent);
    expect(t1).toContain("ERR_HOST_UNREACHABLE");
    expect(t1).toContain("Window > Extensions > Pulse — Premiere Pro");

    const revoked = await createHarness(async () => {
      throw new PulseError("ERR_AUTH_REVOKED", "Credential revoked");
    });
    const r2 = await revoked.client.callTool({ name: "premiere_get_project_state", arguments: {} });
    expect(r2.isError).toBe(true);
    const t2 = getTextBlock(r2.content as ToolResultContent);
    expect(t2).toContain("ERR_AUTH_REVOKED");
    expect(t2.toLowerCase()).toContain("re-pair");

    const denied = await createHarness(async () => {
      throw new PulseError("ERR_PERMISSION_DENIED", "Rejected in panel");
    });
    const r3 = await denied.client.callTool({
      name: "premiere_edit_clips",
      arguments: {
        action: "remove",
        target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
      },
    });
    expect(r3.isError).toBe(true);
    const t3 = getTextBlock(r3.content as ToolResultContent);
    expect(t3).toContain("ERR_PERMISSION_DENIED");
    expect(t3.toLowerCase()).toContain("denied");

    const timedOut = await createHarness(async () => {
      throw new PulseError("ERR_APPROVAL_TIMEOUT", "Prompt expired");
    });
    const r4 = await timedOut.client.callTool({
      name: "premiere_razor_timeline",
      arguments: { timeSec: 2.0 },
    });
    expect(r4.isError).toBe(true);
    const t4 = getTextBlock(r4.content as ToolResultContent);
    expect(t4).toContain("ERR_APPROVAL_TIMEOUT");
    expect(t4.toLowerCase()).toContain("timed out");

    const missingDep = await createHarness(undefined, {
      transcribe: vi.fn(async () => {
        throw new PulseError("ERR_DEPENDENCY_MISSING", "faster-whisper is not installed");
      }),
      probe: vi.fn(async () => {
        throw new PulseError("ERR_DEPENDENCY_MISSING", "ffprobe executable not found");
      }),
    });
    const r5 = await missingDep.client.callTool({
      name: "media_transcribe",
      arguments: { filePath: "C:\\Media\\voice.wav" },
    });
    expect(r5.isError).toBe(true);
    const t5 = getTextBlock(r5.content as ToolResultContent);
    expect(t5).toContain("ERR_DEPENDENCY_MISSING");
    expect(t5).toContain("pip install faster-whisper");

    const r6 = await missingDep.client.callTool({
      name: "media_probe",
      arguments: { filePath: "C:\\Media\\clip.mp4" },
    });
    expect(r6.isError).toBe(true);
    const t6 = getTextBlock(r6.content as ToolResultContent);
    expect(t6).toContain("ERR_DEPENDENCY_MISSING");
    expect(t6).toContain("FFmpeg");
  });

  it("rejects invalid Premiere and SFX parameters before calling host or media services", async () => {
    const { client, invokeMock, mediaServices } = await createHarness();

    const badSub = await client.callTool({
      name: "premiere_import_media",
      arguments: { files: ["C:\\Subs\\captions.ass"] },
    });
    expect(badSub.isError).toBe(true);
    expect(getTextBlock(badSub.content as ToolResultContent)).toContain(".ass/.ssa");

    const badPreset = await client.callTool({
      name: "premiere_export_sequence",
      arguments: { outputPath: "C:\\Out\\final.mp4", presetPath: "relative/preset.epr" },
    });
    expect(badPreset.isError).toBe(true);
    expect(getTextBlock(badPreset.content as ToolResultContent)).toContain(".epr");

    const badUndo = await client.callTool({
      name: "premiere_checkpoint_sequence",
      arguments: { action: "undo", steps: 1 },
    });
    expect(badUndo.isError).toBe(true);
    expect(getTextBlock(badUndo.content as ToolResultContent)).toContain("ERR_INVALID_PARAMS");

    const badSfxDownload = await client.callTool({
      name: "media_search_sfx",
      arguments: { query: "whoosh", downloadItemId: "cc0-whoosh-1" },
    });
    expect(badSfxDownload.isError).toBe(true);
    expect(getTextBlock(badSfxDownload.content as ToolResultContent)).toContain(
      "ERR_INVALID_PARAMS",
    );

    expect(invokeMock).not.toHaveBeenCalled();
    expect(mediaServices.searchSfx).not.toHaveBeenCalled();
    expect(mediaServices.downloadSfx).not.toHaveBeenCalled();
  });

  it("createDefaultMediaServices indexes local SFX directories from PULSE_SFX_DIRS", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-premiere-sfx-"));
    try {
      await fs.writeFile(path.join(tempDir, "cinematic-riser.wav"), Buffer.from("RIFF0000WAVE"));
      const services = createDefaultMediaServices({ PULSE_SFX_DIRS: tempDir });
      const res = await services.searchSfx({
        query: "riser",
        allowedLicenses: ["LOCAL"],
        limit: 5,
      });
      expect(res.totalMatches).toBe(1);
      expect(res.items[0]?.name).toBe("cinematic-riser");
      expect(res.items[0]?.license).toBe("LOCAL");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("createPremiereAgentInvoker retries read ONCE on ERR_HOST_UNREACHABLE and NEVER retries mutate/destructive", async () => {
    // 1. Read retries once
    const readConnect = vi.fn(async () => {});
    const readRequest = vi
      .fn()
      .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "Socket dropped"))
      .mockResolvedValueOnce({ ok: true });

    const readInvoker = createPremiereAgentInvoker({
      client: { connect: readConnect, request: readRequest } as unknown as PulseAgentClient,
    });
    expect(await readInvoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" })).toEqual({
      ok: true,
    });
    expect(readConnect).toHaveBeenCalledTimes(2);
    expect(readRequest).toHaveBeenCalledTimes(2);

    // 2. Mutate & Destructive NEVER auto-retry, but mark disconnected for next explicit call
    for (const tier of ["mutate", "destructive"] as const) {
      const connect = vi.fn(async () => {});
      const request = vi
        .fn()
        .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "Mid-flight disconnect"))
        .mockResolvedValueOnce({ ok: true });

      const invoker = createPremiereAgentInvoker({
        client: { connect, request } as unknown as PulseAgentClient,
      });

      await expect(
        invoker.invoke(PREMIERE_METHODS.RAZOR_TIMELINE, { timeSec: 1 }, { tier }),
      ).rejects.toMatchObject({ code: "ERR_HOST_UNREACHABLE" });
      expect(connect).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);

      // Next explicit call reconnects cleanly
      expect(
        await invoker.invoke(PREMIERE_METHODS.RAZOR_TIMELINE, { timeSec: 2 }, { tier }),
      ).toEqual({ ok: true });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledTimes(2);
    }
  });

  it("tracks connection generations and resets on ERR_AUTH_REVOKED and non-read ERR_TIMEOUT", async () => {
    const connect = vi.fn(async () => {});
    let rejectFirst!: (err: PulseError) => void;
    let rejectSecond!: (err: PulseError) => void;
    let started = 0;
    let markBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      markBoth = resolve;
    });

    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
            started += 1;
            if (started === 2) markBoth();
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecond = reject;
            started += 1;
            if (started === 2) markBoth();
          }),
      )
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({ ok: 2 })
      .mockRejectedValueOnce(new PulseError("ERR_TIMEOUT", "Mutate timeout"))
      .mockResolvedValueOnce({ ok: 3 })
      .mockRejectedValueOnce(new PulseError("ERR_AUTH_REVOKED", "Revoked"))
      .mockResolvedValueOnce({ ok: 4 });

    const invoker = createPremiereAgentInvoker({
      client: { connect, request } as unknown as PulseAgentClient,
    });

    const p1 = invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" });
    const p2 = invoker.invoke(PREMIERE_METHODS.GET_PROJECT_STATE, {}, { tier: "read" });
    await bothStarted;

    rejectFirst(new PulseError("ERR_HOST_UNREACHABLE", "drop 1"));
    expect(await p1).toEqual({ ok: 1 });
    expect(connect).toHaveBeenCalledTimes(2);

    // Stale failure from gen 1 must not trigger a 3rd connect
    rejectSecond(new PulseError("ERR_HOST_UNREACHABLE", "drop 2"));
    expect(await p2).toEqual({ ok: 2 });
    expect(connect).toHaveBeenCalledTimes(2);

    // Mutate timeout resets connected state
    await expect(
      invoker.invoke(PREMIERE_METHODS.RAZOR_TIMELINE, { timeSec: 1 }, { tier: "mutate" }),
    ).rejects.toMatchObject({ code: "ERR_TIMEOUT" });
    expect(
      await invoker.invoke(PREMIERE_METHODS.RAZOR_TIMELINE, { timeSec: 2 }, { tier: "mutate" }),
    ).toEqual({ ok: 3 });
    expect(connect).toHaveBeenCalledTimes(3);

    // Auth revocation resets connected state without auto-retrying
    await expect(
      invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" }),
    ).rejects.toMatchObject({ code: "ERR_AUTH_REVOKED" });
    expect(await invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" })).toEqual({
      ok: 4,
    });
    expect(connect).toHaveBeenCalledTimes(4);
  });

  it("resets connected = false when a read retry fails with ERR_HOST_UNREACHABLE or ERR_AUTH_REVOKED so the next call reconnects", async () => {
    const connect = vi.fn(async () => {});
    const request = vi
      .fn()
      // Call 1: initial read fails with ERR_HOST_UNREACHABLE -> retry also fails with ERR_HOST_UNREACHABLE
      .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "drop initial"))
      .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "drop retry"))
      // Call 2: reconnects cleanly and succeeds
      .mockResolvedValueOnce({ ok: "recovered-after-unreachable" })
      // Call 3: initial read fails with ERR_HOST_UNREACHABLE -> retry fails with ERR_AUTH_REVOKED
      .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "drop before revoke"))
      .mockRejectedValueOnce(new PulseError("ERR_AUTH_REVOKED", "revoked on retry"))
      // Call 4: reconnects cleanly and succeeds
      .mockResolvedValueOnce({ ok: "recovered-after-revoked" });

    const invoker = createPremiereAgentInvoker({
      client: { connect, request } as unknown as PulseAgentClient,
    });

    await expect(
      invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" }),
    ).rejects.toMatchObject({ code: "ERR_HOST_UNREACHABLE", message: "drop retry" });
    expect(connect).toHaveBeenCalledTimes(2);

    // Must reconnect (3rd connect) because failed read retry reset connected = false
    expect(await invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" })).toEqual({
      ok: "recovered-after-unreachable",
    });
    expect(connect).toHaveBeenCalledTimes(3);

    await expect(
      invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" }),
    ).rejects.toMatchObject({ code: "ERR_AUTH_REVOKED", message: "revoked on retry" });
    expect(connect).toHaveBeenCalledTimes(4);

    // Must reconnect (5th connect) because ERR_AUTH_REVOKED during retry reset connected = false
    expect(await invoker.invoke(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" })).toEqual({
      ok: "recovered-after-revoked",
    });
    expect(connect).toHaveBeenCalledTimes(5);
  });

  it("parses CLI arguments cleanly with env precedence and validation errors", () => {
    expect(parseCliArgs([], {})).toEqual({ clientId: "mcp-client" });

    expect(
      parseCliArgs([], {
        PULSE_CLIENT_ID: "antigravity",
        PULSE_DISCOVERY_FILE: "C:\\Pulse\\endpoints.json",
      }),
    ).toEqual({
      clientId: "antigravity",
      discoveryFilePath: "C:\\Pulse\\endpoints.json",
    });

    expect(
      parseCliArgs(["--client-id", "claude-code", "--discovery-file=D:\\ep.json"], {
        PULSE_CLIENT_ID: "env-agent",
      }),
    ).toEqual({
      clientId: "claude-code",
      discoveryFilePath: "D:\\ep.json",
    });

    expect(() => parseCliArgs(["--client-id", "../bad"], {})).toThrow(/Invalid clientId/);
    expect(() => parseCliArgs(["--client-id"], {})).toThrow(/Missing value for --client-id/);
    expect(() => parseCliArgs(["--unknown"], {})).toThrow(/Unknown option: --unknown/);
  });

  it("never writes to process.stdout during tool execution or in src/ files", async () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const { client } = await createHarness(async () => ({
        ok: true,
        appVersion: "25.1.0",
        qeEnabled: true,
        hasActiveProject: true,
        activeSequenceName: "Main",
        activeSequenceId: "seq-1",
        undoStackIndex: 1,
      }));
      await client.callTool({ name: "premiere_health_check", arguments: {} });
      await client.callTool({
        name: "media_probe",
        arguments: { filePath: "C:\\Media\\interview.mp4" },
      });
      expect(stdoutSpy).not.toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
    }

    const entries = await fs.readdir(SRC_DIR, { withFileTypes: true });
    const tsFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".ts"));
    expect(tsFiles.length).toBeGreaterThan(0);

    for (const file of tsFiles) {
      const content = await fs.readFile(path.join(SRC_DIR, file.name), "utf8");
      expect(content, `${file.name} must not call console.log(`).not.toMatch(/\bconsole\.log\s*\(/);
      expect(content, `${file.name} must not call process.stdout.write(`).not.toMatch(
        /\bprocess\.stdout\.write\s*\(/,
      );
    }
  });

  it("executes premiere_extract_project_style (read-only) and media_extract_reference_breakdown (local read-only)", async () => {
    const { client, invokeMock, mediaServices } = await createHarness(async (method) => {
      if (method === PREMIERE_METHODS.GET_PROJECT_STATE) {
        return {
          projectName: "Demo.prproj",
          projectPath: "C:\\Projects\\Demo.prproj",
          activeSequence: {
            sequenceId: "seq-1",
            name: "Main",
            width: 1920,
            height: 1080,
            frameRate: 30,
            timebaseTicks: "8467200000",
            durationSec: 10,
            videoTrackCount: 1,
            audioTrackCount: 1,
          },
          sequences: [],
          items: [],
          totalItems: 0,
        };
      }
      if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
        return {
          sequence: {
            sequenceId: "seq-1",
            name: "Main",
            width: 1920,
            height: 1080,
            frameRate: 30,
            timebaseTicks: "8467200000",
            durationSec: 10,
            videoTrackCount: 1,
            audioTrackCount: 1,
          },
          playheadSec: 0,
          playheadTicks: "0",
          videoTracks: [
            {
              index: 0,
              mediaType: "video",
              name: "V1",
              muted: false,
              locked: false,
              clips: [
                {
                  clipIndex: 0,
                  name: "A.mp4",
                  startSec: 0,
                  endSec: 4,
                  startTicks: "0",
                  endTicks: "1016064000000",
                  inPointSec: 0,
                  outPointSec: 4,
                  disabled: false,
                  effects: ["Lumetri Color"],
                },
                {
                  clipIndex: 1,
                  name: "B.mp4",
                  startSec: 4,
                  endSec: 10,
                  startTicks: "1016064000000",
                  endTicks: "2540160000000",
                  inPointSec: 0,
                  outPointSec: 6,
                  disabled: false,
                  effects: ["Lumetri Color"],
                },
              ],
            },
          ],
          audioTracks: [],
          markers: [],
          undoStackIndex: 2,
        };
      }
      if (method === PREMIERE_METHODS.INSPECT_CLIP_EFFECTS) {
        return {
          sequenceId: "seq-1",
          clipName: "A.mp4",
          mediaType: "video",
          trackIndex: 0,
          clipIndex: 0,
          components: [
            {
              index: 0,
              displayName: "Lumetri Color",
              matchName: "AE.ADBE Lumetri",
              properties: [],
            },
          ],
          warnings: [],
        };
      }
      return {};
    });

    const styleRes = await client.callTool({
      name: "premiere_extract_project_style",
      arguments: { sequenceId: "seq-1", inspectClipEffects: true, maxInspectedClips: 1 },
    });
    expect(styleRes.isError).toBeFalsy();
    const styleJson = JSON.parse(getTextBlock(styleRes.content as ToolResultContent));
    expect(styleJson).toMatchObject({
      app: "premiere",
      projectName: "Demo.prproj",
      durationSec: 10,
      pacing: { clipCount: 2, averageShotLengthSec: 5 },
      effectFrequencies: [{ name: "Lumetri Color", matchName: "AE.ADBE Lumetri", count: 2 }],
    });
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(invokeMock).toHaveBeenNthCalledWith(
      1,
      PREMIERE_METHODS.GET_PROJECT_STATE,
      expect.any(Object),
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      PREMIERE_METHODS.GET_TIMELINE_STATE,
      expect.objectContaining({ sequenceId: "seq-1" }),
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
      expect.objectContaining({
        sequenceId: "seq-1",
        target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
      }),
      { tier: "read", timeoutMs: 30_000 },
    );

    const callsBeforeMedia = invokeMock.mock.calls.length;
    const refRes = await client.callTool({
      name: "media_extract_reference_breakdown",
      arguments: { mediaPath: "C:\\Media\\interview.mp4" },
    });
    expect(refRes.isError).toBeFalsy();
    const refJson = JSON.parse(getTextBlock(refRes.content as ToolResultContent));
    expect(refJson).toMatchObject({
      hasVideo: true,
      hasAudio: true,
      scenes: { cutCount: 1, shotCount: 2 },
      rhythm: { bpm: 120 },
      loudness: { integratedLufs: -15.8 },
    });
    expect(invokeMock).toHaveBeenCalledTimes(callsBeforeMedia);
    expect(mediaServices.probe).toHaveBeenCalledWith("C:\\Media\\interview.mp4");
  });

  it("emits tuple-free JSON Schemas (no prefixItems or array-typed items) for full Gemini/Antigravity MCP compatibility", async () => {
    const { client } = await createHarness();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(33);

    const editCtxTool = tools.find((t) => t.name === "premiere_get_edit_context");
    expect(Object.keys(editCtxTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "includeClipEffects",
      "maxSelectedInspect",
      "sequenceId",
      "windowSec",
    ]);

    const hasTupleSchema = (node: unknown): boolean => {
      if (node === null || typeof node !== "object") return false;
      if (Array.isArray(node)) return node.some((item) => hasTupleSchema(item));
      const record = node as Record<string, unknown>;
      if ("prefixItems" in record) return true;
      if (Array.isArray(record.items)) return true;
      return Object.values(record).some((val) => hasTupleSchema(val));
    };

    const offending = tools.filter((t) => hasTupleSchema(t.inputSchema)).map((t) => t.name);
    expect(offending).toEqual([]);
  });

  it("executes premiere_get_edit_context as read tier and returns validated compound context", async () => {
    const { client, invokeMock } = await createHarness(async (method) => {
      if (method === PREMIERE_METHODS.GET_EDIT_CONTEXT) {
        return {
          liveContext: {
            hasActiveSequence: true,
            sequence: {
              sequenceId: "seq-1",
              name: "Main Edit",
              width: 1920,
              height: 1080,
              frameRate: 30,
              timebaseTicks: "8467200000",
              durationSec: 20,
              videoTrackCount: 1,
              audioTrackCount: 1,
            },
            playheadSec: 5,
            playheadTicks: "1270080000000",
            timecode: "00:00:05:00",
            selectedVideoClips: [],
            selectedAudioClips: [],
            undoStackIndex: 3,
          },
          windowStartSec: 0,
          windowEndSec: 10,
          nearbyClips: [],
          selectedClipEffects: [],
          truncatedClips: false,
          truncatedEffects: false,
        };
      }
      return {};
    });

    const res = await client.callTool({
      name: "premiere_get_edit_context",
      arguments: { windowSec: 5, maxSelectedInspect: 3 },
    });
    expect(res.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      PREMIERE_METHODS.GET_EDIT_CONTEXT,
      { windowSec: 5, maxSelectedInspect: 3, includeClipEffects: true },
      { tier: "read", timeoutMs: 30_000 },
    );
    const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
    expect(body).toMatchObject({
      windowStartSec: 0,
      windowEndSec: 10,
      truncatedClips: false,
      truncatedEffects: false,
    });
  });

  it("exposes MCP Resource pulse://premiere/live-context and forwards live-context push notifications to notifications/resources/updated", async () => {
    const { client, invokeMock, emitNotification } = await createHarness(async (method) => {
      if (method === PREMIERE_METHODS.GET_LIVE_CONTEXT) {
        return {
          hasActiveSequence: true,
          sequence: {
            sequenceId: "seq-1",
            name: "Main Edit",
            width: 1920,
            height: 1080,
            frameRate: 30,
            timebaseTicks: "8467200000",
            durationSec: 15,
            videoTrackCount: 1,
            audioTrackCount: 1,
          },
          playheadSec: 4,
          playheadTicks: "1016064000000",
          timecode: "00:00:04:00",
          selectedVideoClips: [],
          selectedAudioClips: [],
          undoStackIndex: 7,
        };
      }
      return {};
    });

    const listed = await client.listResources();
    expect(listed.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri: PREMIERE_LIVE_CONTEXT_RESOURCE_URI,
          mimeType: "application/json",
        }),
      ]),
    );

    const readRes = await client.readResource({ uri: PREMIERE_LIVE_CONTEXT_RESOURCE_URI });
    expect(invokeMock).toHaveBeenCalledWith(
      PREMIERE_METHODS.GET_LIVE_CONTEXT,
      { includeEffects: true },
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(readRes.contents).toHaveLength(1);
    const firstContent = readRes.contents[0] as { uri: string; mimeType?: string; text?: string };
    expect(firstContent.uri).toBe(PREMIERE_LIVE_CONTEXT_RESOURCE_URI);
    expect(firstContent.mimeType).toBe("application/json");
    expect(JSON.parse(firstContent.text ?? "{}")).toMatchObject({
      hasActiveSequence: true,
      timecode: "00:00:04:00",
    });

    const updatedUris: string[] = [];
    let markUpdated!: () => void;
    const gotUpdate = new Promise<void>((resolve) => {
      markUpdated = resolve;
    });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, (notif) => {
      updatedUris.push(notif.params.uri);
      markUpdated();
    });

    emitNotification({
      jsonrpc: "2.0",
      method: PULSE_EVENTS.LIVE_CONTEXT_UPDATED,
      params: { liveContext: { app: "premiere", timecode: "00:00:06:00" } },
    });

    await gotUpdate;
    expect(updatedUris).toEqual([PREMIERE_LIVE_CONTEXT_RESOURCE_URI]);

    // Also verify createPremiereAgentInvoker delegates onNotification cleanly
    const unsubscribeMock = vi.fn();
    const onNotificationMock = vi.fn(() => unsubscribeMock);
    const wiredInvoker = createPremiereAgentInvoker({
      client: {
        connect: vi.fn(async () => {}),
        request: vi.fn(async () => ({})),
        onNotification: onNotificationMock,
      } as unknown as PulseAgentClient,
    });
    const cb = vi.fn();
    const unsub = wiredInvoker.onNotification?.(cb);
    expect(onNotificationMock).toHaveBeenCalledWith(cb);
    unsub?.();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it("emits MCP notifications/progress (0 -> 100) for premiere_capture_clip and premiere_batch_execute when progressToken is provided", async () => {
    const fakeFilmstripBase64 = Buffer.from("fake-filmstrip").toString("base64");
    const { client } = await createHarness(async (method) => {
      if (method === PREMIERE_METHODS.CAPTURE_CLIP) {
        return {
          sequenceName: "Main Edit",
          mode: "filmstrip_fallback",
          startSec: 0,
          endSec: 5,
          durationSec: 5,
          width: 1920,
          height: 1080,
          clipPath: null,
          mimeType: "image/png",
          byteLength: 14,
          filmstrip: {
            mimeType: "image/png",
            base64: fakeFilmstripBase64,
            width: 960,
            height: 540,
            times: [0, 2.5, 5],
            byteLength: 14,
          },
          warnings: [],
        };
      }
      if (method === PREMIERE_METHODS.BATCH_EXECUTE) {
        return {
          sequenceId: "seq-1",
          ok: true,
          checkpointSequenceId: null,
          totalSteps: 1,
          completedSteps: 1,
          failedStepIndex: null,
          receipts: [{ index: 0, method: PREMIERE_METHODS.MANAGE_MARKERS, ok: true }],
          warnings: [],
        };
      }
      return {};
    });

    const captureProgress: Array<{ progress: number; total?: number; message?: string }> = [];
    const captureRes = await client.callTool(
      { name: "premiere_capture_clip", arguments: { startSec: 0, durationSec: 5 } },
      undefined,
      {
        onprogress: (p) => {
          captureProgress.push({ progress: p.progress, total: p.total, message: p.message });
        },
      },
    );
    expect(captureRes.isError).toBeFalsy();
    expect(captureProgress).toHaveLength(2);
    expect(captureProgress[0]).toMatchObject({ progress: 0, total: 100 });
    expect(captureProgress[1]).toMatchObject({ progress: 100, total: 100 });

    const batchProgress: Array<{ progress: number; total?: number; message?: string }> = [];
    const batchRes = await client.callTool(
      {
        name: "premiere_batch_execute",
        arguments: {
          steps: [{ method: PREMIERE_METHODS.MANAGE_MARKERS, params: { action: "list" } }],
        },
      },
      undefined,
      {
        onprogress: (p) => {
          batchProgress.push({ progress: p.progress, total: p.total, message: p.message });
        },
      },
    );
    expect(batchRes.isError).toBeFalsy();
    expect(batchProgress).toHaveLength(2);
    expect(batchProgress[0]).toMatchObject({ progress: 0, total: 100 });
    expect(batchProgress[1]).toMatchObject({ progress: 100, total: 100 });
  });

  describe("premiere_duck_music (Review Focus #3)", () => {
    const makeTimelineState = (
      clipStartSec = 0,
      clipEndSec = 15,
      inPointSec = 2,
      outPointSec = 17,
    ) => ({
      sequence: {
        sequenceId: "seq-1",
        name: "Main Edit",
        width: 1920,
        height: 1080,
        frameRate: 30,
        timebaseTicks: "8467200000",
        durationSec: 20,
        videoTrackCount: 1,
        audioTrackCount: 2,
      },
      playheadSec: 0,
      playheadTicks: "0",
      videoTracks: [],
      audioTracks: [
        {
          index: 0,
          mediaType: "audio",
          name: "A1 Dialogue",
          muted: false,
          locked: false,
          clips: [],
        },
        {
          index: 1,
          mediaType: "audio",
          name: "A2 Music",
          muted: false,
          locked: false,
          clips: [
            {
              clipIndex: 0,
              name: "BackgroundMusic.wav",
              nodeId: "node-bgm-1",
              mediaPath: "C:\\Media\\BackgroundMusic.wav",
              startSec: clipStartSec,
              endSec: clipEndSec,
              startTicks: String(BigInt(Math.round(clipStartSec * 1000)) * 254_016_000n),
              endTicks: String(BigInt(Math.round(clipEndSec * 1000)) * 254_016_000n),
              inPointSec,
              outPointSec,
              disabled: false,
              effects: ["Volume"],
            },
          ],
        },
      ],
      markers: [],
      undoStackIndex: 2,
    });

    it("supports dryRun: true without calling SET_CLIP_MOTION", async () => {
      const { client, invokeMock } = await createHarness(async (method) => {
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          return makeTimelineState(0, 15, 2, 17);
        }
        throw new Error(`Unexpected RPC call: ${method}`);
      });

      const res = await client.callTool({
        name: "premiere_duck_music",
        arguments: {
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          speechRegions: [{ startSec: 3.0, endSec: 6.0 }],
          dryRun: true,
        },
      });

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
      expect(body).toMatchObject({
        dryRun: true,
        sequenceId: "seq-1",
        clipName: "BackgroundMusic.wav",
        trackIndex: 1,
        clipIndex: 0,
        mergedSpeechRegionCount: 1,
        keyframeCount: 4,
        applied: false,
      });
      expect(body.keyframes).toHaveLength(4);
      expect(invokeMock).toHaveBeenCalledTimes(1);
      expect(invokeMock).toHaveBeenCalledWith(
        PREMIERE_METHODS.GET_TIMELINE_STATE,
        expect.objectContaining({ includeMarkers: false, includeEffects: false }),
        { tier: "read", timeoutMs: 30_000 },
      );
    });

    it("applies volumeDb keyframes via SET_CLIP_MOTION when dryRun: false", async () => {
      const { client, invokeMock } = await createHarness(async (method) => {
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          return makeTimelineState(0, 15, 2, 17);
        }
        if (method === PREMIERE_METHODS.SET_CLIP_MOTION) {
          return {
            sequenceId: "seq-1",
            updated: [
              {
                index: 0,
                mediaType: "audio",
                trackIndex: 1,
                updatedProperties: ["volumeDb"],
                keyframesSet: 4,
              },
            ],
            warnings: [],
          };
        }
        return {};
      });

      const res = await client.callTool({
        name: "premiere_duck_music",
        arguments: {
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          speechRegions: [{ startSec: 3.0, endSec: 6.0 }],
          normalDb: 0,
          duckDb: -16,
          interpolation: "linear",
          dryRun: false,
        },
      });

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
      expect(body).toMatchObject({
        dryRun: false,
        applied: true,
        keyframeCount: 4,
        mergedSpeechRegionCount: 1,
      });
      expect(invokeMock).toHaveBeenCalledWith(
        PREMIERE_METHODS.SET_CLIP_MOTION,
        {
          sequenceId: "seq-1",
          items: [
            {
              target: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
              keyframes: [
                { property: "volumeDb", timeOffsetSec: 2.65, value: 0, interpolation: "linear" },
                { property: "volumeDb", timeOffsetSec: 2.9, value: -16, interpolation: "linear" },
                { property: "volumeDb", timeOffsetSec: 6.25, value: -16, interpolation: "linear" },
                { property: "volumeDb", timeOffsetSec: 6.65, value: 0, interpolation: "linear" },
              ],
            },
          ],
        },
        { tier: "mutate", timeoutMs: 75_000 },
      );
    });

    it("auto-runs detectSilences when dialogueMediaPath is provided", async () => {
      const { client, invokeMock, mediaServices } = await createHarness(async (method) => {
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          return makeTimelineState(0, 15, 0, 15);
        }
        if (method === PREMIERE_METHODS.SET_CLIP_MOTION) {
          return {
            sequenceId: "seq-1",
            updated: [
              {
                index: 0,
                mediaType: "audio",
                trackIndex: 1,
                updatedProperties: ["volumeDb"],
                keyframesSet: 6,
              },
            ],
            warnings: [],
          };
        }
        return {};
      });

      const res = await client.callTool({
        name: "premiere_duck_music",
        arguments: {
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          dialogueMediaPath: "C:\\Media\\interview.mp4",
          silenceThresholdDb: -30,
          silenceMinDurationSec: 0.4,
        },
      });

      expect(res.isError).toBeFalsy();
      expect(mediaServices.detectSilences).toHaveBeenCalledWith("C:\\Media\\interview.mp4", {
        thresholdDb: -30,
        minDurationSec: 0.4,
      });
      const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
      expect(body.applied).toBe(true);
      expect(body.keyframeCount).toBeGreaterThan(0);
      expect(invokeMock).toHaveBeenCalledWith(PREMIERE_METHODS.SET_CLIP_MOTION, expect.anything(), {
        tier: "mutate",
        timeoutMs: 75_000,
      });
    });

    it("skips SET_CLIP_MOTION and returns applied: false with warning when 0 speech regions overlap the music clip", async () => {
      const { client, invokeMock } = await createHarness(async (method) => {
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          return makeTimelineState(10, 20, 0, 10);
        }
        throw new Error(`Unexpected RPC call: ${method}`);
      });

      const res = await client.callTool({
        name: "premiere_duck_music",
        arguments: {
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          speechRegions: [{ startSec: 1.0, endSec: 3.0 }],
          dryRun: false,
        },
      });

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
      expect(body).toMatchObject({
        dryRun: false,
        applied: false,
        keyframeCount: 0,
        keyframes: [],
      });
      expect(body.warnings.length).toBeGreaterThan(0);
      expect(invokeMock).toHaveBeenCalledTimes(1);
    });

    it("rejects video mediaType target cleanly with ERR_INVALID_PARAMS without calling host", async () => {
      const { client, invokeMock } = await createHarness();

      const res = await client.callTool({
        name: "premiere_duck_music",
        arguments: {
          musicTarget: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
          speechRegions: [{ startSec: 1.0, endSec: 3.0 }],
        },
      });

      expect(res.isError).toBe(true);
      const text = getTextBlock(res.content as ToolResultContent);
      expect(text).toContain("ERR_INVALID_PARAMS");
      expect(text).toContain("musicTarget.mediaType must be 'audio'");
      expect(invokeMock).not.toHaveBeenCalled();
    });

    it("returns applied: false when SET_CLIP_MOTION reports keyframesSet: 0 (e.g., missing Volume > Level)", async () => {
      const { client, invokeMock } = await createHarness(async (method) => {
        if (method === PREMIERE_METHODS.GET_TIMELINE_STATE) {
          return makeTimelineState(0, 15, 0, 15);
        }
        if (method === PREMIERE_METHODS.SET_CLIP_MOTION) {
          return {
            sequenceId: "seq-1",
            updated: [
              {
                index: 0,
                mediaType: "audio",
                trackIndex: 1,
                updatedProperties: [],
                keyframesSet: 0,
              },
            ],
            warnings: ["Audio component 'Volume > Level' not found on clip 'BackgroundMusic.wav'"],
          };
        }
        return {};
      });

      const res = await client.callTool({
        name: "premiere_duck_music",
        arguments: {
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          speechRegions: [{ startSec: 2.0, endSec: 5.0 }],
          dryRun: false,
        },
      });

      expect(res.isError).toBeFalsy();
      const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
      expect(body.dryRun).toBe(false);
      expect(body.keyframeCount).toBeGreaterThan(0);
      expect(body.applied).toBe(false);
      expect(body.warnings).toContain(
        "Audio component 'Volume > Level' not found on clip 'BackgroundMusic.wav'",
      );
      expect(invokeMock).toHaveBeenCalledWith(PREMIERE_METHODS.SET_CLIP_MOTION, expect.anything(), {
        tier: "mutate",
        timeoutMs: 75_000,
      });
    });
  });
});
