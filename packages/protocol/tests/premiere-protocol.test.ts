import { describe, expect, it } from "vitest";
import {
  PREMIERE_METHODS,
  PremiereApplyEffectOrTransitionParamsSchema,
  PremiereApplyEffectOrTransitionResultSchema,
  PremiereCaptureFrameParamsSchema,
  PremiereCaptureFrameResultSchema,
  PremiereCheckpointSequenceParamsSchema,
  PremiereCheckpointSequenceResultSchema,
  PremiereClipEffectParamSchema,
  PremiereCommitStateSchema,
  PremiereCreateCaptionTrackParamsSchema,
  PremiereCreateCaptionTrackResultSchema,
  PremiereCreateSequenceParamsSchema,
  PremiereCreateSequenceResultSchema,
  PremiereDuckKeyframeSchema,
  PremiereDuckMusicParamsSchema,
  PremiereDuckMusicResultSchema,
  PremiereDuckSpeechRegionSchema,
  PremiereEditClipsParamsSchema,
  PremiereEditClipsResultSchema,
  PremiereExportSequenceParamsSchema,
  PremiereExportSequenceResultSchema,
  PremiereGetProjectStateParamsSchema,
  PremiereGetProjectStateResultSchema,
  PremiereGetTimelineStateParamsSchema,
  PremiereGetTimelineStateResultSchema,
  PremiereHealthCheckParamsSchema,
  PremiereHealthCheckResultSchema,
  PremiereImportMediaParamsSchema,
  PremiereImportMediaResultSchema,
  PremiereManageMarkersParamsSchema,
  PremiereManageMarkersResultSchema,
  PremiereManageTracksParamsSchema,
  PremiereManageTracksResultSchema,
  PremierePlaceClipsParamsSchema,
  PremierePlaceClipsResultSchema,
  PremiereRazorTimelineParamsSchema,
  PremiereRazorTimelineResultSchema,
  PremiereSetClipMotionParamsSchema,
  PremiereSetClipMotionResultSchema,
  type PremiereCommitState,
} from "../src/index.js";

const SAMPLE_SEQUENCE = {
  sequenceId: "seq-001",
  name: "Main Edit",
  width: 1920,
  height: 1080,
  frameRate: 29.97,
  timebaseTicks: "8475667200",
  durationSec: 60.0,
  videoTrackCount: 3,
  audioTrackCount: 3,
};

describe("@pulse/protocol Premiere Pro domain schemas", () => {
  describe("PREMIERE_METHODS", () => {
    it("exposes all 16 M2 Premiere Pro dot-delimited RPC method constants", () => {
      expect(Object.keys(PREMIERE_METHODS).length).toBeGreaterThanOrEqual(16);
      expect(PREMIERE_METHODS).toMatchObject({
        HEALTH_CHECK: "premiere.health_check",
        GET_PROJECT_STATE: "premiere.get_project_state",
        GET_TIMELINE_STATE: "premiere.get_timeline_state",
        CHECKPOINT_SEQUENCE: "premiere.checkpoint_sequence",
        IMPORT_MEDIA: "premiere.import_media",
        CREATE_SEQUENCE: "premiere.create_sequence",
        MANAGE_TRACKS: "premiere.manage_tracks",
        PLACE_CLIPS: "premiere.place_clips",
        EDIT_CLIPS: "premiere.edit_clips",
        RAZOR_TIMELINE: "premiere.razor_timeline",
        SET_CLIP_MOTION: "premiere.set_clip_motion",
        APPLY_EFFECT_OR_TRANSITION: "premiere.apply_effect_or_transition",
        MANAGE_MARKERS: "premiere.manage_markers",
        CREATE_CAPTION_TRACK: "premiere.create_caption_track",
        CAPTURE_FRAME: "premiere.capture_frame",
        EXPORT_SEQUENCE: "premiere.export_sequence",
      });
    });
  });

  describe("Inspection & safety schemas", () => {
    it("validates health_check, get_project_state, and get_timeline_state", () => {
      expect(PremiereHealthCheckParamsSchema.parse({})).toEqual({});
      expect(() => PremiereHealthCheckParamsSchema.parse({ unknown: 1 })).toThrow();

      const health = PremiereHealthCheckResultSchema.parse({
        ok: true,
        appVersion: "25.0.0",
        qeEnabled: true,
        hasActiveProject: true,
        activeSequenceName: "Main Edit",
        activeSequenceId: "seq-001",
        undoStackIndex: 4,
      });
      expect(health.qeEnabled).toBe(true);

      expect(PremiereGetProjectStateParamsSchema.parse({})).toEqual({
        maxItems: 200,
        includeBins: true,
      });
      const proj = PremiereGetProjectStateResultSchema.parse({
        projectName: "Launch.prproj",
        projectPath: "D:/Projects/Launch.prproj",
        activeSequence: SAMPLE_SEQUENCE,
        sequences: [SAMPLE_SEQUENCE],
        items: [
          {
            nodeId: "node-1",
            name: "intro.mp4",
            type: "clip",
            mediaPath: "D:/Footage/intro.mp4",
            binPath: "/Footage",
          },
        ],
        totalItems: 1,
      });
      expect(proj.sequences).toHaveLength(1);

      expect(PremiereGetTimelineStateParamsSchema.parse({})).toEqual({
        includeMarkers: true,
        includeEffects: true,
      });
      const tl = PremiereGetTimelineStateResultSchema.parse({
        sequence: SAMPLE_SEQUENCE,
        playheadSec: 5.0,
        playheadTicks: "1270080000000",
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
                name: "intro.mp4",
                nodeId: "node-1",
                mediaPath: "D:/Footage/intro.mp4",
                startSec: 0,
                endSec: 10,
                startTicks: "0",
                endTicks: "2540160000000",
                inPointSec: 0,
                outPointSec: 10,
                disabled: false,
                effects: ["Motion", "Opacity"],
              },
            ],
          },
        ],
        audioTracks: [],
        markers: [],
        undoStackIndex: 4,
      });
      expect(tl.videoTracks[0]?.clips[0]?.startTicks).toBe("0");
    });

    it("validates checkpoint_sequence discriminated union and rejects undo without expectedUndoStackIndex", () => {
      const createParams = PremiereCheckpointSequenceParamsSchema.parse({
        action: "create",
        sequenceId: "seq-001",
        label: "before-cuts",
      });
      expect(createParams.action).toBe("create");

      const undoParams = PremiereCheckpointSequenceParamsSchema.parse({
        action: "undo",
        expectedUndoStackIndex: 7,
      });
      expect(undoParams).toEqual({
        action: "undo",
        steps: 1,
        expectedUndoStackIndex: 7,
      });

      // Missing expectedUndoStackIndex on undo must fail
      expect(() =>
        PremiereCheckpointSequenceParamsSchema.parse({
          action: "undo",
          steps: 1,
        }),
      ).toThrow();

      expect(() =>
        PremiereCheckpointSequenceParamsSchema.parse({
          action: "undo",
          steps: 0,
          expectedUndoStackIndex: 7,
        }),
      ).toThrow();

      const createRes = PremiereCheckpointSequenceResultSchema.parse({
        action: "create",
        sourceSequenceId: "seq-001",
        checkpointSequenceId: "seq-002",
        checkpointName: "[checkpoint] Main Edit - before-cuts - 1700000000",
        videoTrackCount: 3,
        audioTrackCount: 3,
        clipCount: 12,
      });
      expect(createRes.action).toBe("create");

      const undoRes = PremiereCheckpointSequenceResultSchema.parse({
        action: "undo",
        undoneSteps: 1,
        previousUndoStackIndex: 7,
        currentUndoStackIndex: 6,
      });
      expect(undoRes.action).toBe("undo");
    });
  });

  describe("Media & sequence setup schemas", () => {
    it("validates import_media and rejects .ass/.ssa files case-insensitively with clear error", () => {
      const valid = PremiereImportMediaParamsSchema.parse({
        files: ["D:/Footage/a.mp4", "D:/Subtitles/captions.srt"],
        targetBinPath: "/Imports",
      });
      expect(valid.files).toHaveLength(2);

      expect(() => PremiereImportMediaParamsSchema.parse({ files: [] })).toThrow();

      for (const badSub of [
        "D:/Subtitles/styled.ass",
        "D:/Subtitles/STYLED.ASS",
        "D:/Subtitles/legacy.ssa",
        "D:/Subtitles/Legacy.SsA",
      ]) {
        const result = PremiereImportMediaParamsSchema.safeParse({ files: [badSub] });
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues[0]?.message).toMatch(/\.ass\/\.ssa/i);
        }
      }

      const res = PremiereImportMediaResultSchema.parse({
        imported: [
          {
            nodeId: "node-2",
            name: "a.mp4",
            type: "clip",
          },
        ],
        targetBinPath: "/Imports",
      });
      expect(res.warnings).toEqual([]);
    });

    it("validates create_sequence modes and rejects missing mode-specific fields", () => {
      expect(
        PremiereCreateSequenceParamsSchema.parse({
          name: "From Preset",
          mode: "preset",
          presetPath: "D:/Presets/1080p.sqpreset",
        }).mode,
      ).toBe("preset");

      expect(
        PremiereCreateSequenceParamsSchema.parse({
          name: "From Clips",
          mode: "from_clips",
          clipNodeIds: ["node-1"],
        }).clipNodeIds,
      ).toEqual(["node-1"]);

      expect(
        PremiereCreateSequenceParamsSchema.parse({
          name: "Cloned",
          mode: "clone",
          sourceSequenceId: "seq-001",
          clearContents: true,
        }).clearContents,
      ).toBe(true);

      expect(() =>
        PremiereCreateSequenceParamsSchema.parse({
          name: "Missing Preset",
          mode: "preset",
        }),
      ).toThrow();

      expect(() =>
        PremiereCreateSequenceParamsSchema.parse({
          name: "Missing Clips",
          mode: "from_clips",
        }),
      ).toThrow();

      expect(
        PremiereCreateSequenceResultSchema.parse({
          sequence: SAMPLE_SEQUENCE,
          mode: "clone",
        }).sequence.sequenceId,
      ).toBe("seq-001");
    });

    it("validates manage_tracks actions and refinements", () => {
      expect(
        PremiereManageTracksParamsSchema.parse({
          action: "add",
          mediaType: "video",
          count: 2,
        }).count,
      ).toBe(2);

      expect(
        PremiereManageTracksParamsSchema.parse({
          action: "set_state",
          mediaType: "audio",
          trackIndex: 0,
          muted: true,
        }).muted,
      ).toBe(true);

      expect(() =>
        PremiereManageTracksParamsSchema.parse({
          action: "delete",
          mediaType: "video",
        }),
      ).toThrow();

      expect(() =>
        PremiereManageTracksParamsSchema.parse({
          action: "set_state",
          mediaType: "audio",
          trackIndex: 0,
        }),
      ).toThrow();

      expect(
        PremiereManageTracksResultSchema.parse({
          sequenceId: "seq-001",
          action: "add",
          mediaType: "video",
          previousTrackCount: 3,
          currentTrackCount: 4,
          usedQeFallback: false,
        }).currentTrackCount,
      ).toBe(4);
    });
  });

  describe("Batch timeline editing schemas", () => {
    it("validates place_clips defaults and rejects empty or oversized (>100) batches", () => {
      const parsed = PremierePlaceClipsParamsSchema.parse({
        items: [
          {
            projectItemNodeId: "node-1",
            trackIndex: 0,
            mediaType: "video",
            timeSec: 0,
            sourceInSec: 1,
            sourceOutSec: 5,
          },
        ],
      });
      expect(parsed.mode).toBe("overwrite");
      expect(parsed.items[0]?.linkAudio).toBe(true);

      // Empty batch rejected
      expect(() => PremierePlaceClipsParamsSchema.parse({ items: [] })).toThrow();

      // Oversized batch (>100) rejected
      const tooMany = Array.from({ length: 101 }, (_, i) => ({
        projectItemNodeId: `node-${i}`,
        trackIndex: 0,
        mediaType: "video" as const,
        timeSec: i,
      }));
      expect(() => PremierePlaceClipsParamsSchema.parse({ items: tooMany })).toThrow();

      // sourceOutSec <= sourceInSec rejected
      expect(() =>
        PremierePlaceClipsParamsSchema.parse({
          items: [
            {
              projectItemNodeId: "node-1",
              trackIndex: 0,
              mediaType: "video",
              timeSec: 0,
              sourceInSec: 5,
              sourceOutSec: 5,
            },
          ],
        }),
      ).toThrow();

      expect(
        PremierePlaceClipsResultSchema.parse({
          sequenceId: "seq-001",
          mode: "overwrite",
          placed: [
            {
              index: 0,
              projectItemNodeId: "node-1",
              mediaType: "video",
              trackIndex: 0,
              startSec: 0,
              endSec: 4,
              startTicks: "0",
              endTicks: "1016064000000",
            },
          ],
        }).placed,
      ).toHaveLength(1);
    });

    it("validates edit_clips, razor_timeline, and set_clip_motion", () => {
      expect(
        PremiereEditClipsParamsSchema.parse({
          action: "trim",
          target: { mediaType: "video", trackIndex: 0, startTicks: "0" },
          startSec: 1,
          endSec: 5,
        }).action,
      ).toBe("trim");

      expect(() =>
        PremiereEditClipsParamsSchema.parse({
          action: "trim",
          target: { mediaType: "video", trackIndex: 0 },
          startSec: 1,
        }),
      ).toThrow();

      expect(() =>
        PremiereEditClipsParamsSchema.parse({
          action: "trim",
          target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
          startSec: 5,
          endSec: 5,
        }),
      ).toThrow();

      expect(
        PremiereEditClipsResultSchema.parse({
          sequenceId: "seq-001",
          action: "remove",
          verified: true,
          clip: null,
        }).verified,
      ).toBe(true);

      expect(
        PremiereRazorTimelineParamsSchema.parse({
          timeSec: 2.5,
          tracks: [{ mediaType: "video", trackIndex: 0 }],
        }).timeSec,
      ).toBe(2.5);

      expect(() =>
        PremiereRazorTimelineParamsSchema.parse({
          timeSec: Number.NaN,
        }),
      ).toThrow();

      expect(
        PremiereRazorTimelineResultSchema.parse({
          sequenceId: "seq-001",
          timeSec: 2.5,
          timecode: "00:00:02:15",
          tracksSplit: [{ mediaType: "video", trackIndex: 0 }],
          clipsCreated: 1,
        }).clipsCreated,
      ).toBe(1);

      const motion = PremiereSetClipMotionParamsSchema.parse({
        items: [
          {
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            position: [0.5, 0.5],
            scale: 110,
            opacity: 90,
            keyframes: [
              { property: "scale", timeOffsetSec: 0, value: 100 },
              { property: "scale", timeOffsetSec: 0.5, value: 110, interpolation: "bezier" },
            ],
          },
        ],
      });
      expect(motion.items[0]?.keyframes?.[0]?.interpolation).toBe("linear");

      expect(() => PremiereSetClipMotionParamsSchema.parse({ items: [] })).toThrow();
      expect(() =>
        PremiereSetClipMotionParamsSchema.parse({
          items: [{ target: { mediaType: "video", trackIndex: 0, clipIndex: 0 } }],
        }),
      ).toThrow();

      expect(
        PremiereSetClipMotionResultSchema.parse({
          sequenceId: "seq-001",
          updated: [
            {
              index: 0,
              mediaType: "video",
              trackIndex: 0,
              updatedProperties: ["position", "scale", "opacity"],
              keyframesSet: 2,
            },
          ],
        }).updated,
      ).toHaveLength(1);
    });
  });

  describe("Effects, markers, captions, vision, and export schemas", () => {
    it("validates apply_effect_or_transition and manage_markers", () => {
      const fx = PremiereApplyEffectOrTransitionParamsSchema.parse({
        kind: "effect",
        mediaType: "video",
        trackIndex: 0,
        clipIndex: 0,
        name: "Lumetri Color",
        lumetriLutPath: "D:/LUTs/Rec709.cube",
      });
      expect(fx.action).toBe("apply");

      expect(
        PremiereApplyEffectOrTransitionResultSchema.parse({
          sequenceId: "seq-001",
          kind: "effect",
          action: "apply",
          name: "Lumetri Color",
          verified: true,
          componentCountBefore: 2,
          componentCountAfter: 3,
        }).verified,
      ).toBe(true);

      expect(
        PremiereManageMarkersParamsSchema.parse({
          action: "add",
          timeSec: 12.0,
          name: "Beat Drop",
          colorIndex: 2,
        }).action,
      ).toBe("add");

      expect(() =>
        PremiereManageMarkersParamsSchema.parse({
          action: "delete",
        }),
      ).toThrow();

      expect(
        PremiereManageMarkersResultSchema.parse({
          sequenceId: "seq-001",
          action: "list",
          markers: [
            {
              guid: "m-1",
              timeSec: 12.0,
              durationSec: 0,
              name: "Beat Drop",
              comments: "",
              colorIndex: 2,
            },
          ],
        }).markers,
      ).toHaveLength(1);
    });

    it("validates create_caption_track requiring .srt case-insensitively", () => {
      const cap = PremiereCreateCaptionTrackParamsSchema.parse({
        srtPath: "D:/Subtitles/FINAL.SRT",
      });
      expect(cap.startSec).toBe(0);

      expect(() =>
        PremiereCreateCaptionTrackParamsSchema.parse({
          srtPath: "D:/Subtitles/styled.ass",
        }),
      ).toThrow();

      expect(() =>
        PremiereCreateCaptionTrackParamsSchema.parse({
          srtPath: "D:/Subtitles/web.vtt",
        }),
      ).toThrow();

      expect(
        PremiereCreateCaptionTrackResultSchema.parse({
          sequenceId: "seq-001",
          srtPath: "D:/Subtitles/FINAL.SRT",
          startSec: 0,
          created: true,
        }).created,
      ).toBe(true);
    });

    it("validates capture_frame defaults and result schema", () => {
      expect(PremiereCaptureFrameParamsSchema.parse({})).toEqual({ format: "png" });
      expect(() => PremiereCaptureFrameParamsSchema.parse({ format: "jpeg" })).toThrow();

      const frame = PremiereCaptureFrameResultSchema.parse({
        mimeType: "image/png",
        base64: "iVBORw0KGgo=",
        width: 1920,
        height: 1080,
        timeSec: 3.5,
        timecode: "00:00:03:15",
        sequenceName: "Main Edit",
        byteLength: 8,
      });
      expect(frame.mimeType).toBe("image/png");
    });

    it("validates export_sequence requiring absolute .epr presetPath", () => {
      const winExport = PremiereExportSequenceParamsSchema.parse({
        outputPath: "D:/Exports/final.mp4",
        presetPath: "C:\\Users\\asus\\Presets\\MatchSource.epr",
      });
      expect(winExport.range).toBe("entire");

      const posixExport = PremiereExportSequenceParamsSchema.parse({
        outputPath: "/tmp/final.mp4",
        presetPath: "/Library/Presets/H264.EPR",
        range: "in_to_out",
        removeOnCompletion: true,
        startBatch: true,
      });
      expect(posixExport.range).toBe("in_to_out");

      // Non-.epr rejected
      expect(() =>
        PremiereExportSequenceParamsSchema.parse({
          outputPath: "D:/Exports/final.mp4",
          presetPath: "C:/Presets/MatchSource.mp4",
        }),
      ).toThrow();

      // Relative .epr rejected
      expect(() =>
        PremiereExportSequenceParamsSchema.parse({
          outputPath: "D:/Exports/final.mp4",
          presetPath: "presets/MatchSource.epr",
        }),
      ).toThrow();

      // Preset display name rejected
      expect(() =>
        PremiereExportSequenceParamsSchema.parse({
          outputPath: "D:/Exports/final.mp4",
          presetPath: "Match Source - High bitrate",
        }),
      ).toThrow();

      expect(
        PremiereExportSequenceResultSchema.parse({
          sequenceId: "seq-001",
          outputPath: "D:/Exports/final.mp4",
          presetPath: "C:\\Users\\asus\\Presets\\MatchSource.epr",
          jobId: "ame-job-1",
          queued: true,
          batchStarted: true,
        }).queued,
      ).toBe(true);
    });
  });

  describe("v1.3 Premiere Pro contract extensions (transition/Lumetri/valueScale/commit telemetry)", () => {
    it("extends PremiereApplyEffectOrTransitionParamsSchema & ResultSchema with set action, edge, durationSec, lumetriSection, and delta", () => {
      const transitionParams = PremiereApplyEffectOrTransitionParamsSchema.parse({
        kind: "transition",
        action: "apply",
        mediaType: "video",
        trackIndex: 0,
        clipIndex: 1,
        name: "Cross Dissolve",
        edge: "end",
        durationSec: 0.75,
      });
      expect(transitionParams.edge).toBe("end");
      expect(transitionParams.durationSec).toBe(0.75);

      const lumetriSetParams = PremiereApplyEffectOrTransitionParamsSchema.parse({
        kind: "effect",
        action: "set",
        mediaType: "video",
        trackIndex: 0,
        clipIndex: 0,
        name: "Lumetri Color",
        lumetriSection: "basic",
        delta: true,
        params: { Exposure: 0.35 },
      });
      expect(lumetriSetParams.action).toBe("set");
      expect(lumetriSetParams.lumetriSection).toBe("basic");
      expect(lumetriSetParams.delta).toBe(true);

      for (const section of [
        "basic",
        "creative",
        "curves",
        "color_wheels",
        "hsl_secondary",
        "vignette",
      ] as const) {
        expect(
          PremiereApplyEffectOrTransitionParamsSchema.parse({
            kind: "effect",
            action: "set",
            mediaType: "video",
            trackIndex: 0,
            name: "Lumetri Color",
            lumetriSection: section,
          }).lumetriSection,
        ).toBe(section);
      }

      // Reject invalid edge, non-positive/non-finite durationSec, invalid lumetriSection, and extra keys
      expect(() =>
        PremiereApplyEffectOrTransitionParamsSchema.parse({
          kind: "transition",
          mediaType: "video",
          trackIndex: 0,
          name: "Cross Dissolve",
          edge: "middle",
        }),
      ).toThrow();
      expect(() =>
        PremiereApplyEffectOrTransitionParamsSchema.parse({
          kind: "transition",
          mediaType: "video",
          trackIndex: 0,
          name: "Cross Dissolve",
          durationSec: 0,
        }),
      ).toThrow();
      expect(() =>
        PremiereApplyEffectOrTransitionParamsSchema.parse({
          kind: "transition",
          mediaType: "video",
          trackIndex: 0,
          name: "Cross Dissolve",
          durationSec: Number.POSITIVE_INFINITY,
        }),
      ).toThrow();
      expect(() =>
        PremiereApplyEffectOrTransitionParamsSchema.parse({
          kind: "effect",
          mediaType: "video",
          trackIndex: 0,
          name: "Lumetri Color",
          lumetriSection: "unknown_section",
        }),
      ).toThrow();
      expect(() =>
        PremiereApplyEffectOrTransitionParamsSchema.parse({
          kind: "effect",
          mediaType: "video",
          trackIndex: 0,
          name: "Lumetri Color",
          extra: true,
        }),
      ).toThrow();

      const setResult = PremiereApplyEffectOrTransitionResultSchema.parse({
        sequenceId: "seq-001",
        kind: "effect",
        action: "set",
        name: "Lumetri Color",
        verified: true,
        undoStackBefore: 10,
        undoStackAfter: 11,
        commitState: "verified",
      });
      expect(setResult.action).toBe("set");
      expect(setResult.commitState).toBe("verified");
      expect(setResult.undoStackBefore).toBe(10);
      expect(setResult.undoStackAfter).toBe(11);
    });

    it("extends PremiereClipEffectParamSchema with optional valueScale", () => {
      for (const scale of ["native", "normalized_0_1", "linear_db_unity_0_1778"] as const) {
        const param = PremiereClipEffectParamSchema.parse({
          displayName: "Level",
          value: 0.1778,
          valueScale: scale,
        });
        expect(param.valueScale).toBe(scale);
      }

      // Backward compatibility when valueScale omitted
      const legacy = PremiereClipEffectParamSchema.parse({
        displayName: "Opacity",
        value: 100,
      });
      expect(legacy.valueScale).toBeUndefined();

      expect(() =>
        PremiereClipEffectParamSchema.parse({
          displayName: "Level",
          value: 0,
          valueScale: "db_raw",
        }),
      ).toThrow();
      expect(() =>
        PremiereClipEffectParamSchema.parse({
          displayName: "Level",
          value: 0,
          extra: true,
        }),
      ).toThrow();
    });

    it("validates PremiereCommitStateSchema and undo telemetry fields on mutating result schemas", () => {
      const states: PremiereCommitState[] = ["verified", "not_applied", "committed_unverified"];
      for (const st of states) {
        expect(PremiereCommitStateSchema.parse(st)).toBe(st);
      }
      expect(() => PremiereCommitStateSchema.parse("unknown")).toThrow();

      const telemetry = {
        undoStackBefore: 3,
        undoStackAfter: 4,
        commitState: "committed_unverified" as const,
      };

      const editRes = PremiereEditClipsResultSchema.parse({
        sequenceId: "seq-001",
        action: "trim",
        verified: true,
        ...telemetry,
      });
      expect(editRes.commitState).toBe("committed_unverified");
      expect(editRes.undoStackBefore).toBe(3);
      expect(editRes.undoStackAfter).toBe(4);

      const tracksRes = PremiereManageTracksResultSchema.parse({
        sequenceId: "seq-001",
        action: "add",
        mediaType: "video",
        previousTrackCount: 2,
        currentTrackCount: 3,
        ...telemetry,
      });
      expect(tracksRes.commitState).toBe("committed_unverified");

      const placeRes = PremierePlaceClipsResultSchema.parse({
        sequenceId: "seq-001",
        mode: "overwrite",
        placed: [],
        ...telemetry,
      });
      expect(placeRes.commitState).toBe("committed_unverified");

      // Reject negative / non-integer undo stack counters and invalid commitState
      expect(() =>
        PremiereEditClipsResultSchema.parse({
          sequenceId: "seq-001",
          action: "trim",
          verified: true,
          undoStackBefore: -1,
        }),
      ).toThrow();
      expect(() =>
        PremierePlaceClipsResultSchema.parse({
          sequenceId: "seq-001",
          mode: "overwrite",
          placed: [],
          undoStackAfter: 1.5,
        }),
      ).toThrow();
      expect(() =>
        PremiereManageTracksResultSchema.parse({
          sequenceId: "seq-001",
          action: "add",
          mediaType: "video",
          previousTrackCount: 2,
          currentTrackCount: 3,
          commitState: "pending",
        }),
      ).toThrow();
    });
  });

  describe("v1.4 speech-aware music ducking schemas", () => {
    it("validates PremiereDuckSpeechRegionSchema and PremiereDuckKeyframeSchema", () => {
      expect(PremiereDuckSpeechRegionSchema.parse({ startSec: 1.5, endSec: 4.0 })).toEqual({
        startSec: 1.5,
        endSec: 4.0,
      });
      expect(() => PremiereDuckSpeechRegionSchema.parse({ startSec: 4.0, endSec: 4.0 })).toThrow();
      expect(() => PremiereDuckSpeechRegionSchema.parse({ startSec: -1, endSec: 2.0 })).toThrow();

      const kf = PremiereDuckKeyframeSchema.parse({
        sequenceSec: 5.65,
        sequenceTicks: "1435190400000",
        sourceSec: 5.65,
        sourceTicks: "1435190400000",
        timeOffsetSec: 5.65,
        volumeDb: -14,
        linearLevel: Math.pow(10, -29 / 20),
        interpolation: "bezier",
      });
      expect(kf.volumeDb).toBe(-14);
      expect(() =>
        PremiereDuckKeyframeSchema.parse({
          sequenceSec: 1,
          sequenceTicks: "not-ticks",
          sourceSec: 1,
          sourceTicks: "254016000000",
          timeOffsetSec: 1,
          volumeDb: 0,
          linearLevel: 0.1778,
          interpolation: "linear",
        }),
      ).toThrow();
    });

    it("validates PremiereDuckMusicParamsSchema defaults, audio-only target, dB ordering, source requirement, and NUL-byte rejection", () => {
      const parsed = PremiereDuckMusicParamsSchema.parse({
        musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
        dialogueMediaPath: "C:\\Media\\dialogue.wav",
      });
      expect(parsed).toMatchObject({
        silenceThresholdDb: -32,
        silenceMinDurationSec: 0.35,
        speechOffsetSec: 0,
        normalDb: 0,
        duckDb: -14,
        attackSec: 0.25,
        holdBeforeSec: 0.1,
        holdAfterSec: 0.25,
        releaseSec: 0.4,
        mergeGapSec: 0.5,
        minSpeechDurationSec: 0.15,
        interpolation: "bezier",
        dryRun: false,
      });

      // Rejects video target
      const videoRes = PremiereDuckMusicParamsSchema.safeParse({
        musicTarget: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
        speechRegions: [{ startSec: 1, endSec: 3 }],
      });
      expect(videoRes.success).toBe(false);
      if (!videoRes.success) {
        expect(videoRes.error.issues[0]?.message).toContain(
          "musicTarget.mediaType must be 'audio'",
        );
      }

      // Rejects duckDb > normalDb
      expect(() =>
        PremiereDuckMusicParamsSchema.parse({
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          speechRegions: [{ startSec: 1, endSec: 3 }],
          normalDb: -10,
          duckDb: -6,
        }),
      ).toThrow();

      // Rejects when neither dialogueMediaPath nor speechRegions provided
      expect(() =>
        PremiereDuckMusicParamsSchema.parse({
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
        }),
      ).toThrow();

      // Rejects NUL bytes in dialogueMediaPath and sequenceId
      expect(() =>
        PremiereDuckMusicParamsSchema.parse({
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          dialogueMediaPath: "C:\\Media\\bad\u0000.wav",
        }),
      ).toThrow();
      expect(() =>
        PremiereDuckMusicParamsSchema.parse({
          sequenceId: "seq-\u00001",
          musicTarget: { mediaType: "audio", trackIndex: 1, clipIndex: 0 },
          speechRegions: [{ startSec: 1, endSec: 3 }],
        }),
      ).toThrow();
    });

    it("validates PremiereDuckMusicResultSchema", () => {
      const res = PremiereDuckMusicResultSchema.parse({
        dryRun: true,
        sequenceId: "seq-001",
        clipName: "BGM.wav",
        trackIndex: 1,
        clipIndex: 0,
        mergedSpeechRegionCount: 1,
        keyframeCount: 4,
        keyframes: [
          {
            sequenceSec: 1.65,
            sequenceTicks: "419126400000",
            sourceSec: 1.65,
            sourceTicks: "419126400000",
            timeOffsetSec: 1.65,
            volumeDb: 0,
            linearLevel: Math.pow(10, -15 / 20),
            interpolation: "bezier",
          },
        ],
        applied: false,
      });
      expect(res.warnings).toEqual([]);
      expect(res.applied).toBe(false);
    });
  });
});
