import { describe, expect, it } from "vitest";
import {
  AE_METHODS,
  AeCaptureFrameParamsSchema,
  AeCaptureFrameResultSchema,
  AeGetEditContextParamsSchema,
  AeGetEditContextResultSchema,
  PREMIERE_METHODS,
  PULSE_EVENTS,
  PremiereCaptureFrameParamsSchema,
  PremiereCaptureFrameResultSchema,
  PremiereGetEditContextParamsSchema,
  PremiereGetEditContextResultSchema,
  PulseProgressNotificationParamsSchema,
  RpcNotificationSchema,
  SESSION_PROTOCOL_VERSION,
  SessionAuthFrameSchema,
  SessionChallengeFrameSchema,
  SessionHandshakeFrameSchema,
  SessionHelloFrameSchema,
  SessionReadyFrameSchema,
  Sha256HexSchema,
  VISION_HANDOFF_DIR_NAME,
  VisionTransferModeSchema,
} from "../src/index.js";

const SAMPLE_SEQUENCE = {
  sequenceId: "seq-001",
  name: "Main Edit",
  width: 1920,
  height: 1080,
  frameRate: 29.97,
  timebaseTicks: "8475667200",
  durationSec: 60,
  videoTrackCount: 3,
  audioTrackCount: 3,
};

const SAMPLE_PREMIERE_CLIP = {
  mediaType: "video" as const,
  trackIndex: 0,
  clipIndex: 1,
  name: "intro.mp4",
  nodeId: "node-1",
  mediaPath: "D:/Footage/intro.mp4",
  startSec: 8,
  endSec: 16,
  startTicks: "2032128000000",
  endTicks: "4064256000000",
  disabled: false,
  effects: ["Motion", "Opacity"],
};

const SAMPLE_PREMIERE_LIVE_CONTEXT = {
  hasActiveSequence: true,
  sequence: SAMPLE_SEQUENCE,
  playheadSec: 12,
  playheadTicks: "3048192000000",
  timecode: "00:00:12:00",
  selectedVideoClips: [SAMPLE_PREMIERE_CLIP],
  selectedAudioClips: [],
  undoStackIndex: 5,
};

const SAMPLE_AE_COMP = {
  id: 7,
  name: "Hero Intro",
  width: 1920,
  height: 1080,
  frameRate: 30,
  duration: 12,
  numLayers: 2,
};

const SAMPLE_AE_LIVE_CONTEXT = {
  hasActiveComp: true,
  comp: SAMPLE_AE_COMP,
  projectPath: "D:/Projects/Launch.aep",
  playheadSec: 2.5,
  timecode: "00:00:02:15",
  workAreaStartSec: 0,
  workAreaDurationSec: 6,
  selectedLayers: [
    {
      index: 1,
      name: "Headline",
      layerType: "TextLayer",
    },
  ],
};

describe("@pulse/protocol v1.1 session handshake & notification schemas", () => {
  it("exposes SESSION_PROTOCOL_VERSION = 1 and validates all 4 handshake frames with .strict()", () => {
    expect(SESSION_PROTOCOL_VERSION).toBe(1);

    const hello = SessionHelloFrameSchema.parse({
      v: 1,
      type: "session_hello",
      clientId: "claude-code",
      clientNonce: "a".repeat(32),
    });
    expect(hello.type).toBe("session_hello");

    const challenge = SessionChallengeFrameSchema.parse({
      v: 1,
      type: "session_challenge",
      app: "premiere",
      clientId: "claude-code",
      serverNonce: "b".repeat(32),
      serverMac: "c".repeat(64),
    });
    expect(challenge.app).toBe("premiere");

    const auth = SessionAuthFrameSchema.parse({
      v: 1,
      type: "session_auth",
      clientId: "claude-code",
      clientMac: "d".repeat(64),
    });
    expect(auth.type).toBe("session_auth");

    const ready = SessionReadyFrameSchema.parse({
      v: 1,
      type: "session_ready",
      app: "after-effects",
      clientId: "claude-code",
      sessionId: "sess-123456",
    });
    expect(ready.sessionId).toBe("sess-123456");

    // Discriminated union accepts all 4 frames
    for (const frame of [hello, challenge, auth, ready]) {
      expect(SessionHandshakeFrameSchema.parse(frame)).toEqual(frame);
    }

    // Rejects wrong version, too-short/too-long nonce/mac, invalid clientId, unknown type, extra fields
    expect(() => SessionHelloFrameSchema.parse({ ...hello, v: 2 })).toThrow();
    expect(() => SessionHelloFrameSchema.parse({ ...hello, clientNonce: "short" })).toThrow();
    expect(() =>
      SessionHelloFrameSchema.parse({ ...hello, clientNonce: "a".repeat(129) }),
    ).toThrow();
    expect(() => SessionHelloFrameSchema.parse({ ...hello, clientId: "../evil" })).toThrow();
    expect(() => SessionHelloFrameSchema.parse({ ...hello, extra: true })).toThrow();

    expect(() => SessionChallengeFrameSchema.parse({ ...challenge, app: "davinci" })).toThrow();
    expect(() =>
      SessionChallengeFrameSchema.parse({ ...challenge, serverNonce: "short" }),
    ).toThrow();
    expect(() => SessionChallengeFrameSchema.parse({ ...challenge, serverMac: "short" })).toThrow();
    expect(() => SessionChallengeFrameSchema.parse({ ...challenge, extra: 1 })).toThrow();

    expect(() => SessionAuthFrameSchema.parse({ ...auth, clientMac: "short" })).toThrow();
    expect(() => SessionAuthFrameSchema.parse({ ...auth, extra: 1 })).toThrow();

    expect(() => SessionReadyFrameSchema.parse({ ...ready, sessionId: "" })).toThrow();
    expect(() => SessionReadyFrameSchema.parse({ ...ready, sessionId: "s".repeat(129) })).toThrow();
    expect(() => SessionReadyFrameSchema.parse({ ...ready, extra: 1 })).toThrow();

    expect(() =>
      SessionHandshakeFrameSchema.parse({
        v: 1,
        type: "session_unknown",
        clientId: "claude-code",
      }),
    ).toThrow();
  });

  it("validates RpcNotificationSchema and strictly rejects an id field or extra keys", () => {
    const bare = RpcNotificationSchema.parse({
      jsonrpc: "2.0",
      method: "pulse.live_context_updated",
    });
    expect(bare).toEqual({
      jsonrpc: "2.0",
      method: "pulse.live_context_updated",
    });

    const withParams = RpcNotificationSchema.parse({
      jsonrpc: "2.0",
      method: "pulse.progress",
      params: { operation: "premiere.capture_clip", progress: 2, total: 6 },
    });
    expect(withParams.params?.progress).toBe(2);

    // Must reject id (notifications have no id per JSON-RPC 2.0)
    expect(() =>
      RpcNotificationSchema.parse({
        jsonrpc: "2.0",
        id: "req-1",
        method: "pulse.progress",
      }),
    ).toThrow();

    // Must reject wrong jsonrpc version, empty method, or extra keys
    expect(() =>
      RpcNotificationSchema.parse({
        jsonrpc: "1.0",
        method: "pulse.progress",
      }),
    ).toThrow();
    expect(() =>
      RpcNotificationSchema.parse({
        jsonrpc: "2.0",
        method: "",
      }),
    ).toThrow();
    expect(() =>
      RpcNotificationSchema.parse({
        jsonrpc: "2.0",
        method: "pulse.progress",
        extra: true,
      }),
    ).toThrow();
  });

  it("exposes PULSE_EVENTS and validates PulseProgressNotificationParamsSchema with .strict()", () => {
    expect(PULSE_EVENTS).toEqual({
      LIVE_CONTEXT_UPDATED: "pulse.live_context_updated",
      PROGRESS: "pulse.progress",
    });

    const minimal = PulseProgressNotificationParamsSchema.parse({
      operation: "ae.capture_clip",
      progress: 0,
    });
    expect(minimal).toEqual({ operation: "ae.capture_clip", progress: 0 });

    const full = PulseProgressNotificationParamsSchema.parse({
      operation: "premiere.batch_execute",
      progress: 3,
      total: 10,
      message: "Completed step 3 of 10",
    });
    expect(full.total).toBe(10);
    expect(full.message).toBe("Completed step 3 of 10");

    expect(() =>
      PulseProgressNotificationParamsSchema.parse({
        operation: "",
        progress: 1,
      }),
    ).toThrow();
    expect(() =>
      PulseProgressNotificationParamsSchema.parse({
        operation: "ae.capture_clip",
        progress: -1,
      }),
    ).toThrow();
    expect(() =>
      PulseProgressNotificationParamsSchema.parse({
        operation: "ae.capture_clip",
        progress: Number.NaN,
      }),
    ).toThrow();
    expect(() =>
      PulseProgressNotificationParamsSchema.parse({
        operation: "ae.capture_clip",
        progress: 1,
        total: 0,
      }),
    ).toThrow();
    expect(() =>
      PulseProgressNotificationParamsSchema.parse({
        operation: "ae.capture_clip",
        progress: 1,
        extra: true,
      }),
    ).toThrow();
  });
});

describe("@pulse/protocol v1.1 compound get_edit_context schemas", () => {
  it("exposes GET_EDIT_CONTEXT in PREMIERE_METHODS (23) and AE_METHODS (>= 20)", () => {
    expect(PREMIERE_METHODS.GET_EDIT_CONTEXT).toBe("premiere.get_edit_context");
    expect(Object.keys(PREMIERE_METHODS)).toHaveLength(23);

    expect(AE_METHODS.GET_EDIT_CONTEXT).toBe("ae.get_edit_context");
    expect(Object.keys(AE_METHODS).length).toBeGreaterThanOrEqual(20);
  });

  it("validates PremiereGetEditContextParamsSchema defaults, bounds, and .strict()", () => {
    expect(PremiereGetEditContextParamsSchema.parse({})).toEqual({
      windowSec: 10,
      maxSelectedInspect: 5,
      includeClipEffects: true,
    });

    const custom = PremiereGetEditContextParamsSchema.parse({
      sequenceId: "seq-001",
      windowSec: 120,
      maxSelectedInspect: 0,
      includeClipEffects: false,
    });
    expect(custom.maxSelectedInspect).toBe(0);
    expect(custom.windowSec).toBe(120);

    expect(
      PremiereGetEditContextParamsSchema.parse({ maxSelectedInspect: 20 }).maxSelectedInspect,
    ).toBe(20);

    expect(() => PremiereGetEditContextParamsSchema.parse({ sequenceId: "" })).toThrow();
    expect(() => PremiereGetEditContextParamsSchema.parse({ windowSec: 0 })).toThrow();
    expect(() => PremiereGetEditContextParamsSchema.parse({ windowSec: 120.1 })).toThrow();
    expect(() => PremiereGetEditContextParamsSchema.parse({ maxSelectedInspect: -1 })).toThrow();
    expect(() => PremiereGetEditContextParamsSchema.parse({ maxSelectedInspect: 21 })).toThrow();
    expect(() => PremiereGetEditContextParamsSchema.parse({ maxSelectedInspect: 2.5 })).toThrow();
    expect(() => PremiereGetEditContextParamsSchema.parse({ extra: true })).toThrow();
  });

  it("validates PremiereGetEditContextResultSchema defaults, nullable window, and .strict()", () => {
    const idle = PremiereGetEditContextResultSchema.parse({
      liveContext: {
        hasActiveSequence: false,
        sequence: null,
        playheadSec: 0,
        playheadTicks: "0",
        timecode: "00:00:00:00",
      },
      windowStartSec: null,
      windowEndSec: null,
    });
    expect(idle.nearbyClips).toEqual([]);
    expect(idle.selectedClipEffects).toEqual([]);
    expect(idle.truncatedClips).toBe(false);
    expect(idle.truncatedEffects).toBe(false);

    const active = PremiereGetEditContextResultSchema.parse({
      liveContext: SAMPLE_PREMIERE_LIVE_CONTEXT,
      windowStartSec: 2,
      windowEndSec: 22,
      nearbyClips: [SAMPLE_PREMIERE_CLIP],
      selectedClipEffects: [
        {
          sequenceId: "seq-001",
          clipName: "intro.mp4",
          mediaType: "video",
          trackIndex: 0,
          clipIndex: 1,
          components: [
            {
              displayName: "Motion",
              properties: [{ displayName: "Scale", value: 100 }],
            },
          ],
        },
      ],
      truncatedClips: true,
      truncatedEffects: false,
    });
    expect(active.nearbyClips).toHaveLength(1);
    expect(active.selectedClipEffects).toHaveLength(1);
    expect(active.truncatedClips).toBe(true);

    expect(() =>
      PremiereGetEditContextResultSchema.parse({
        ...idle,
        windowStartSec: -1,
      }),
    ).toThrow();
    expect(() =>
      PremiereGetEditContextResultSchema.parse({
        ...idle,
        extra: "nope",
      }),
    ).toThrow();
  });

  it("validates AeGetEditContextParamsSchema defaults, bounds, and .strict()", () => {
    expect(AeGetEditContextParamsSchema.parse({})).toEqual({
      maxLayers: 50,
      maxSelectedInspect: 5,
      includeLayerProperties: true,
    });

    const custom = AeGetEditContextParamsSchema.parse({
      compId: 7,
      compName: "Hero Intro",
      maxLayers: 200,
      maxSelectedInspect: 0,
      includeLayerProperties: false,
    });
    expect(custom.maxLayers).toBe(200);
    expect(custom.maxSelectedInspect).toBe(0);

    expect(AeGetEditContextParamsSchema.parse({ maxLayers: 1, maxSelectedInspect: 20 })).toEqual({
      maxLayers: 1,
      maxSelectedInspect: 20,
      includeLayerProperties: true,
    });

    expect(() => AeGetEditContextParamsSchema.parse({ compId: 0 })).toThrow();
    expect(() => AeGetEditContextParamsSchema.parse({ compName: "" })).toThrow();
    expect(() => AeGetEditContextParamsSchema.parse({ maxLayers: 0 })).toThrow();
    expect(() => AeGetEditContextParamsSchema.parse({ maxLayers: 201 })).toThrow();
    expect(() => AeGetEditContextParamsSchema.parse({ maxSelectedInspect: -1 })).toThrow();
    expect(() => AeGetEditContextParamsSchema.parse({ maxSelectedInspect: 21 })).toThrow();
    expect(() => AeGetEditContextParamsSchema.parse({ unknown: true })).toThrow();
  });

  it("validates AeGetEditContextResultSchema defaults and .strict()", () => {
    const idle = AeGetEditContextResultSchema.parse({
      liveContext: {
        hasActiveComp: false,
        comp: null,
        playheadSec: null,
        timecode: null,
        workAreaStartSec: null,
        workAreaDurationSec: null,
      },
    });
    expect(idle.layers).toEqual([]);
    expect(idle.selectedLayerDetails).toEqual([]);
    expect(idle.truncatedLayers).toBe(false);
    expect(idle.truncatedSelectedDetails).toBe(false);

    const active = AeGetEditContextResultSchema.parse({
      liveContext: SAMPLE_AE_LIVE_CONTEXT,
      layers: [
        {
          index: 1,
          name: "Headline",
          layerType: "TextLayer",
          enabled: true,
          inPoint: 0,
          outPoint: 6,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: ["ADBE Glow2"],
        },
      ],
      selectedLayerDetails: [
        {
          compName: "Hero Intro",
          layerIndex: 1,
          layerName: "Headline",
          properties: [
            {
              name: "Opacity",
              matchName: "ADBE Opacity",
              propertyValueType: "OneD",
              value: 100,
              numKeys: 0,
              expressionEnabled: false,
            },
          ],
        },
      ],
      truncatedLayers: false,
      truncatedSelectedDetails: true,
    });
    expect(active.layers).toHaveLength(1);
    expect(active.selectedLayerDetails).toHaveLength(1);
    expect(active.truncatedSelectedDetails).toBe(true);

    expect(() =>
      AeGetEditContextResultSchema.parse({
        ...idle,
        extra: 1,
      }),
    ).toThrow();
  });
});

describe("@pulse/protocol v1.1 loopback vision transfer schemas", () => {
  const VALID_SHA256 = "a".repeat(64);

  it("exports VISION_HANDOFF_DIR_NAME, VisionTransferModeSchema, and Sha256HexSchema", () => {
    expect(VISION_HANDOFF_DIR_NAME).toBe("pulse-vision-handoff");
    expect(VisionTransferModeSchema.parse("inline")).toBe("inline");
    expect(VisionTransferModeSchema.parse("file")).toBe("file");
    expect(() => VisionTransferModeSchema.parse("stream")).toThrow();

    expect(Sha256HexSchema.parse(VALID_SHA256)).toBe(VALID_SHA256);
    expect(() => Sha256HexSchema.parse("A".repeat(64))).toThrow();
    expect(() => Sha256HexSchema.parse("a".repeat(63))).toThrow();
    expect(() => Sha256HexSchema.parse("g".repeat(64))).toThrow();
  });

  it("validates PremiereCaptureFrameParamsSchema and ResultSchema for inline and file handoff", () => {
    expect(PremiereCaptureFrameParamsSchema.parse({ transferMode: "file" })).toEqual({
      format: "png",
      transferMode: "file",
    });
    expect(PremiereCaptureFrameParamsSchema.parse({ transferMode: "inline" }).transferMode).toBe(
      "inline",
    );
    expect(() => PremiereCaptureFrameParamsSchema.parse({ transferMode: "ipc" })).toThrow();
    expect(() => PremiereCaptureFrameParamsSchema.parse({ extra: true })).toThrow();

    const baseResult = {
      mimeType: "image/png" as const,
      width: 1920,
      height: 1080,
      timeSec: 1.25,
      timecode: "00:00:01:07",
      sequenceName: "Main Edit",
      byteLength: 1024,
    };

    // Inline valid
    expect(
      PremiereCaptureFrameResultSchema.parse({
        ...baseResult,
        base64: "iVBORw0KGgo=",
      }).base64,
    ).toBe("iVBORw0KGgo=");

    // File + sha256 valid
    const fileRes = PremiereCaptureFrameResultSchema.parse({
      ...baseResult,
      framePath: "/tmp/pulse-vision-handoff/pulse-frame-1234.png",
      sha256: VALID_SHA256,
    });
    expect(fileRes.framePath).toBe("/tmp/pulse-vision-handoff/pulse-frame-1234.png");
    expect(fileRes.sha256).toBe(VALID_SHA256);
    expect(fileRes.base64).toBeUndefined();

    // Missing both inline and file handoff -> invalid
    expect(PremiereCaptureFrameResultSchema.safeParse(baseResult).success).toBe(false);

    // framePath without sha256 -> invalid
    const missingSha = PremiereCaptureFrameResultSchema.safeParse({
      ...baseResult,
      framePath: "/tmp/pulse-vision-handoff/pulse-frame-1234.png",
    });
    expect(missingSha.success).toBe(false);
    if (!missingSha.success) {
      expect(missingSha.error.issues[0]?.path).toEqual(["sha256"]);
    }

    // sha256 without framePath -> invalid
    const missingPath = PremiereCaptureFrameResultSchema.safeParse({
      ...baseResult,
      sha256: VALID_SHA256,
    });
    expect(missingPath.success).toBe(false);
    if (!missingPath.success) {
      expect(missingPath.error.issues[0]?.path).toEqual(["framePath"]);
    }

    // Invalid sha256 format -> invalid
    expect(() =>
      PremiereCaptureFrameResultSchema.parse({
        ...baseResult,
        framePath: "/tmp/pulse-vision-handoff/pulse-frame-1234.png",
        sha256: "not-a-sha256",
      }),
    ).toThrow();

    // Mutually exclusive: providing both base64 and framePath/sha256 -> invalid
    expect(
      PremiereCaptureFrameResultSchema.safeParse({
        ...baseResult,
        base64: "iVBORw0KGgo=",
        framePath: "/tmp/pulse-vision-handoff/pulse-frame-1234.png",
        sha256: VALID_SHA256,
      }).success,
    ).toBe(false);

    // Extra keys rejected (.strict())
    expect(() =>
      PremiereCaptureFrameResultSchema.parse({
        ...baseResult,
        base64: "iVBORw0KGgo=",
        extra: true,
      }),
    ).toThrow();
  });

  it("validates AeCaptureFrameParamsSchema and ResultSchema for inline and file handoff", () => {
    expect(AeCaptureFrameParamsSchema.parse({ transferMode: "file" })).toEqual({
      scale: 0.5,
      format: "png",
      quality: 80,
      transferMode: "file",
    });
    expect(AeCaptureFrameParamsSchema.parse({ transferMode: "inline" }).transferMode).toBe(
      "inline",
    );
    expect(() => AeCaptureFrameParamsSchema.parse({ transferMode: "shared_mem" })).toThrow();
    expect(() => AeCaptureFrameParamsSchema.parse({ extra: true })).toThrow();

    const baseResult = {
      mimeType: "image/jpeg" as const,
      width: 960,
      height: 540,
      time: 2.0,
      compName: "Hero Intro",
      byteLength: 2048,
    };

    // Inline valid
    expect(
      AeCaptureFrameResultSchema.parse({
        ...baseResult,
        base64: "/9j/4AAQSkZJRg==",
      }).base64,
    ).toBe("/9j/4AAQSkZJRg==");

    // File + sha256 valid
    const fileRes = AeCaptureFrameResultSchema.parse({
      ...baseResult,
      framePath: "/tmp/pulse-vision-handoff/pulse-frame-abcd.jpeg",
      sha256: VALID_SHA256,
    });
    expect(fileRes.framePath).toBe("/tmp/pulse-vision-handoff/pulse-frame-abcd.jpeg");
    expect(fileRes.sha256).toBe(VALID_SHA256);
    expect(fileRes.base64).toBeUndefined();

    // Missing both -> invalid
    expect(AeCaptureFrameResultSchema.safeParse(baseResult).success).toBe(false);

    // framePath without sha256 -> invalid
    const missingSha = AeCaptureFrameResultSchema.safeParse({
      ...baseResult,
      framePath: "/tmp/pulse-vision-handoff/pulse-frame-abcd.jpeg",
    });
    expect(missingSha.success).toBe(false);
    if (!missingSha.success) {
      expect(missingSha.error.issues[0]?.path).toEqual(["sha256"]);
    }

    // sha256 without framePath -> invalid
    const missingPath = AeCaptureFrameResultSchema.safeParse({
      ...baseResult,
      sha256: VALID_SHA256,
    });
    expect(missingPath.success).toBe(false);
    if (!missingPath.success) {
      expect(missingPath.error.issues[0]?.path).toEqual(["framePath"]);
    }

    // Invalid sha256 format -> invalid
    expect(() =>
      AeCaptureFrameResultSchema.parse({
        ...baseResult,
        framePath: "/tmp/pulse-vision-handoff/pulse-frame-abcd.jpeg",
        sha256: "Z".repeat(64),
      }),
    ).toThrow();

    // Mutually exclusive: providing both base64 and framePath/sha256 -> invalid
    expect(
      AeCaptureFrameResultSchema.safeParse({
        ...baseResult,
        base64: "/9j/4AAQSkZJRg==",
        framePath: "/tmp/pulse-vision-handoff/pulse-frame-abcd.jpeg",
        sha256: VALID_SHA256,
      }).success,
    ).toBe(false);

    // Extra keys rejected (.strict())
    expect(() =>
      AeCaptureFrameResultSchema.parse({
        ...baseResult,
        base64: "/9j/4AAQSkZJRg==",
        extra: true,
      }),
    ).toThrow();
  });
});
