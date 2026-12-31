import {
  PREMIERE_METHODS,
  PremiereApplyEffectOrTransitionResultSchema,
  PremiereBatchExecuteResultSchema,
  PremiereCaptureFrameResultSchema,
  PremiereCheckpointSequenceResultSchema,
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
  PremiereListInstalledAssetsResultSchema,
  PremiereManageMarkersResultSchema,
  PremiereManageTracksResultSchema,
  PremierePlaceClipsResultSchema,
  PremiereRazorTimelineResultSchema,
  PremiereSetClipMotionResultSchema,
  PulseError,
  type ExecutionContext,
  type PermissionTier,
} from "@pulse/protocol";
import { describe, expect, it } from "vitest";
import {
  PremiereUxpHostAdapter,
  loadPremiereUxpApi,
  resolveBatchStepParams,
  resolvePremiereUxpMethodTier,
  type PremiereUxpApi,
  type UxpAction,
  type UxpComponent,
  type UxpComponentChain,
  type UxpComponentParam,
  type UxpMarker,
  type UxpMarkersContainer,
  type UxpProject,
  type UxpProjectItem,
  type UxpSequence,
  type UxpSequenceEditor,
  type UxpTickTime,
  type UxpTrack,
  type UxpTrackItem,
} from "../src/index.js";

const TICKS_PER_SECOND = 254_016_000_000;
const TIMEBASE_30FPS = "8467200000";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function makeCtx(tier: PermissionTier = "destructive"): ExecutionContext {
  return {
    requestId: "req-test-1",
    clientId: "test-client",
    tier,
  };
}

function ticksFromSec(sec: number): UxpTickTime {
  const ticks = Math.round(Math.max(0, sec) * TICKS_PER_SECOND);
  return {
    seconds: sec,
    ticks: String(ticks),
    ticksNumber: ticks,
  };
}

interface MockParamState {
  displayName: string;
  matchName: string;
  value: unknown;
  timeVarying: boolean;
  keyframes: Array<{ timeSec: number; value: unknown; interpolation?: string }>;
}

interface MockComponentState {
  displayName: string;
  matchName: string;
  params: MockParamState[];
}

interface MockClipState {
  id: string;
  name: string;
  projectItemNodeId: string | null;
  mediaPath: string | null;
  startSec: number;
  endSec: number;
  inPointSec: number;
  outPointSec: number;
  disabled: boolean;
  selected: boolean;
  components: MockComponentState[];
  transitions: Array<{ name: string; startSec: number }>;
}

interface MockTrackState {
  name: string;
  muted: boolean;
  locked: boolean;
  clips: MockClipState[];
}

interface MockMarkerState {
  guid: string;
  startSec: number;
  durationSec: number;
  name: string;
  comments: string;
  colorIndex?: number;
}

interface MockSequenceState {
  guid: string;
  name: string;
  width: number;
  height: number;
  timebaseTicks: string;
  playheadSec: number;
  videoTracks: MockTrackState[];
  audioTracks: MockTrackState[];
  markers: MockMarkerState[];
  projectItemNodeId: string;
}

interface MockProjectItemState {
  nodeId: string;
  name: string;
  type: "root" | "bin" | "clip" | "sequence" | "file";
  mediaPath: string | null;
  children: MockProjectItemState[];
}

interface MockProjectData {
  name: string;
  path: string;
  activeSequenceId: string | null;
  undoStackIndex: number;
  sequences: MockSequenceState[];
  rootItem: MockProjectItemState;
  nextId: number;
}

interface MockUxpApiOptions {
  withVideoFilters?: boolean;
  withTransitions?: boolean;
  withRazor?: boolean;
  withSplit?: boolean;
  withEncoderManager?: boolean;
  withExporterFrame?: boolean;
  withExporterSequence?: boolean;
  withKeyframes?: boolean;
  withSetValue?: boolean;
  withMarkerFieldSetters?: boolean;
  withRemoveItems?: boolean;
  withCloneRename?: boolean;
  deferredCommit?: boolean;
  timebaseTicks?: string;
  snapPlaceDeltaTicks?: number;
  localizedComponentNames?: boolean;
  emptyMatchName?: boolean;
  truncatedPng?: boolean;
  appVersion?: string;
}

interface MockUxpController {
  api: PremiereUxpApi;
  stats: {
    lockedAccessCalls: number;
    executeTransactionCalls: number;
    rolledBackCount: number;
    undoLabels: string[];
    deleteSequenceCalledInsideTx: boolean;
    deleteSequenceCalls: number;
  };
  getData(): MockProjectData;
}

function makeDefaultComponents(
  mediaType: "video" | "audio",
  localized = false,
): MockComponentState[] {
  if (mediaType === "audio") {
    return [
      {
        displayName: localized ? "Lautstärke" : "Volume",
        matchName: "ADBE Audio Volume",
        params: [
          {
            displayName: localized ? "Pegel" : "Level",
            matchName: "ADBE Volume Level",
            value: 0.17782794,
            timeVarying: false,
            keyframes: [],
          },
        ],
      },
    ];
  }
  return [
    {
      displayName: localized ? "Bewegung" : "Motion",
      matchName: "AE.ADBE Motion",
      params: [
        {
          displayName: localized ? "Position DE" : "Position",
          matchName: "ADBE Position",
          value: [0.5, 0.5],
          timeVarying: false,
          keyframes: [],
        },
        {
          displayName: localized ? "Skalierung" : "Scale",
          matchName: "ADBE Scale",
          value: 100,
          timeVarying: false,
          keyframes: [],
        },
        {
          displayName: localized ? "Skalierungsbreite" : "Scale Width",
          matchName: "ADBE Scale Width",
          value: 100,
          timeVarying: false,
          keyframes: [],
        },
        {
          displayName: localized ? "Gleichmäßig skalieren" : "Uniform Scale",
          matchName: "ADBE Uniform Scale",
          value: true,
          timeVarying: false,
          keyframes: [],
        },
        {
          displayName: localized ? "Drehung" : "Rotation",
          matchName: "ADBE Rotation",
          value: 0,
          timeVarying: false,
          keyframes: [],
        },
        {
          displayName: localized ? "Ankerpunkt" : "Anchor Point",
          matchName: "ADBE Anchor Point",
          value: [0.5, 0.5],
          timeVarying: false,
          keyframes: [],
        },
      ],
    },
    {
      displayName: localized ? "Deckkraft" : "Opacity",
      matchName: "AE.ADBE Opacity",
      params: [
        {
          displayName: localized ? "Deckkraftwert" : "Opacity",
          matchName: "ADBE Opacity Level",
          value: 100,
          timeVarying: false,
          keyframes: [],
        },
      ],
    },
  ];
}

function createMockPremiereUxpApi(options: MockUxpApiOptions = {}): MockUxpController {
  const {
    withVideoFilters = true,
    withTransitions = true,
    withRazor = false,
    withSplit = true,
    withEncoderManager = true,
    withExporterFrame = true,
    withExporterSequence = false,
    withKeyframes = true,
    withSetValue = true,
    withMarkerFieldSetters = true,
    withRemoveItems = true,
    withCloneRename = true,
    deferredCommit = false,
    timebaseTicks = TIMEBASE_30FPS,
    snapPlaceDeltaTicks = 0,
    localizedComponentNames = false,
    emptyMatchName = false,
    truncatedPng = false,
    appVersion = "25.6.0",
  } = options;

  let data: MockProjectData = {
    name: "DemoEdit.prproj",
    path: "D:/Projects/DemoEdit.prproj",
    activeSequenceId: "seq-1",
    undoStackIndex: 5,
    nextId: 100,
    rootItem: {
      nodeId: "root-0",
      name: "Root",
      type: "root",
      mediaPath: null,
      children: [
        {
          nodeId: "bin-footage",
          name: "Footage",
          type: "bin",
          mediaPath: null,
          children: [
            {
              nodeId: "item-clip-1",
              name: "intro.mp4",
              type: "clip",
              mediaPath: "D:/Media/intro.mp4",
              children: [],
            },
            {
              nodeId: "item-clip-2",
              name: "broll.mp4",
              type: "clip",
              mediaPath: "D:/Media/broll.mp4",
              children: [],
            },
          ],
        },
        {
          nodeId: "item-seq-1",
          name: "Main Edit",
          type: "sequence",
          mediaPath: null,
          children: [],
        },
      ],
    },
    sequences: [
      {
        guid: "seq-1",
        name: "Main Edit",
        width: 1920,
        height: 1080,
        timebaseTicks,
        playheadSec: 4,
        projectItemNodeId: "item-seq-1",
        videoTracks: [
          {
            name: "V1",
            muted: false,
            locked: false,
            clips: [
              {
                id: "clip-v1-0",
                name: "intro.mp4",
                projectItemNodeId: "item-clip-1",
                mediaPath: "D:/Media/intro.mp4",
                startSec: 0,
                endSec: 10,
                inPointSec: 0,
                outPointSec: 10,
                disabled: false,
                selected: true,
                components: makeDefaultComponents("video", localizedComponentNames),
                transitions: [],
              },
            ],
          },
          {
            name: "V2",
            muted: false,
            locked: false,
            clips: [],
          },
        ],
        audioTracks: [
          {
            name: "A1",
            muted: false,
            locked: false,
            clips: [
              {
                id: "clip-a1-0",
                name: "intro.mp4",
                projectItemNodeId: "item-clip-1",
                mediaPath: "D:/Media/intro.mp4",
                startSec: 0,
                endSec: 10,
                inPointSec: 0,
                outPointSec: 10,
                disabled: false,
                selected: false,
                components: makeDefaultComponents("audio", localizedComponentNames),
                transitions: [],
              },
            ],
          },
        ],
        markers: [
          {
            guid: "marker-1",
            startSec: 2,
            durationSec: 0.5,
            name: "Hook",
            comments: "Opening hook",
            colorIndex: 1,
          },
        ],
      },
    ],
  };

  const stats = {
    lockedAccessCalls: 0,
    executeTransactionCalls: 0,
    rolledBackCount: 0,
    undoLabels: [] as string[],
    deleteSequenceCalledInsideTx: false,
    deleteSequenceCalls: 0,
  };
  let insideTransaction = false;

  type ExecutableAction = UxpAction & { __run: () => void };

  function makeAction(run: () => void): ExecutableAction {
    return { __run: run } as ExecutableAction;
  }

  function findItemByNodeId(
    node: MockProjectItemState,
    nodeId: string,
  ): MockProjectItemState | null {
    if (node.nodeId === nodeId) {
      return node;
    }
    for (const child of node.children) {
      const found = findItemByNodeId(child, nodeId);
      if (found) {
        return found;
      }
    }
    return null;
  }

  function findParentOfItem(
    node: MockProjectItemState,
    nodeId: string,
  ): MockProjectItemState | null {
    for (const child of node.children) {
      if (child.nodeId === nodeId) {
        return node;
      }
      const nested = findParentOfItem(child, nodeId);
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  function getSeqState(guid: string): MockSequenceState {
    const seq = data.sequences.find((s) => s.guid === guid);
    if (!seq) {
      throw new Error(`Sequence not found in mock: ${guid}`);
    }
    return seq;
  }

  function wrapProjectItem(nodeId: string): UxpProjectItem {
    const getNode = (): MockProjectItemState => {
      const found = findItemByNodeId(data.rootItem, nodeId);
      if (!found) {
        throw new Error(`ProjectItem not found: ${nodeId}`);
      }
      return found;
    };
    return {
      get name() {
        return getNode().name;
      },
      get nodeId() {
        return getNode().nodeId;
      },
      get type() {
        return getNode().type;
      },
      get isBin() {
        return getNode().type === "bin" || getNode().type === "root";
      },
      getName: () => getNode().name,
      getNodeId: () => getNode().nodeId,
      getMediaPath: () => getNode().mediaPath,
      getItems: () => getNode().children.map((c) => wrapProjectItem(c.nodeId)),
      createBinAction: (binName: string) =>
        makeAction(() => {
          const parent = getNode();
          const newId = `bin-${data.nextId++}`;
          parent.children.push({
            nodeId: newId,
            name: binName,
            type: "bin",
            mediaPath: null,
            children: [],
          });
        }),
      createMoveItemAction: (item: UxpProjectItem, destinationBin: UxpProjectItem) =>
        makeAction(() => {
          const itemId = item.nodeId ?? "";
          const destId = destinationBin.nodeId ?? "";
          const sourceParent = findParentOfItem(data.rootItem, itemId);
          const targetBin = findItemByNodeId(data.rootItem, destId);
          if (!sourceParent || !targetBin) {
            return;
          }
          const idx = sourceParent.children.findIndex((c) => c.nodeId === itemId);
          if (idx >= 0) {
            const [moved] = sourceParent.children.splice(idx, 1);
            if (moved) {
              targetBin.children.push(moved);
            }
          }
        }),
      createRemoveItemAction: (item: UxpProjectItem) =>
        makeAction(() => {
          const itemId = item.nodeId ?? "";
          const parent = findParentOfItem(data.rootItem, itemId);
          if (!parent) {
            return;
          }
          const idx = parent.children.findIndex((c) => c.nodeId === itemId);
          if (idx >= 0) {
            parent.children.splice(idx, 1);
          }
        }),
      createSetInPointAction: () => makeAction(() => undefined),
      createSetOutPointAction: () => makeAction(() => undefined),
    };
  }

  function wrapParam(
    seqGuid: string,
    mediaType: "video" | "audio",
    trackIndex: number,
    clipId: string,
    compIndex: number,
    paramIndex: number,
  ): UxpComponentParam {
    const getParam = (): MockParamState => {
      const seq = getSeqState(seqGuid);
      const tracks = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
      const clip = tracks[trackIndex]?.clips.find((c) => c.id === clipId);
      const param = clip?.components[compIndex]?.params[paramIndex];
      if (!param) {
        throw new Error("Mock param not found");
      }
      return param;
    };

    const paramObj: UxpComponentParam = {
      get displayName() {
        return getParam().displayName;
      },
      get matchName() {
        return getParam().matchName;
      },
      getDisplayName: () => getParam().displayName,
      getMatchName: () => getParam().matchName,
      getValue: () => getParam().value,
      isTimeVarying: () => getParam().timeVarying,
      createSetTimeVaryingAction: (tv: boolean) =>
        makeAction(() => {
          getParam().timeVarying = tv;
        }),
    };

    if (withSetValue) {
      paramObj.createSetValueAction = (val: unknown) =>
        makeAction(() => {
          getParam().value = val;
        });
    }

    if (withKeyframes) {
      paramObj.createAddKeyframeAction = (
        time: UxpTickTime,
        val: unknown,
        interpolation?: string,
      ) =>
        makeAction(() => {
          const p = getParam();
          p.timeVarying = true;
          const timeSec =
            typeof time.seconds === "number"
              ? time.seconds
              : Number(time.ticks ?? 0) / TICKS_PER_SECOND;
          p.keyframes.push({ timeSec, value: val, interpolation });
        });
    }

    return paramObj;
  }

  function wrapComponent(
    seqGuid: string,
    mediaType: "video" | "audio",
    trackIndex: number,
    clipId: string,
    compIndex: number,
  ): UxpComponent {
    const getComp = (): MockComponentState => {
      const seq = getSeqState(seqGuid);
      const tracks = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
      const clip = tracks[trackIndex]?.clips.find((c) => c.id === clipId);
      const comp = clip?.components[compIndex];
      if (!comp) {
        throw new Error("Mock component not found");
      }
      return comp;
    };
    return {
      get displayName() {
        return getComp().displayName;
      },
      get matchName() {
        return getComp().matchName;
      },
      getDisplayName: () => getComp().displayName,
      getMatchName: () => getComp().matchName,
      getParamList: () =>
        getComp().params.map((_, pi) =>
          wrapParam(seqGuid, mediaType, trackIndex, clipId, compIndex, pi),
        ),
    };
  }

  function wrapComponentChain(
    seqGuid: string,
    mediaType: "video" | "audio",
    trackIndex: number,
    clipId: string,
  ): UxpComponentChain {
    const getClip = (): MockClipState => {
      const seq = getSeqState(seqGuid);
      const tracks = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
      const clip = tracks[trackIndex]?.clips.find((c) => c.id === clipId);
      if (!clip) {
        throw new Error("Mock clip not found");
      }
      return clip;
    };

    const addComponentAction = (component: UxpComponent): UxpAction =>
      makeAction(() => {
        const clip = getClip();
        const displayName = component.displayName ?? "Unknown Filter";
        const matchName = component.matchName ?? displayName;
        clip.components.push({
          displayName,
          matchName,
          params: [
            {
              displayName: "Blurriness",
              matchName: "ADBE Gaussian Blur 2-0001",
              value: 0,
              timeVarying: false,
              keyframes: [],
            },
          ],
        });
      });

    return {
      getComponentCount: () => getClip().components.length,
      getComponents: () =>
        getClip().components.map((_, ci) =>
          wrapComponent(seqGuid, mediaType, trackIndex, clipId, ci),
        ),
      createAddVideoFilterAction: addComponentAction,
      createAppendComponentAction: addComponentAction,
      createRemoveComponentAction: (component: UxpComponent) =>
        makeAction(() => {
          const clip = getClip();
          const targetName = (component.displayName ?? component.matchName ?? "").toLowerCase();
          const idx = clip.components.findIndex(
            (c) =>
              c.displayName.toLowerCase() === targetName ||
              c.matchName.toLowerCase() === targetName,
          );
          if (idx >= 0) {
            clip.components.splice(idx, 1);
          }
        }),
    };
  }

  function wrapTrackItem(
    seqGuid: string,
    mediaType: "video" | "audio",
    trackIndex: number,
    clipId: string,
  ): UxpTrackItem {
    const getClip = (): MockClipState => {
      const seq = getSeqState(seqGuid);
      const tracks = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
      const clip = tracks[trackIndex]?.clips.find((c) => c.id === clipId);
      if (!clip) {
        throw new Error(`Mock clip ${clipId} not found`);
      }
      return clip;
    };

    const readSec = (time: UxpTickTime): number => {
      if (typeof time.seconds === "number") {
        return time.seconds;
      }
      return Number(time.ticks ?? 0) / TICKS_PER_SECOND;
    };

    return {
      get name() {
        return getClip().name;
      },
      getName: () => getClip().name,
      getProjectItem: () => {
        const nid = getClip().projectItemNodeId;
        return nid ? wrapProjectItem(nid) : null;
      },
      getStartTime: () => ticksFromSec(getClip().startSec),
      getEndTime: () => ticksFromSec(getClip().endSec),
      getInPoint: () => ticksFromSec(getClip().inPointSec),
      getOutPoint: () => ticksFromSec(getClip().outPointSec),
      isDisabled: () => getClip().disabled,
      isSelected: () => getClip().selected,
      getComponentChain: () => wrapComponentChain(seqGuid, mediaType, trackIndex, clipId),
      createSetStartAction: (t) =>
        makeAction(() => {
          getClip().startSec = readSec(t);
        }),
      createSetEndAction: (t) =>
        makeAction(() => {
          getClip().endSec = readSec(t);
        }),
      createSetInPointAction: (t) =>
        makeAction(() => {
          getClip().inPointSec = readSec(t);
        }),
      createSetOutPointAction: (t) =>
        makeAction(() => {
          getClip().outPointSec = readSec(t);
        }),
      createSetDisabledAction: (disabled) =>
        makeAction(() => {
          getClip().disabled = disabled;
        }),
      createAddVideoTransitionAction: (transition: unknown) =>
        makeAction(() => {
          const clip = getClip();
          const trName =
            typeof transition === "object" && transition !== null && "name" in transition
              ? String((transition as { name: unknown }).name)
              : String(transition);
          clip.transitions.push({ name: trName, startSec: clip.startSec });
        }),
      createRemoveVideoTransitionAction: (name?: string) =>
        makeAction(() => {
          const clip = getClip();
          const idx = clip.transitions.findIndex(
            (t) => !name || t.name.toLowerCase() === name.toLowerCase(),
          );
          if (idx >= 0) {
            clip.transitions.splice(idx, 1);
          }
        }),
    };
  }

  function wrapTrack(seqGuid: string, mediaType: "video" | "audio", trackIndex: number): UxpTrack {
    const getTrack = (): MockTrackState => {
      const seq = getSeqState(seqGuid);
      const tracks = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
      const track = tracks[trackIndex];
      if (!track) {
        throw new Error(`Mock track ${mediaType}[${trackIndex}] not found`);
      }
      return track;
    };

    return {
      get name() {
        return getTrack().name;
      },
      index: trackIndex,
      getName: () => getTrack().name,
      getTrackItems: () =>
        getTrack().clips.map((c) => wrapTrackItem(seqGuid, mediaType, trackIndex, c.id)),
      isMuted: () => getTrack().muted,
      isLocked: () => getTrack().locked,
      createSetMutedAction: (muted) =>
        makeAction(() => {
          getTrack().muted = muted;
        }),
      createSetLockedAction: (locked) =>
        makeAction(() => {
          getTrack().locked = locked;
        }),
      getTransitions: () =>
        getTrack().clips.flatMap((c) =>
          c.transitions.map((t) => ({ name: t.name, start: ticksFromSec(t.startSec) })),
        ),
    };
  }

  function wrapMarker(seqGuid: string, markerGuid: string): UxpMarker {
    const getMarker = (): MockMarkerState => {
      const seq = getSeqState(seqGuid);
      const m = seq.markers.find((x) => x.guid === markerGuid);
      if (!m) {
        throw new Error(`Marker not found: ${markerGuid}`);
      }
      return m;
    };
    const markerObj: UxpMarker = {
      guid: markerGuid,
      getStart: () => ticksFromSec(getMarker().startSec),
      getDuration: () => ticksFromSec(getMarker().durationSec),
      getName: () => getMarker().name,
      getComments: () => getMarker().comments,
      getColorIndex: () => getMarker().colorIndex,
    };
    if (withMarkerFieldSetters) {
      markerObj.createSetNameAction = (name) =>
        makeAction(() => {
          getMarker().name = name;
        });
      markerObj.createSetCommentsAction = (comments) =>
        makeAction(() => {
          getMarker().comments = comments;
        });
      markerObj.createSetDurationAction = (duration) =>
        makeAction(() => {
          getMarker().durationSec =
            typeof duration.seconds === "number"
              ? duration.seconds
              : Number(duration.ticks ?? 0) / TICKS_PER_SECOND;
        });
      markerObj.createSetColorByIndexAction = (colorIndex) =>
        makeAction(() => {
          getMarker().colorIndex = colorIndex;
        });
    }
    return markerObj;
  }

  function wrapSequence(guid: string): UxpSequence {
    const getSeq = (): MockSequenceState => getSeqState(guid);
    return {
      get guid() {
        return getSeq().guid;
      },
      get name() {
        return getSeq().name;
      },
      getName: () => getSeq().name,
      getFrameSize: () => ({ width: getSeq().width, height: getSeq().height }),
      getTimebase: () => getSeq().timebaseTicks,
      getEndTime: () => {
        const seq = getSeq();
        let maxEnd = 0;
        for (const t of [...seq.videoTracks, ...seq.audioTracks]) {
          for (const c of t.clips) {
            if (c.endSec > maxEnd) {
              maxEnd = c.endSec;
            }
          }
        }
        return ticksFromSec(maxEnd);
      },
      getPlayerPosition: () => ticksFromSec(getSeq().playheadSec),
      getVideoTrackCount: () => getSeq().videoTracks.length,
      getAudioTrackCount: () => getSeq().audioTracks.length,
      getVideoTracks: () => getSeq().videoTracks.map((_, idx) => wrapTrack(guid, "video", idx)),
      getAudioTracks: () => getSeq().audioTracks.map((_, idx) => wrapTrack(guid, "audio", idx)),
      getVideoTrack: (idx) =>
        idx >= 0 && idx < getSeq().videoTracks.length ? wrapTrack(guid, "video", idx) : null,
      getAudioTrack: (idx) =>
        idx >= 0 && idx < getSeq().audioTracks.length ? wrapTrack(guid, "audio", idx) : null,
      getProjectItem: () => wrapProjectItem(getSeq().projectItemNodeId),
      createCloneAction: () =>
        makeAction(() => {
          const orig = getSeq();
          const clonedGuid = `seq-${data.nextId++}`;
          const clonedItemId = `item-${clonedGuid}`;
          const cloned: MockSequenceState = structuredClone(orig);
          cloned.guid = clonedGuid;
          cloned.name = `${orig.name} Copy`;
          cloned.projectItemNodeId = clonedItemId;
          data.sequences.push(cloned);
          data.rootItem.children.push({
            nodeId: clonedItemId,
            name: cloned.name,
            type: "sequence",
            mediaPath: null,
            children: [],
          });
        }),
      ...(withCloneRename
        ? {
            createRenameAction: (newName: string) =>
              makeAction(() => {
                const seq = getSeq();
                seq.name = newName;
                const pi = findItemByNodeId(data.rootItem, seq.projectItemNodeId);
                if (pi) {
                  pi.name = newName;
                }
              }),
          }
        : {}),
    };
  }

  function createSequenceEditor(seqGuid: string): UxpSequenceEditor {
    const placeClipAction = (
      projectItem: UxpProjectItem,
      time: UxpTickTime,
      videoTrackIndex: number,
      audioTrackIndex: number,
    ): UxpAction =>
      makeAction(() => {
        const seq = getSeqState(seqGuid);
        const rawStartSec =
          typeof time.seconds === "number"
            ? time.seconds
            : Number(time.ticks ?? 0) / TICKS_PER_SECOND;
        const startSec = rawStartSec + snapPlaceDeltaTicks / TICKS_PER_SECOND;
        const duration = 5;
        const nodeId = projectItem.nodeId ?? null;
        const itemState = nodeId ? findItemByNodeId(data.rootItem, nodeId) : null;
        const clipName = itemState?.name ?? projectItem.name ?? "clip";
        const mediaPath = itemState?.mediaPath ?? null;

        if (videoTrackIndex >= 0 && videoTrackIndex < seq.videoTracks.length) {
          seq.videoTracks[videoTrackIndex]!.clips.push({
            id: `clip-v-${data.nextId++}`,
            name: clipName,
            projectItemNodeId: nodeId,
            mediaPath,
            startSec,
            endSec: startSec + duration,
            inPointSec: 0,
            outPointSec: duration,
            disabled: false,
            selected: false,
            components: makeDefaultComponents("video"),
            transitions: [],
          });
        }
        if (audioTrackIndex >= 0 && audioTrackIndex < seq.audioTracks.length) {
          seq.audioTracks[audioTrackIndex]!.clips.push({
            id: `clip-a-${data.nextId++}`,
            name: clipName,
            projectItemNodeId: nodeId,
            mediaPath,
            startSec,
            endSec: startSec + duration,
            inPointSec: 0,
            outPointSec: duration,
            disabled: false,
            selected: false,
            components: makeDefaultComponents("audio"),
            transitions: [],
          });
        }
      });

    const editor: UxpSequenceEditor = {
      createOverwriteItemAction: placeClipAction,
      createInsertProjectItemAction: placeClipAction,
      ...(withRemoveItems
        ? {
            createRemoveItemsAction: (items: UxpTrackItem[]) =>
              makeAction(() => {
                const seq = getSeqState(seqGuid);
                const targets = items.map((item) => ({
                  name: item.name,
                  startSec: (item.getStartTime?.() as UxpTickTime | undefined)?.seconds ?? -1,
                }));
                for (const target of targets) {
                  let removed = false;
                  for (const tracks of [seq.videoTracks, seq.audioTracks]) {
                    for (const tr of tracks) {
                      const idx = tr.clips.findIndex(
                        (c) =>
                          c.name === target.name && Math.abs(c.startSec - target.startSec) < 0.001,
                      );
                      if (idx >= 0) {
                        tr.clips.splice(idx, 1);
                        removed = true;
                        break;
                      }
                    }
                    if (removed) {
                      break;
                    }
                  }
                }
              }),
          }
        : {}),
      createAddTracksAction: (mediaType, count) =>
        makeAction(() => {
          const seq = getSeqState(seqGuid);
          const list = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
          const prefix = mediaType === "audio" ? "A" : "V";
          for (let i = 0; i < count; i += 1) {
            list.push({
              name: `${prefix}${list.length + 1}`,
              muted: false,
              locked: false,
              clips: [],
            });
          }
        }),
      createRemoveTracksAction: (mediaType, trackIndex) =>
        makeAction(() => {
          const seq = getSeqState(seqGuid);
          const list = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
          list.splice(trackIndex, 1);
        }),
    };

    if (withSplit) {
      editor.createSplitItemAction = (item: UxpTrackItem, time: UxpTickTime) =>
        makeAction(() => {
          const seq = getSeqState(seqGuid);
          const splitSec =
            typeof time.seconds === "number"
              ? time.seconds
              : Number(time.ticks ?? 0) / TICKS_PER_SECOND;
          const targetStart = (item.getStartTime?.() as UxpTickTime | undefined)?.seconds ?? -1;
          for (const tracks of [seq.videoTracks, seq.audioTracks]) {
            for (const tr of tracks) {
              const idx = tr.clips.findIndex(
                (c) => c.name === item.name && Math.abs(c.startSec - targetStart) < 0.001,
              );
              if (idx >= 0) {
                const orig = tr.clips[idx]!;
                if (splitSec > orig.startSec && splitSec < orig.endSec) {
                  const right: MockClipState = structuredClone(orig);
                  right.id = `clip-split-${data.nextId++}`;
                  const delta = splitSec - orig.startSec;
                  right.startSec = splitSec;
                  right.inPointSec = orig.inPointSec + delta;
                  orig.endSec = splitSec;
                  orig.outPointSec = orig.inPointSec + delta;
                  tr.clips.splice(idx + 1, 0, right);
                }
                return;
              }
            }
          }
        });
    }

    if (withRazor) {
      editor.createRazorAction = (mediaType, trackIndex, time) =>
        makeAction(() => {
          const seq = getSeqState(seqGuid);
          const tracks = mediaType === "audio" ? seq.audioTracks : seq.videoTracks;
          const tr = tracks[trackIndex];
          if (!tr) {
            return;
          }
          const splitSec =
            typeof time.seconds === "number"
              ? time.seconds
              : Number(time.ticks ?? 0) / TICKS_PER_SECOND;
          for (let i = 0; i < tr.clips.length; i += 1) {
            const orig = tr.clips[i]!;
            if (splitSec > orig.startSec && splitSec < orig.endSec) {
              const right: MockClipState = structuredClone(orig);
              right.id = `clip-razor-${data.nextId++}`;
              const delta = splitSec - orig.startSec;
              right.startSec = splitSec;
              right.inPointSec = orig.inPointSec + delta;
              orig.endSec = splitSec;
              orig.outPointSec = orig.inPointSec + delta;
              tr.clips.splice(i + 1, 0, right);
              i += 1;
            }
          }
        });
    }

    return editor;
  }

  const project: UxpProject = {
    get name() {
      return data.name;
    },
    get path() {
      return data.path;
    },
    getName: () => data.name,
    getPath: () => data.path,
    getActiveSequence: () => (data.activeSequenceId ? wrapSequence(data.activeSequenceId) : null),
    setActiveSequence: (seq) => {
      data.activeSequenceId = seq.guid;
    },
    getSequences: () => data.sequences.map((s) => wrapSequence(s.guid)),
    getRootItem: () => wrapProjectItem(data.rootItem.nodeId),
    lockedAccess: <T>(cb: () => T): T => {
      stats.lockedAccessCalls += 1;
      const result = cb();
      if (
        deferredCommit &&
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function"
      ) {
        throw new Error(
          "Premiere Pro 25.6+ lockedAccess() requires a strictly synchronous callback (received Promise)",
        );
      }
      return result;
    },
    executeTransaction: (cb, undoLabel) => {
      stats.executeTransactionCalls += 1;
      if (undoLabel) {
        stats.undoLabels.push(undoLabel);
      }
      const snapshot = structuredClone(data);
      const pendingActions: ExecutableAction[] = [];
      const compoundAction = {
        addAction(action: UxpAction) {
          if (deferredCommit) {
            pendingActions.push(action as ExecutableAction);
          } else {
            (action as ExecutableAction).__run();
          }
        },
      };
      insideTransaction = true;
      try {
        const cbResult = cb(compoundAction) as unknown;
        if (
          deferredCommit &&
          cbResult !== null &&
          (typeof cbResult === "object" || typeof cbResult === "function") &&
          typeof (cbResult as { then?: unknown }).then === "function"
        ) {
          throw new Error(
            "Premiere Pro 25.6+ executeTransaction() requires a strictly synchronous callback (received Promise)",
          );
        }
        if (deferredCommit) {
          for (const action of pendingActions) {
            action.__run();
          }
        }
        data.undoStackIndex += 1;
        return true;
      } catch (err) {
        data = snapshot;
        stats.rolledBackCount += 1;
        throw err;
      } finally {
        insideTransaction = false;
      }
    },
    importFiles: async (files, _suppressUI, targetBin) => {
      const targetId = targetBin.nodeId ?? data.rootItem.nodeId;
      const bin = findItemByNodeId(data.rootItem, targetId) ?? data.rootItem;
      for (const filePath of files) {
        const base = filePath.split(/[\\/]/).pop() ?? filePath;
        bin.children.push({
          nodeId: `item-imp-${data.nextId++}`,
          name: base,
          type: "clip",
          mediaPath: filePath,
          children: [],
        });
      }
      return true;
    },
    createSequenceFromPreset: async (name) => {
      const seqGuid = `seq-${data.nextId++}`;
      const itemId = `item-${seqGuid}`;
      data.sequences.push({
        guid: seqGuid,
        name,
        width: 1920,
        height: 1080,
        timebaseTicks: TIMEBASE_30FPS,
        playheadSec: 0,
        projectItemNodeId: itemId,
        videoTracks: [{ name: "V1", muted: false, locked: false, clips: [] }],
        audioTracks: [{ name: "A1", muted: false, locked: false, clips: [] }],
        markers: [],
      });
      data.rootItem.children.push({
        nodeId: itemId,
        name,
        type: "sequence",
        mediaPath: null,
        children: [],
      });
      data.activeSequenceId = seqGuid;
      return wrapSequence(seqGuid);
    },
    createSequenceFromMedia: async (name, items) => {
      const seqGuid = `seq-${data.nextId++}`;
      const itemId = `item-${seqGuid}`;
      const clips: MockClipState[] = items.map((it, idx) => ({
        id: `clip-seq-${data.nextId++}`,
        name: it.name,
        projectItemNodeId: it.nodeId ?? null,
        mediaPath: null,
        startSec: idx * 5,
        endSec: (idx + 1) * 5,
        inPointSec: 0,
        outPointSec: 5,
        disabled: false,
        selected: false,
        components: makeDefaultComponents("video"),
        transitions: [],
      }));
      data.sequences.push({
        guid: seqGuid,
        name,
        width: 1920,
        height: 1080,
        timebaseTicks: TIMEBASE_30FPS,
        playheadSec: 0,
        projectItemNodeId: itemId,
        videoTracks: [{ name: "V1", muted: false, locked: false, clips }],
        audioTracks: [{ name: "A1", muted: false, locked: false, clips: [] }],
        markers: [],
      });
      data.rootItem.children.push({
        nodeId: itemId,
        name,
        type: "sequence",
        mediaPath: null,
        children: [],
      });
      data.activeSequenceId = seqGuid;
      return wrapSequence(seqGuid);
    },
    deleteSequence: async (seq) => {
      stats.deleteSequenceCalls += 1;
      if (insideTransaction) {
        stats.deleteSequenceCalledInsideTx = true;
      }
      const idx = data.sequences.findIndex((s) => s.guid === seq.guid);
      if (idx >= 0) {
        data.sequences.splice(idx, 1);
        return true;
      }
      return false;
    },
    getUndoStackIndex: () => data.undoStackIndex,
    undo: (steps = 1) => {
      data.undoStackIndex = Math.max(0, data.undoStackIndex - steps);
      return data.undoStackIndex;
    },
  };

  const api: PremiereUxpApi = {
    appVersion,
    Project: {
      getActiveProject: () => project,
    },
    TickTime: {
      createWithSeconds: (sec) => ticksFromSec(sec),
      createWithTicks: (ticks) => ({
        ticks,
        ticksNumber: Number(ticks),
        seconds: Number(ticks) / TICKS_PER_SECOND,
      }),
    },
    SequenceEditor: {
      getEditor: (seq) => createSequenceEditor(seq.guid),
    },
    Markers: {
      getMarkers: (seq): UxpMarkersContainer => ({
        getMarkers: () => getSeqState(seq.guid).markers.map((m) => wrapMarker(seq.guid, m.guid)),
        createAddMarkerAction: (name, _type, start, duration, comments, colorIndex) =>
          makeAction(() => {
            const s = getSeqState(seq.guid);
            const startSec =
              typeof start.seconds === "number"
                ? start.seconds
                : Number(start.ticks ?? 0) / TICKS_PER_SECOND;
            const durationSec = duration
              ? typeof duration.seconds === "number"
                ? duration.seconds
                : Number(duration.ticks ?? 0) / TICKS_PER_SECOND
              : 0;
            s.markers.push({
              guid: `marker-${data.nextId++}`,
              startSec,
              durationSec,
              name,
              comments: comments ?? "",
              colorIndex,
            });
          }),
        createRemoveMarkerAction: (marker) =>
          makeAction(() => {
            const s = getSeqState(seq.guid);
            const idx = s.markers.findIndex((m) => m.guid === marker.guid);
            if (idx >= 0) {
              s.markers.splice(idx, 1);
            }
          }),
      }),
    },
  };

  if (withVideoFilters) {
    api.VideoFilterFactory = {
      getDisplayNames: () => ["Gaussian Blur", "Lumetri Color"],
      getMatchNames: () =>
        emptyMatchName ? ["", "AE.ADBE Lumetri"] : ["AE.ADBE Gaussian Blur 2", "AE.ADBE Lumetri"],
      createComponent: (matchName) => {
        if (
          matchName === "AE.ADBE Gaussian Blur 2" ||
          matchName.toLowerCase() === "gaussian blur"
        ) {
          return {
            displayName: "Gaussian Blur",
            matchName: "AE.ADBE Gaussian Blur 2",
          };
        }
        if (matchName === "AE.ADBE Lumetri" || matchName.toLowerCase() === "lumetri color") {
          return {
            displayName: "Lumetri Color",
            matchName: "AE.ADBE Lumetri",
          };
        }
        return null;
      },
    };
  }

  if (withTransitions) {
    api.TransitionFactory = {
      getVideoTransitionDisplayNames: () => ["Cross Dissolve", "Dip to Black"],
      getVideoTransitionMatchNames: () => ["AE.ADBE Cross Dissolve New", "AE.ADBE Dip To Black"],
      createVideoTransition: (matchName) => {
        if (
          matchName === "AE.ADBE Cross Dissolve New" ||
          matchName.toLowerCase() === "cross dissolve"
        ) {
          return { name: "Cross Dissolve", matchName: "AE.ADBE Cross Dissolve New" };
        }
        return null;
      },
    };
  }

  if (withEncoderManager) {
    api.EncoderManager = {
      exportSequence: async (_seq, _out, _preset, _range, opts) => ({
        jobId: "ame-job-42",
        queued: true,
        batchStarted: Boolean(opts?.startBatch),
      }),
    };
  }

  if (withExporterFrame || withExporterSequence) {
    api.Exporter = {};
    if (withExporterFrame) {
      api.Exporter.exportFramePNG = async () => ({
        bytes: truncatedPng ? VALID_PNG_BYTES.subarray(0, 24) : VALID_PNG_BYTES,
        width: 1920,
        height: 1080,
      });
    }
    if (withExporterSequence) {
      api.Exporter.exportSequence = async (_seq, _out, _preset, _range, opts) => ({
        jobId: "exp-job-99",
        queued: true,
        batchStarted: Boolean(opts?.startBatch),
      });
    }
  }

  return {
    api,
    stats,
    getData: () => data,
  };
}

describe("loadPremiereUxpApi", () => {
  it("throws ERR_HOST_UNREACHABLE outside Adobe Premiere Pro UXP runtime", () => {
    expect(() => loadPremiereUxpApi()).toThrowError(PulseError);
    try {
      loadPremiereUxpApi();
    } catch (err) {
      expect(err).toBeInstanceOf(PulseError);
      expect((err as PulseError).code).toBe("ERR_HOST_UNREACHABLE");
    }
  });
});

describe("resolveBatchStepParams", () => {
  const completedSteps = [
    {
      id: "placeStep",
      result: {
        sequenceId: "seq-1",
        placed: [{ startTicks: "508032000000", startSec: 2 }],
      },
    },
    {
      id: "markerStep",
      result: {
        marker: { guid: "marker-99" },
      },
    },
  ];

  it("resolves $steps[0].*, $steps.<id>.*, and $<id>.* recursively", () => {
    const resolved = resolveBatchStepParams(
      {
        sequenceId: "$steps[0].sequenceId",
        target: {
          mediaType: "video",
          trackIndex: 0,
          startTicks: "$steps.placeStep.placed[0].startTicks",
        },
        tags: ["$markerStep.marker.guid", "literal"],
      },
      completedSteps,
    );

    expect(resolved).toEqual({
      sequenceId: "seq-1",
      target: {
        mediaType: "video",
        trackIndex: 0,
        startTicks: "508032000000",
      },
      tags: ["marker-99", "literal"],
    });
  });

  it("blocks __proto__, prototype, and constructor segments with ERR_INVALID_PARAMS", () => {
    for (const forbidden of [
      "$steps[0].__proto__.polluted",
      "$placeStep.constructor.name",
      "$steps.placeStep.prototype.foo",
    ]) {
      expect(() => resolveBatchStepParams({ field: forbidden }, completedSteps)).toThrowError(
        PulseError,
      );
      try {
        resolveBatchStepParams({ field: forbidden }, completedSteps);
      } catch (err) {
        expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
      }
    }
  });

  it("blocks any $... reference inside params.action with ERR_INVALID_PARAMS", () => {
    expect(() =>
      resolveBatchStepParams({ action: "$steps[0].sequenceId" }, completedSteps),
    ).toThrowError(PulseError);
    try {
      resolveBatchStepParams({ action: "$placeStep.sequenceId" }, completedSteps);
    } catch (err) {
      expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
    }
  });
});

describe("PremiereUxpHostAdapter", () => {
  describe("capabilities & validation", () => {
    it("reports UXP capabilities with dynamic factory/exporter probing", async () => {
      const full = createMockPremiereUxpApi();
      const adapterFull = new PremiereUxpHostAdapter({ api: full.api });
      const capsFull = await adapterFull.getCapabilities();

      expect(capsFull).toEqual({
        app: "premiere",
        hostVersion: "25.6.0",
        adapterKind: "uxp",
        supportsAtomicUndoGroup: true,
        supportsSequenceSnapshot: true,
        canEnumerateInstalledEffects: true,
        canCaptureFrame: true,
      });

      const minimal = createMockPremiereUxpApi({
        withVideoFilters: false,
        withTransitions: false,
        withExporterFrame: false,
      });
      const adapterMin = new PremiereUxpHostAdapter({
        api: minimal.api,
        hostVersion: "25.6.1",
      });
      const capsMin = await adapterMin.getCapabilities();

      expect(capsMin).toEqual({
        app: "premiere",
        hostVersion: "25.6.1",
        adapterKind: "uxp",
        supportsAtomicUndoGroup: true,
        supportsSequenceSnapshot: true,
        canEnumerateInstalledEffects: false,
        canCaptureFrame: false,
      });
    });

    it("rejects NUL bytes recursively with ERR_INVALID_PARAMS", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.MANAGE_MARKERS,
          { action: "add", timeSec: 1, name: "bad\u0000name" },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    });

    it("enforces permission tiers for read, mutate, and destructive methods", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.MANAGE_MARKERS,
          { action: "add", timeSec: 1, name: "Test" },
          makeCtx("read"),
        ),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.MANAGE_TRACKS,
          { action: "delete", mediaType: "video", trackIndex: 1 },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

      expect(resolvePremiereUxpMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION)).toBe(
        "mutate",
      );
      expect(
        resolvePremiereUxpMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, {
          action: "apply",
        }),
      ).toBe("mutate");
      expect(
        resolvePremiereUxpMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, {
          action: "set",
        }),
      ).toBe("mutate");
      expect(
        resolvePremiereUxpMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, {
          action: "remove",
        }),
      ).toBe("destructive");
      expect(
        resolvePremiereUxpMethodTier(PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION, {
          action: "$m.marker.name",
        }),
      ).toBe("destructive");
      expect(
        resolvePremiereUxpMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
          steps: [
            {
              method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
              params: { action: "$m.marker.name" },
            },
          ],
        }),
      ).toBe("destructive");
      expect(
        resolvePremiereUxpMethodTier(PREMIERE_METHODS.BATCH_EXECUTE, {
          steps: [
            {
              method: PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
              params: { action: "remove" },
            },
          ],
        }),
      ).toBe("destructive");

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
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });
    });
  });

  describe("14 Supported methods", () => {
    it("1. premiere.health_check", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });
      const res = await adapter.execute(PREMIERE_METHODS.HEALTH_CHECK, {}, makeCtx("read"));
      const parsed = PremiereHealthCheckResultSchema.parse(res);

      expect(parsed.ok).toBe(true);
      expect(parsed.qeEnabled).toBe(false);
      expect(parsed.hasActiveProject).toBe(true);
      expect(parsed.activeSequenceId).toBe("seq-1");
      expect(parsed.activeSequenceName).toBe("Main Edit");
    });

    it("2. premiere.get_project_state", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });
      const res = await adapter.execute(
        PREMIERE_METHODS.GET_PROJECT_STATE,
        { maxItems: 50, includeBins: true },
        makeCtx("read"),
      );
      const parsed = PremiereGetProjectStateResultSchema.parse(res);

      expect(parsed.projectName).toBe("DemoEdit.prproj");
      expect(parsed.sequences).toHaveLength(1);
      expect(parsed.totalItems).toBeGreaterThanOrEqual(3);
    });

    it("3. premiere.get_timeline_state", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });
      const res = await adapter.execute(
        PREMIERE_METHODS.GET_TIMELINE_STATE,
        { includeMarkers: true, includeEffects: true },
        makeCtx("read"),
      );
      const parsed = PremiereGetTimelineStateResultSchema.parse(res);

      expect(parsed.sequence.sequenceId).toBe("seq-1");
      expect(parsed.videoTracks).toHaveLength(2);
      expect(parsed.audioTracks).toHaveLength(1);
      expect(parsed.markers).toHaveLength(1);
      expect(parsed.playheadSec).toBe(4);
    });

    it("4. premiere.get_live_context", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });
      const res = await adapter.execute(PREMIERE_METHODS.GET_LIVE_CONTEXT, {}, makeCtx("read"));
      const parsed = PremiereGetLiveContextResultSchema.parse(res);

      expect(parsed.hasActiveSequence).toBe(true);
      expect(parsed.playheadSec).toBe(4);
      expect(parsed.timecode).toBe("00:00:04:00");
      expect(parsed.selectedVideoClips).toHaveLength(1);
      expect(parsed.selectedVideoClips[0]?.name).toBe("intro.mp4");
    });

    it("5. premiere.get_edit_context", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });
      const res = await adapter.execute(
        PREMIERE_METHODS.GET_EDIT_CONTEXT,
        { windowSec: 10, maxSelectedInspect: 5, includeClipEffects: true },
        makeCtx("read"),
      );
      const parsed = PremiereGetEditContextResultSchema.parse(res);

      expect(parsed.liveContext.hasActiveSequence).toBe(true);
      expect(parsed.nearbyClips.length).toBeGreaterThanOrEqual(2);
      expect(parsed.selectedClipEffects).toHaveLength(1);
      expect(parsed.selectedClipEffects[0]?.components.length).toBeGreaterThanOrEqual(2);
    });

    it("6. premiere.import_media (imports new media, reuses existing, rejects .ass)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.IMPORT_MEDIA,
          { files: ["D:/Media/subs.ass"] },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

      const res = await adapter.execute(
        PREMIERE_METHODS.IMPORT_MEDIA,
        {
          files: ["D:/Media/intro.mp4", "D:/Media/new_shot.mp4"],
          targetBinPath: "Footage/Imports",
        },
        makeCtx("mutate"),
      );
      const parsed = PremiereImportMediaResultSchema.parse(res);

      expect(parsed.imported).toHaveLength(2);
      expect(parsed.warnings.some((w) => w.includes("intro.mp4"))).toBe(true);
      expect(mock.stats.lockedAccessCalls).toBeGreaterThanOrEqual(1);
    });

    it("7. premiere.create_sequence (preset, from_clips, clone with clearContents)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const presetRes = PremiereCreateSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CREATE_SEQUENCE,
          { name: "Preset Seq", mode: "preset", presetPath: "C:/Presets/1080p.sqpreset" },
          makeCtx("mutate"),
        ),
      );
      expect(presetRes.mode).toBe("preset");
      expect(presetRes.sequence.name).toBe("Preset Seq");

      const fromClipsRes = PremiereCreateSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CREATE_SEQUENCE,
          { name: "From Clips", mode: "from_clips", clipNodeIds: ["item-clip-1"] },
          makeCtx("mutate"),
        ),
      );
      expect(fromClipsRes.mode).toBe("from_clips");

      const cloneRes = PremiereCreateSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CREATE_SEQUENCE,
          { name: "Cloned Empty", mode: "clone", sourceSequenceId: "seq-1", clearContents: true },
          makeCtx("mutate"),
        ),
      );
      expect(cloneRes.mode).toBe("clone");
      expect(cloneRes.sequence.name).toBe("Cloned Empty");
      const clonedSeq = mock
        .getData()
        .sequences.find((s) => s.guid === cloneRes.sequence.sequenceId);
      expect(clonedSeq?.videoTracks[0]?.clips).toHaveLength(0);
    });

    it("8. premiere.checkpoint_sequence (create with pruning + guarded undo)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const cp1 = PremiereCheckpointSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          { action: "create", label: "snap-1", maxBackups: 1 },
          makeCtx("mutate"),
        ),
      );
      expect(cp1.action).toBe("create");
      if (cp1.action === "create") {
        expect(cp1.backupBinPath).toBe("/_Pulse_Backups");
        expect(cp1.clipCount).toBe(2);
      }

      const cp2 = PremiereCheckpointSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          { action: "create", label: "snap-2", maxBackups: 1 },
          makeCtx("mutate"),
        ),
      );
      if (cp2.action === "create") {
        expect(cp2.prunedCount).toBe(1);
      }

      // Mismatched undoStackIndex must fail closed
      await expect(
        adapter.execute(
          PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          { action: "undo", steps: 1, expectedUndoStackIndex: 999 },
          makeCtx("destructive"),
        ),
      ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });

      const currentIdx = mock.getData().undoStackIndex;
      const undoRes = PremiereCheckpointSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          { action: "undo", steps: 1, expectedUndoStackIndex: currentIdx },
          makeCtx("destructive"),
        ),
      );
      expect(undoRes.action).toBe("undo");
      if (undoRes.action === "undo") {
        expect(undoRes.undoneSteps).toBe(1);
        expect(undoRes.currentUndoStackIndex).toBe(currentIdx - 1);
      }
    });

    it("9. premiere.manage_tracks (add, set_state, delete empty, reject non-empty)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const addRes = PremiereManageTracksResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_TRACKS,
          { action: "add", mediaType: "video", count: 2 },
          makeCtx("mutate"),
        ),
      );
      expect(addRes.previousTrackCount).toBe(2);
      expect(addRes.currentTrackCount).toBe(4);

      const stateRes = PremiereManageTracksResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_TRACKS,
          { action: "set_state", mediaType: "video", trackIndex: 1, muted: true, locked: true },
          makeCtx("mutate"),
        ),
      );
      expect(stateRes.muted).toBe(true);
      expect(stateRes.locked).toBe(true);

      await expect(
        adapter.execute(
          PREMIERE_METHODS.MANAGE_TRACKS,
          { action: "delete", mediaType: "video", trackIndex: 0 },
          makeCtx("destructive"),
        ),
      ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });

      const delRes = PremiereManageTracksResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_TRACKS,
          { action: "delete", mediaType: "video", trackIndex: 3 },
          makeCtx("destructive"),
        ),
      );
      expect(delRes.currentTrackCount).toBe(3);
    });

    it("10. premiere.place_clips (overwrite & insert inside transaction)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremierePlaceClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.PLACE_CLIPS,
          {
            mode: "overwrite",
            items: [
              {
                projectItemNodeId: "item-clip-2",
                mediaType: "video",
                trackIndex: 1,
                timeSec: 12,
                sourceInSec: 1,
                sourceOutSec: 6,
                linkAudio: false,
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(res.placed).toHaveLength(1);
      expect(res.placed[0]?.startSec).toBe(12);
      expect(res.placed[0]?.trackIndex).toBe(1);
      expect(mock.stats.executeTransactionCalls).toBe(1);
    });

    it("11. premiere.edit_clips (trim, move, set_enabled, remove)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const trimRes = PremiereEditClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.EDIT_CLIPS,
          {
            action: "trim",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            startSec: 1,
            endSec: 8,
          },
          makeCtx("mutate"),
        ),
      );
      expect(trimRes.verified).toBe(true);
      expect(trimRes.clip?.startSec).toBe(1);
      expect(trimRes.clip?.endSec).toBe(8);

      const moveRes = PremiereEditClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.EDIT_CLIPS,
          {
            action: "move",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            startSec: 5,
          },
          makeCtx("mutate"),
        ),
      );
      expect(moveRes.verified).toBe(true);
      expect(moveRes.clip?.startSec).toBe(5);
      expect(moveRes.clip?.endSec).toBe(12);

      const disableRes = PremiereEditClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.EDIT_CLIPS,
          {
            action: "set_enabled",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            enabled: false,
          },
          makeCtx("mutate"),
        ),
      );
      expect(disableRes.clip?.disabled).toBe(true);

      const removeRes = PremiereEditClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.EDIT_CLIPS,
          {
            action: "remove",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
          },
          makeCtx("destructive"),
        ),
      );
      expect(removeRes.verified).toBe(true);
      expect(removeRes.clip).toBeNull();
    });

    it("12. premiere.manage_markers (list, add, update, delete)", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const listRes = PremiereManageMarkersResultSchema.parse(
        await adapter.execute(PREMIERE_METHODS.MANAGE_MARKERS, { action: "list" }, makeCtx("read")),
      );
      expect(listRes.markers).toHaveLength(1);

      const addRes = PremiereManageMarkersResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_MARKERS,
          {
            action: "add",
            timeSec: 6.5,
            durationSec: 1,
            name: "Beat Drop",
            comments: "Sync cut here",
            colorIndex: 3,
          },
          makeCtx("mutate"),
        ),
      );
      expect(addRes.markers).toHaveLength(2);
      const addedGuid = addRes.marker?.guid;
      expect(addedGuid).toBeTruthy();

      const updateRes = PremiereManageMarkersResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_MARKERS,
          { action: "update", guid: addedGuid!, name: "Updated Beat" },
          makeCtx("mutate"),
        ),
      );
      expect(updateRes.marker?.name).toBe("Updated Beat");

      const deleteRes = PremiereManageMarkersResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_MARKERS,
          { action: "delete", guid: addedGuid! },
          makeCtx("mutate"),
        ),
      );
      expect(deleteRes.markers).toHaveLength(1);
    });

    it("13. premiere.inspect_clip_effects", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereInspectClipEffectsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.INSPECT_CLIP_EFFECTS,
          {
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            includePropertyValues: true,
          },
          makeCtx("read"),
        ),
      );

      expect(res.clipName).toBe("intro.mp4");
      expect(res.components.map((c) => c.displayName)).toEqual(["Motion", "Opacity"]);
      expect(res.components[0]?.properties.some((p) => p.displayName === "Scale")).toBe(true);
    });

    it("14. premiere.batch_execute runs multi-step chained batch in ONE atomic transaction", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereBatchExecuteResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [
              {
                id: "place",
                method: PREMIERE_METHODS.PLACE_CLIPS,
                params: {
                  mode: "overwrite",
                  items: [
                    {
                      projectItemNodeId: "item-clip-2",
                      mediaType: "video",
                      trackIndex: 1,
                      timeSec: 15,
                    },
                  ],
                },
              },
              {
                id: "trim",
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  action: "trim",
                  target: {
                    mediaType: "video",
                    trackIndex: 1,
                    startTicks: "$steps[0].placed[0].startTicks",
                  },
                  endSec: 18,
                },
              },
              {
                id: "mark",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: {
                  action: "add",
                  timeSec: "$place.placed[0].startSec",
                  name: "Placed Marker",
                },
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(res.ok).toBe(true);
      expect(res.completedSteps).toBe(3);
      expect(res.receipts).toHaveLength(3);
      expect(mock.stats.lockedAccessCalls).toBe(1);
      expect(mock.stats.executeTransactionCalls).toBe(1);
      expect(mock.getData().sequences[0]?.videoTracks[1]?.clips).toHaveLength(1);
      expect(mock.getData().sequences[0]?.videoTracks[1]?.clips[0]?.endSec).toBe(18);
      expect(mock.getData().sequences[0]?.markers).toHaveLength(2);
    });

    it("14b. premiere.batch_execute rolls back all prior mutations on mid-batch failure", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereBatchExecuteResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            stopOnError: true,
            steps: [
              {
                id: "place",
                method: PREMIERE_METHODS.PLACE_CLIPS,
                params: {
                  items: [
                    {
                      projectItemNodeId: "item-clip-2",
                      mediaType: "video",
                      trackIndex: 1,
                      timeSec: 15,
                    },
                  ],
                },
              },
              {
                id: "mark",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: {
                  action: "add",
                  timeSec: 15,
                  name: "Should Be Rolled Back",
                },
              },
              {
                id: "boom",
                method: PREMIERE_METHODS.PLACE_MOGRT,
                params: {
                  mogrtPath: "C:/Templates/title.mogrt",
                  timeSec: 15,
                },
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(res.ok).toBe(false);
      expect(res.failedStepIndex).toBe(2);
      expect(res.completedSteps).toBe(0);
      expect(res.receipts[2]?.errorCode).toBe("ERR_UNSUPPORTED");
      expect(mock.stats.lockedAccessCalls).toBe(1);
      expect(mock.stats.executeTransactionCalls).toBe(1);
      expect(mock.stats.rolledBackCount).toBe(1);
      // Zero partial state left on mock sequence
      expect(mock.getData().sequences[0]?.videoTracks[1]?.clips).toHaveLength(0);
      expect(mock.getData().sequences[0]?.markers).toHaveLength(1);
    });

    it("14c. premiere.batch_execute rejects nested batch, dynamic action ref, and prototype traversal before transaction", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [{ method: PREMIERE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
          },
          makeCtx("destructive"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [
              { id: "s0", method: PREMIERE_METHODS.GET_TIMELINE_STATE, params: {} },
              {
                id: "s1",
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  action: "$s0.sequence.name",
                  target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                },
              },
            ],
          },
          makeCtx("destructive"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [
              { id: "s0", method: PREMIERE_METHODS.GET_TIMELINE_STATE, params: {} },
              {
                id: "s1",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 1, name: "$s0.__proto__.x" },
              },
            ],
          },
          makeCtx("destructive"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

      expect(mock.stats.executeTransactionCalls).toBe(0);
    });
  });

  describe("6 Partial methods (happy path + ERR_UNSUPPORTED fallback)", () => {
    it("15. premiere.list_installed_assets", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereListInstalledAssetsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
          { search: "blur" },
          makeCtx("read"),
        ),
      );
      expect(res.assets).toHaveLength(1);
      expect(res.assets[0]?.kind).toBe("video_effect");
      expect(res.assets[0]?.name).toBe("Gaussian Blur");

      const noFactories = createMockPremiereUxpApi({
        withVideoFilters: false,
        withTransitions: false,
      });
      const adapterNoFactories = new PremiereUxpHostAdapter({ api: noFactories.api });
      await expect(
        adapterNoFactories.execute(PREMIERE_METHODS.LIST_INSTALLED_ASSETS, {}, makeCtx("read")),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("16. premiere.set_clip_motion", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereSetClipMotionResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.SET_CLIP_MOTION,
          {
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                position: [960, 540],
                scale: 120,
                rotation: 15,
                opacity: 85,
                keyframes: [
                  { property: "scale", timeOffsetSec: 0, value: 100, interpolation: "linear" },
                  { property: "scale", timeOffsetSec: 2, value: 120, interpolation: "bezier" },
                ],
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(res.updated).toHaveLength(1);
      expect(res.updated[0]?.updatedProperties).toContain("scale");
      expect(res.updated[0]?.keyframesSet).toBe(2);

      const noKfMock = createMockPremiereUxpApi({ withKeyframes: false });
      const noKfAdapter = new PremiereUxpHostAdapter({ api: noKfMock.api });
      await expect(
        noKfAdapter.execute(
          PREMIERE_METHODS.SET_CLIP_MOTION,
          {
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                keyframes: [{ property: "scale", timeOffsetSec: 0, value: 100 }],
              },
            ],
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("17. premiere.apply_effect_or_transition", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const effRes = PremiereApplyEffectOrTransitionResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
            params: { Blurriness: 18 },
          },
          makeCtx("mutate"),
        ),
      );
      expect(effRes.verified).toBe(true);
      expect(effRes.componentCountAfter).toBe((effRes.componentCountBefore ?? 0) + 1);

      const trRes = PremiereApplyEffectOrTransitionResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          {
            kind: "transition",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Cross Dissolve",
          },
          makeCtx("mutate"),
        ),
      );
      expect(trRes.verified).toBe(true);

      // Audio effects throw ERR_UNSUPPORTED on UXP 25.6
      await expect(
        adapter.execute(
          PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          {
            kind: "effect",
            action: "apply",
            mediaType: "audio",
            trackIndex: 0,
            clipIndex: 0,
            name: "Parametric Equalizer",
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });

      // Lumetri .cube LUT injection throws ERR_UNSUPPORTED
      await expect(
        adapter.execute(
          PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Lumetri Color",
            lumetriLutPath: "C:/LUTs/film.cube",
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });

      // Absent factory throws ERR_UNSUPPORTED
      const noFactory = createMockPremiereUxpApi({ withVideoFilters: false });
      const noFactoryAdapter = new PremiereUxpHostAdapter({ api: noFactory.api });
      await expect(
        noFactoryAdapter.execute(
          PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("18. premiere.razor_timeline", async () => {
      const mock = createMockPremiereUxpApi({ withSplit: true });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereRazorTimelineResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.RAZOR_TIMELINE,
          { timeSec: 5, tracks: [{ mediaType: "video", trackIndex: 0 }] },
          makeCtx("mutate"),
        ),
      );
      expect(res.clipsCreated).toBe(1);
      expect(res.tracksSplit).toEqual([{ mediaType: "video", trackIndex: 0 }]);

      const noRazor = createMockPremiereUxpApi({ withSplit: false, withRazor: false });
      const noRazorAdapter = new PremiereUxpHostAdapter({ api: noRazor.api });
      await expect(
        noRazorAdapter.execute(PREMIERE_METHODS.RAZOR_TIMELINE, { timeSec: 5 }, makeCtx("mutate")),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("19. premiere.export_sequence", async () => {
      const mock = createMockPremiereUxpApi({ withEncoderManager: true });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereExportSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.EXPORT_SEQUENCE,
          {
            outputPath: "D:/Out/final.mp4",
            presetPath: "C:/Presets/h264.epr",
            range: "entire",
            startBatch: true,
          },
          makeCtx("mutate"),
        ),
      );
      expect(res.queued).toBe(true);
      expect(res.batchStarted).toBe(true);
      expect(res.jobId).toBe("ame-job-42");

      const noEncoder = createMockPremiereUxpApi({
        withEncoderManager: false,
        withExporterSequence: false,
      });
      const noEncoderAdapter = new PremiereUxpHostAdapter({ api: noEncoder.api });
      await expect(
        noEncoderAdapter.execute(
          PREMIERE_METHODS.EXPORT_SEQUENCE,
          {
            outputPath: "D:/Out/final.mp4",
            presetPath: "C:/Presets/h264.epr",
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("20. premiere.capture_frame", async () => {
      const mock = createMockPremiereUxpApi({ withExporterFrame: true });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereCaptureFrameResultSchema.parse(
        await adapter.execute(PREMIERE_METHODS.CAPTURE_FRAME, { timeSec: 4 }, makeCtx("read")),
      );
      expect(res.mimeType).toBe("image/png");
      expect(res.base64).toBe(VALID_PNG_BYTES.toString("base64"));
      expect(res.byteLength).toBe(VALID_PNG_BYTES.byteLength);
      expect(res.width).toBe(1920);
      expect(res.height).toBe(1080);

      const noExporter = createMockPremiereUxpApi({ withExporterFrame: false });
      const noExporterAdapter = new PremiereUxpHostAdapter({ api: noExporter.api });
      await expect(
        noExporterAdapter.execute(PREMIERE_METHODS.CAPTURE_FRAME, {}, makeCtx("read")),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });
  });

  describe("3 Unsupported methods", () => {
    it("21. premiere.place_mogrt throws ERR_UNSUPPORTED recommending --runtime cep", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.PLACE_MOGRT,
          { mogrtPath: "C:/Templates/LowerThird.mogrt", timeSec: 2 },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("22. premiere.create_caption_track throws ERR_UNSUPPORTED recommending --runtime cep", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.CREATE_CAPTION_TRACK,
          { srtPath: "D:/Subs/captions.srt", startSec: 0 },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("23. premiere.capture_clip throws ERR_UNSUPPORTED recommending --runtime cep", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.CAPTURE_CLIP,
          { startSec: 0, durationSec: 4 },
          makeCtx("read"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });
  });

  describe("Strictly synchronous deferred-commit Premiere 25.6+ contract", () => {
    it("executes all standalone mutating methods with synchronous callbacks and deferred action commit", async () => {
      const mock = createMockPremiereUxpApi({ deferredCommit: true });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      // manage_tracks
      const trackAdd = PremiereManageTracksResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_TRACKS,
          { action: "add", mediaType: "video", count: 1 },
          makeCtx("mutate"),
        ),
      );
      expect(trackAdd.currentTrackCount).toBe(3);

      // place_clips
      const placed = PremierePlaceClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.PLACE_CLIPS,
          {
            items: [
              {
                projectItemNodeId: "item-clip-2",
                mediaType: "video",
                trackIndex: 1,
                timeSec: 12,
                linkAudio: false,
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );
      expect(placed.placed[0]?.startSec).toBe(12);

      // edit_clips
      const trimmed = PremiereEditClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.EDIT_CLIPS,
          {
            action: "trim",
            target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
            endSec: 8,
          },
          makeCtx("mutate"),
        ),
      );
      expect(trimmed.verified).toBe(true);
      expect(trimmed.clip?.endSec).toBe(8);

      // manage_markers
      const markerAdded = PremiereManageMarkersResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.MANAGE_MARKERS,
          { action: "add", timeSec: 3, name: "Deferred Marker" },
          makeCtx("mutate"),
        ),
      );
      expect(markerAdded.marker?.name).toBe("Deferred Marker");

      // set_clip_motion
      const motionRes = PremiereSetClipMotionResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.SET_CLIP_MOTION,
          {
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                scale: 115,
                keyframes: [{ property: "opacity", timeOffsetSec: 1, value: 80 }],
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );
      expect(motionRes.updated[0]?.keyframesSet).toBe(1);

      // apply_effect_or_transition (with post-commit param hydration)
      const effectRes = PremiereApplyEffectOrTransitionResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.APPLY_EFFECT_OR_TRANSITION,
          {
            kind: "effect",
            action: "apply",
            mediaType: "video",
            trackIndex: 0,
            clipIndex: 0,
            name: "Gaussian Blur",
            params: { Blurriness: 14 },
          },
          makeCtx("mutate"),
        ),
      );
      expect(effectRes.verified).toBe(true);
      const blurComp = mock.getData().sequences[0]?.videoTracks[0]?.clips[0]?.components.at(-1);
      expect(blurComp?.params[0]?.value).toBe(14);

      // razor_timeline
      const razorRes = PremiereRazorTimelineResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.RAZOR_TIMELINE,
          { timeSec: 4, tracks: [{ mediaType: "video", trackIndex: 0 }] },
          makeCtx("mutate"),
        ),
      );
      expect(razorRes.clipsCreated).toBe(1);

      // create_sequence clone + clearContents
      const cloned = PremiereCreateSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CREATE_SEQUENCE,
          { name: "Deferred Clone", mode: "clone", sourceSequenceId: "seq-1", clearContents: true },
          makeCtx("mutate"),
        ),
      );
      const clonedState = mock
        .getData()
        .sequences.find((s) => s.guid === cloned.sequence.sequenceId);
      expect(clonedState?.name).toBe("Deferred Clone");
      expect(clonedState?.videoTracks[0]?.clips).toHaveLength(0);

      // checkpoint_sequence with pruning defers deleteSequence until after transaction commits
      await adapter.execute(
        PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
        { action: "create", sequenceId: "seq-1", label: "cp-a", maxBackups: 1 },
        makeCtx("mutate"),
      );
      const cpB = PremiereCheckpointSequenceResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          { action: "create", sequenceId: "seq-1", label: "cp-b", maxBackups: 1 },
          makeCtx("mutate"),
        ),
      );
      if (cpB.action === "create") {
        expect(cpB.prunedCount).toBe(1);
      }
      expect(mock.stats.deleteSequenceCalls).toBe(1);
      expect(mock.stats.deleteSequenceCalledInsideTx).toBe(false);
    });

    it("commits and rolls back multi-step batch_execute in ONE strictly synchronous deferred-commit transaction", async () => {
      const mock = createMockPremiereUxpApi({ deferredCommit: true });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const commitRes = PremiereBatchExecuteResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [
              {
                id: "trimExisting",
                method: PREMIERE_METHODS.EDIT_CLIPS,
                params: {
                  action: "trim",
                  target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                  endSec: 7,
                },
              },
              {
                id: "motion",
                method: PREMIERE_METHODS.SET_CLIP_MOTION,
                params: {
                  items: [
                    {
                      target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                      scale: 125,
                    },
                  ],
                },
              },
              {
                id: "place",
                method: PREMIERE_METHODS.PLACE_CLIPS,
                params: {
                  items: [
                    {
                      projectItemNodeId: "item-clip-2",
                      mediaType: "video",
                      trackIndex: 1,
                      timeSec: 14,
                      linkAudio: false,
                    },
                  ],
                },
              },
              {
                id: "mark",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: {
                  action: "add",
                  timeSec: "$place.placed[0].startSec",
                  name: "Batch Deferred Marker",
                },
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(commitRes.ok).toBe(true);
      expect(commitRes.completedSteps).toBe(4);
      expect(mock.stats.lockedAccessCalls).toBe(1);
      expect(mock.stats.executeTransactionCalls).toBe(1);
      expect(mock.getData().sequences[0]?.videoTracks[0]?.clips[0]?.endSec).toBe(7);
      expect(mock.getData().sequences[0]?.videoTracks[1]?.clips).toHaveLength(1);
      expect(mock.getData().sequences[0]?.markers).toHaveLength(2);

      // Rollback case on deferred-commit mock: zero queued actions applied
      const mockRollback = createMockPremiereUxpApi({ deferredCommit: true });
      const adapterRollback = new PremiereUxpHostAdapter({ api: mockRollback.api });

      const failRes = PremiereBatchExecuteResultSchema.parse(
        await adapterRollback.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            stopOnError: true,
            steps: [
              {
                id: "place",
                method: PREMIERE_METHODS.PLACE_CLIPS,
                params: {
                  items: [
                    {
                      projectItemNodeId: "item-clip-2",
                      mediaType: "video",
                      trackIndex: 1,
                      timeSec: 20,
                      linkAudio: false,
                    },
                  ],
                },
              },
              {
                id: "mark",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 20, name: "Never Committed" },
              },
              {
                id: "fail",
                method: PREMIERE_METHODS.PLACE_MOGRT,
                params: { mogrtPath: "C:/Templates/a.mogrt", timeSec: 20 },
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(failRes.ok).toBe(false);
      expect(failRes.failedStepIndex).toBe(2);
      expect(failRes.completedSteps).toBe(0);
      expect(mockRollback.stats.lockedAccessCalls).toBe(1);
      expect(mockRollback.stats.executeTransactionCalls).toBe(1);
      expect(mockRollback.stats.rolledBackCount).toBe(1);
      expect(mockRollback.getData().sequences[0]?.videoTracks[1]?.clips).toHaveLength(0);
      expect(mockRollback.getData().sequences[0]?.markers).toHaveLength(1);
    });
  });

  describe("Regression fixes (no silent stubs, tick tolerance, abort, keyframe shape, locale & PNG trailer)", () => {
    it("throws ERR_UNSUPPORTED on manage_markers update when per-field setter actions are absent", async () => {
      const mock = createMockPremiereUxpApi({ withMarkerFieldSetters: false });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      for (const patch of [
        { name: "Renamed" },
        { comments: "Updated comments" },
        { durationSec: 2 },
        { colorIndex: 4 },
      ]) {
        await expect(
          adapter.execute(
            PREMIERE_METHODS.MANAGE_MARKERS,
            { action: "update", guid: "marker-1", ...patch },
            makeCtx("mutate"),
          ),
        ).rejects.toMatchObject({
          code: "ERR_UNSUPPORTED",
          message: expect.stringContaining("--runtime cep"),
        });
      }
    });

    it("throws ERR_UNSUPPORTED on create_sequence clone with clearContents=true when createRemoveItemsAction is absent", async () => {
      const mock = createMockPremiereUxpApi({ withRemoveItems: false, deferredCommit: true });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.CREATE_SEQUENCE,
          {
            name: "Should Fail Clear",
            mode: "clone",
            sourceSequenceId: "seq-1",
            clearContents: true,
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({
        code: "ERR_UNSUPPORTED",
        message: expect.stringContaining("--runtime cep"),
      });
    });

    it("matches placed clips within 1-frame tick tolerance on 29.97 fps sequences", async () => {
      // 29.97 fps timebase = 8,475,667,200 ticks/frame; simulate a sub-frame host snap delta
      const mock = createMockPremiereUxpApi({
        deferredCommit: true,
        timebaseTicks: "8475667200",
        snapPlaceDeltaTicks: 4_000_000_000,
      });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremierePlaceClipsResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.PLACE_CLIPS,
          {
            items: [
              {
                projectItemNodeId: "item-clip-2",
                mediaType: "video",
                trackIndex: 1,
                timeSec: 1.5,
                linkAudio: false,
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(res.placed).toHaveLength(1);
      expect(res.warnings).toEqual([]);
    });

    it("aborts and rolls back batch_execute with ERR_TIMEOUT when ctx.signal aborts mid-batch", async () => {
      const controller = new AbortController();
      const mock = createMockPremiereUxpApi({ deferredCommit: true });
      const origCreateOverwrite = mock.api.SequenceEditor!.getEditor;
      mock.api.SequenceEditor!.getEditor = async (seq) => {
        const editor = await origCreateOverwrite(seq);
        const origFn = editor.createOverwriteItemAction!;
        editor.createOverwriteItemAction = (...args) => {
          controller.abort();
          return origFn(...args);
        };
        return editor;
      };

      const adapter = new PremiereUxpHostAdapter({ api: mock.api });
      await expect(
        adapter.execute(
          PREMIERE_METHODS.BATCH_EXECUTE,
          {
            steps: [
              {
                id: "s0",
                method: PREMIERE_METHODS.PLACE_CLIPS,
                params: {
                  items: [
                    {
                      projectItemNodeId: "item-clip-2",
                      mediaType: "video",
                      trackIndex: 1,
                      timeSec: 12,
                      linkAudio: false,
                    },
                  ],
                },
              },
              {
                id: "s1",
                method: PREMIERE_METHODS.MANAGE_MARKERS,
                params: { action: "add", timeSec: 12, name: "Should Abort" },
              },
            ],
          },
          { ...makeCtx("mutate"), signal: controller.signal },
        ),
      ).rejects.toMatchObject({ code: "ERR_TIMEOUT" });

      expect(mock.getData().sequences[0]?.videoTracks[1]?.clips).toHaveLength(0);
      expect(mock.getData().sequences[0]?.markers).toHaveLength(1);
    });

    it("rejects mismatched keyframe value shapes in set_clip_motion with ERR_INVALID_PARAMS", async () => {
      const mock = createMockPremiereUxpApi();
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.SET_CLIP_MOTION,
          {
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                keyframes: [{ property: "scale", timeOffsetSec: 0, value: [100, 100] }],
              },
            ],
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

      await expect(
        adapter.execute(
          PREMIERE_METHODS.SET_CLIP_MOTION,
          {
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                keyframes: [{ property: "position", timeOffsetSec: 0, value: 960 }],
              },
            ],
          },
          makeCtx("mutate"),
        ),
      ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });
    });

    it("resolves clip motion parameters by matchName on non-English Premiere UI locales", async () => {
      const mock = createMockPremiereUxpApi({
        localizedComponentNames: true,
        deferredCommit: true,
      });
      const adapter = new PremiereUxpHostAdapter({ api: mock.api });

      const res = PremiereSetClipMotionResultSchema.parse(
        await adapter.execute(
          PREMIERE_METHODS.SET_CLIP_MOTION,
          {
            items: [
              {
                target: { mediaType: "video", trackIndex: 0, clipIndex: 0 },
                position: [960, 540],
                scale: 130,
                opacity: 75,
              },
            ],
          },
          makeCtx("mutate"),
        ),
      );

      expect(res.updated[0]?.updatedProperties).toEqual(["position", "scale", "opacity"]);
    });

    it("normalizes empty matchNames in list_installed_assets, checks PNG IEND trailer, and returns actual cloned name when rename is unavailable", async () => {
      const mockEmptyMatch = createMockPremiereUxpApi({ emptyMatchName: true });
      const adapterEmptyMatch = new PremiereUxpHostAdapter({ api: mockEmptyMatch.api });
      const assetsRes = PremiereListInstalledAssetsResultSchema.parse(
        await adapterEmptyMatch.execute(
          PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
          { kinds: ["video_effect"] },
          makeCtx("read"),
        ),
      );
      expect(assetsRes.assets[0]?.matchName).toBeUndefined();

      const mockTruncPng = createMockPremiereUxpApi({ truncatedPng: true });
      const adapterTruncPng = new PremiereUxpHostAdapter({ api: mockTruncPng.api });
      await expect(
        adapterTruncPng.execute(PREMIERE_METHODS.CAPTURE_FRAME, {}, makeCtx("read")),
      ).rejects.toMatchObject({ code: "ERR_HOST_EXECUTION" });

      const mockNoRename = createMockPremiereUxpApi({
        withCloneRename: false,
        deferredCommit: true,
      });
      const adapterNoRename = new PremiereUxpHostAdapter({ api: mockNoRename.api });
      const cp = PremiereCheckpointSequenceResultSchema.parse(
        await adapterNoRename.execute(
          PREMIERE_METHODS.CHECKPOINT_SEQUENCE,
          { action: "create", label: "ignored-name" },
          makeCtx("mutate"),
        ),
      );
      if (cp.action === "create") {
        expect(cp.checkpointName).toBe("Main Edit Copy");
      }
    });
  });
});
