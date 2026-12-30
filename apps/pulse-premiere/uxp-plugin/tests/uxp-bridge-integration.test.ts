import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PREMIERE_METHODS,
  PULSE_EVENTS,
  PremiereBatchExecuteResultSchema,
  PremiereCaptureFrameResultSchema,
  PremiereGetProjectStateResultSchema,
  PremiereHealthCheckResultSchema,
  PremiereListInstalledAssetsResultSchema,
  UXP_BRIDGE_PROTOCOL_VERSION,
  type RpcNotification,
  type UxpPanelStateSnapshot,
} from "@pulse/protocol";
import { MemorySecretStore, PulseAgentClient } from "@pulse/security";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_UXP_BRIDGE_PORT,
  PremiereUxpHostAdapter,
  PulseUxpBridge,
  UxpPanelClient,
  computeUxpBridgeMac,
  decodeBase64Url,
  encodeBase64Url,
  generateUxpNonce,
  getDefaultUxpBridgeSessionPath,
  readUxpBridgeSession,
  removeUxpBridgeSession,
  verifyUxpBridgeMac,
  writeUxpBridgeSession,
  type PremiereUxpApi,
  type UxpAction,
  type UxpMarker,
  type UxpPanelConnectionEvent,
  type UxpProject,
  type UxpSequence,
  type UxpTickTime,
  type UxpTrack,
  type UxpTrackItem,
} from "../src/index.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(currentDir, "..");

const TICKS_PER_SECOND = 254_016_000_000;
const TIMEBASE_30FPS = "8467200000";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function makeStoredZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = entry.content;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    localChunks.push(lfh, data);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);

    centralChunks.push(cdh);
    offset += lfh.length + data.length;
  }

  const cdBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function ticksFromSec(sec: number): UxpTickTime {
  const ticks = Math.round(Math.max(0, sec) * TICKS_PER_SECOND);
  return {
    seconds: sec,
    ticks: String(ticks),
    ticksNumber: ticks,
  };
}

interface DeferredMockState {
  playheadSec: number;
  selectedClipName: string;
  markers: Array<{
    guid: string;
    startSec: number;
    durationSec: number;
    name: string;
    comments: string;
  }>;
  executeTransactionCalls: number;
}

function createDeferredMockPremiereUxpApi(opts?: { withFactories?: boolean }): {
  api: PremiereUxpApi;
  state: DeferredMockState;
} {
  const withFactories = opts?.withFactories ?? true;
  const state: DeferredMockState = {
    playheadSec: 4,
    selectedClipName: "intro.mp4",
    markers: [
      {
        guid: "marker-1",
        startSec: 2,
        durationSec: 0.5,
        name: "Hook",
        comments: "Opening",
      },
    ],
    executeTransactionCalls: 0,
  };

  let nextMarkerId = 2;

  const makeAction = (run: () => void): UxpAction => ({ __run: run }) as unknown as UxpAction;

  const makeMarkerObj = (m: DeferredMockState["markers"][number]): UxpMarker => ({
    guid: m.guid,
    name: m.name,
    comments: m.comments,
    getStart: () => ticksFromSec(m.startSec),
    getDuration: () => ticksFromSec(m.durationSec),
    getName: () => m.name,
    getComments: () => m.comments,
    createSetNameAction: (name: string): UxpAction =>
      makeAction(() => {
        m.name = name;
      }),
    createSetCommentsAction: (comments: string): UxpAction =>
      makeAction(() => {
        m.comments = comments;
      }),
  });

  const clipItem: UxpTrackItem = {
    get name() {
      return state.selectedClipName;
    },
    getName: () => state.selectedClipName,
    getStartTime: () => ticksFromSec(0),
    getEndTime: () => ticksFromSec(10),
    getInPoint: () => ticksFromSec(0),
    getOutPoint: () => ticksFromSec(10),
    isDisabled: () => false,
    isSelected: () => true,
    getProjectItem: () => ({
      nodeId: "item-clip-1",
      name: state.selectedClipName,
      type: "clip",
      getMediaFilePath: () => "D:/Media/intro.mp4",
    }),
  };

  const v1Track: UxpTrack = {
    name: "V1",
    isMuted: () => false,
    isLocked: () => false,
    getTrackItems: () => [clipItem],
  };

  const a1Track: UxpTrack = {
    name: "A1",
    isMuted: () => false,
    isLocked: () => false,
    getTrackItems: () => [],
  };

  const sequence: UxpSequence = {
    guid: "seq-1",
    name: "Main Edit",
    getName: () => "Main Edit",
    getFrameSize: () => ({ width: 1920, height: 1080 }),
    getTimebase: () => TIMEBASE_30FPS,
    getPlayerPosition: () => ticksFromSec(state.playheadSec),
    getVideoTrackCount: () => 1,
    getAudioTrackCount: () => 1,
    getVideoTrack: (i: number) => (i === 0 ? v1Track : null),
    getAudioTrack: (i: number) => (i === 0 ? a1Track : null),
  };

  const project: UxpProject = {
    name: "BridgeDemo.prproj",
    path: "D:/Projects/BridgeDemo.prproj",
    getActiveSequence: () => sequence,
    getSequences: () => [sequence],
    importFiles: () => true,
    getRootItem: () => ({
      nodeId: "root-0",
      name: "Root",
      type: "root",
      getItems: () => [
        {
          nodeId: "item-clip-1",
          name: "intro.mp4",
          type: "clip",
          getMediaFilePath: () => "D:/Media/intro.mp4",
        },
      ],
    }),
    lockedAccess: (fn) => {
      const result: unknown = fn();
      if (
        result !== null &&
        typeof result === "object" &&
        "then" in result &&
        typeof (result as { then?: unknown }).then === "function"
      ) {
        throw new Error("lockedAccess callback must be synchronous");
      }
      return result as ReturnType<typeof fn>;
    },
    executeTransaction: (fn) => {
      state.executeTransactionCalls += 1;
      const queued: Array<{ __run?: () => void }> = [];
      const res: unknown = fn({
        addAction: (action: UxpAction) => {
          queued.push(action as unknown as { __run?: () => void });
        },
      });
      if (
        res !== null &&
        typeof res === "object" &&
        "then" in res &&
        typeof (res as { then?: unknown }).then === "function"
      ) {
        throw new Error("executeTransaction callback must be synchronous");
      }
      // Deferred commit: apply all actions only after callback returns cleanly
      for (const action of queued) {
        action.__run?.();
      }
      return true;
    },
  };

  const api: PremiereUxpApi = {
    appVersion: "25.6.1",
    Project: {
      getActiveProject: () => project,
    },
    TickTime: {
      createWithSeconds: (seconds: number) => ticksFromSec(seconds),
      createWithTicks: (ticks: string) => {
        const num = Number(ticks);
        return {
          ticks: String(Math.round(num)),
          ticksNumber: Math.round(num),
          seconds: num / TICKS_PER_SECOND,
        };
      },
    },
    Markers: {
      getMarkers: () => ({
        getMarkers: () => state.markers.map(makeMarkerObj),
        createAddMarkerAction: (
          name: string,
          _type: string,
          startTime: UxpTickTime,
          duration?: UxpTickTime,
          comments?: string,
        ): UxpAction =>
          makeAction(() => {
            state.markers.push({
              guid: `marker-${nextMarkerId++}`,
              startSec: startTime.seconds ?? 0,
              durationSec: duration?.seconds ?? 0,
              name,
              comments: comments ?? "",
            });
          }),
        createRemoveMarkerAction: (marker: UxpMarker): UxpAction =>
          makeAction(() => {
            const idx = state.markers.findIndex((m) => m.guid === marker.guid);
            if (idx >= 0) {
              state.markers.splice(idx, 1);
            }
          }),
      }),
    },
    Exporter: {
      exportFramePNG: async () => new Uint8Array(VALID_PNG_BYTES),
    },
    ...(withFactories
      ? {
          VideoFilterFactory: {
            getDisplayNames: () => ["Gaussian Blur", "Lumetri Color"],
            getMatchNames: () => ["AE.ADBE Gaussian Blur 2", "AE.ADBE Lumetri"],
          },
          TransitionFactory: {
            getVideoTransitionDisplayNames: () => ["Cross Dissolve"],
            getVideoTransitionMatchNames: () => ["ADBE Cross Dissolve"],
          },
        }
      : {}),
  };

  return { api, state };
}

function waitForCondition<T>(
  check: () => T | undefined,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<T> {
  const started = Date.now();
  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      const value = check();
      if (value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error(`Condition not met within ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe("uxp-crypto (pure-JS HMAC-SHA256 & constant-time MAC verification)", () => {
  it("produces HMAC-SHA256 tags identical to node:crypto for both handshake domains", () => {
    const secretBytes = randomBytes(32);
    const secretB64u = encodeBase64Url(secretBytes);
    const panelNonce = generateUxpNonce();
    const bridgeNonce = generateUxpNonce();

    expect(panelNonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(bridgeNonce).not.toBe(panelNonce);

    for (const domain of ["pulse-uxp-bridge-v1", "pulse-uxp-panel-v1"] as const) {
      const computed = computeUxpBridgeMac(secretB64u, domain, panelNonce, bridgeNonce);
      const transcript = JSON.stringify([
        domain,
        UXP_BRIDGE_PROTOCOL_VERSION,
        panelNonce,
        bridgeNonce,
      ]);
      const expected = createHmac("sha256", secretBytes)
        .update(transcript, "utf8")
        .digest("base64url");

      expect(computed).toBe(expected);
      expect(computed).toHaveLength(43);
      expect(verifyUxpBridgeMac(expected, computed)).toBe(true);
    }
  });

  it("rejects 1-bit flipped tags, wrong lengths, and non-canonical base64url", () => {
    const secretB64u = encodeBase64Url(randomBytes(32));
    const panelNonce = generateUxpNonce();
    const bridgeNonce = generateUxpNonce();
    const valid = computeUxpBridgeMac(secretB64u, "pulse-uxp-panel-v1", panelNonce, bridgeNonce);

    const decoded = decodeBase64Url(valid);
    expect(decoded).not.toBeNull();
    expect(decoded!.length).toBe(32);

    // Flip 1 bit
    const flipped = new Uint8Array(decoded!);
    flipped[15] = (flipped[15]! ^ 0x01) & 0xff;
    expect(verifyUxpBridgeMac(valid, encodeBase64Url(flipped))).toBe(false);

    // Wrong length
    expect(verifyUxpBridgeMac(valid, valid.slice(0, 42))).toBe(false);
    expect(verifyUxpBridgeMac(valid, `${valid}A`)).toBe(false);

    // Non-canonical base64url: 32 bytes = 256 bits, 43 base64url chars = 258 bits (last 2 bits must be 0)
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIdx = alphabet.indexOf(valid[42]!);
    const nonCanonicalChar = alphabet[(lastIdx ^ 0x01) & 0x3f]!;
    const nonCanonical = `${valid.slice(0, 42)}${nonCanonicalChar}`;
    expect(nonCanonical).not.toBe(valid);
    expect(decodeBase64Url(nonCanonical)).toBeNull();
    expect(verifyUxpBridgeMac(valid, nonCanonical)).toBe(false);
  });
});

describe("uxp-bridge-session (atomic persistence, 0600 permissions, symlink rejection)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-uxp-session-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("writes, reads, validates, and removes session files with 0600 POSIX mode", async () => {
    const tmp = await makeTempDir();
    const sessionPath = getDefaultUxpBridgeSessionPath(tmp);
    expect(sessionPath).toBe(path.join(tmp, ".pulse", "uxp-bridge-session.json"));

    expect(await readUxpBridgeSession(sessionPath)).toBeNull();

    const payload = {
      protocolVersion: 1 as const,
      host: "127.0.0.1" as const,
      bridgePort: DEFAULT_UXP_BRIDGE_PORT,
      panelPort: 19421,
      secret: encodeBase64Url(randomBytes(32)),
      pid: process.pid,
      updatedAt: Date.now(),
    };

    await writeUxpBridgeSession(sessionPath, payload);
    const readBack = await readUxpBridgeSession(sessionPath);
    expect(readBack).toEqual(payload);

    if (process.platform !== "win32") {
      const st = await fs.lstat(sessionPath);
      expect(st.mode & 0o777).toBe(0o600);
    }

    await removeUxpBridgeSession(sessionPath);
    expect(await readUxpBridgeSession(sessionPath)).toBeNull();
    // Idempotent removal on ENOENT
    await expect(removeUxpBridgeSession(sessionPath)).resolves.toBeUndefined();
  });

  it("rejects symlinked parent directories and symlinked session files", async () => {
    const tmp = await makeTempDir();
    const realDir = path.join(tmp, "real");
    await fs.mkdir(realDir, { recursive: true });

    const linkedDir = path.join(tmp, "linked");
    await fs.symlink(realDir, linkedDir, process.platform === "win32" ? "junction" : "dir");

    const sessionInLinkedDir = path.join(linkedDir, "uxp-bridge-session.json");
    const sample = {
      protocolVersion: 1 as const,
      host: "127.0.0.1" as const,
      bridgePort: 19423,
      panelPort: 19421,
      secret: encodeBase64Url(randomBytes(32)),
      pid: process.pid,
      updatedAt: Date.now(),
    };

    await expect(writeUxpBridgeSession(sessionInLinkedDir, sample)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
    await expect(readUxpBridgeSession(sessionInLinkedDir)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });

    // removeUxpBridgeSession must also refuse symlinked parent directories and leave real files intact
    const realTargetFile = path.join(realDir, "uxp-bridge-session.json");
    await fs.writeFile(realTargetFile, JSON.stringify(sample), "utf8");
    await expect(removeUxpBridgeSession(sessionInLinkedDir)).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
    expect(await fs.stat(realTargetFile)).toBeTruthy();

    // Also test direct symlinked file when OS permits creating file symlinks
    const realFile = path.join(realDir, "real-session.json");
    await fs.writeFile(realFile, JSON.stringify(sample), "utf8");
    const linkedFile = path.join(realDir, "linked-session.json");
    let createdFileSymlink = false;
    try {
      await fs.symlink(realFile, linkedFile, "file");
      createdFileSymlink = true;
    } catch {
      createdFileSymlink = false;
    }
    if (createdFileSymlink) {
      await expect(writeUxpBridgeSession(linkedFile, sample)).rejects.toMatchObject({
        code: "ERR_PERMISSION_DENIED",
      });
      await expect(readUxpBridgeSession(linkedFile)).rejects.toMatchObject({
        code: "ERR_PERMISSION_DENIED",
      });
    }
  });
});

describe("PulseUxpBridge + UxpPanelClient end-to-end loopback integration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => undefined);
    }
  });

  async function setupStack(opts?: {
    confirmMutations?: boolean;
    withFactories?: boolean;
    withMogrt?: boolean;
    liveContextPollMs?: number;
    onNotification?: (notification: RpcNotification) => void;
    connectAgentFirst?: boolean;
  }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-uxp-bridge-e2e-"));
    cleanups.push(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const sessionFilePath = path.join(tmpDir, "session", "uxp-bridge-session.json");
    const visionHandoffDir = path.join(tmpDir, "vision-handoff");
    const mogrtDir = path.join(tmpDir, "mogrts");
    await fs.mkdir(mogrtDir, { recursive: true });

    if (opts?.withMogrt) {
      const defJson = JSON.stringify({
        name: "Lower Third Studio",
        clientControls: [
          {
            id: "title-1",
            name: "Headline",
            controlType: "text",
            defaultValue: "Hello Pulse",
          },
        ],
      });
      const zipBuf = makeStoredZip([
        { name: "definition.json", content: Buffer.from(defJson, "utf8") },
      ]);
      await fs.writeFile(path.join(mogrtDir, "lower-third.mogrt"), zipBuf);
    }

    const secretStore = new MemorySecretStore();
    const agentClientId = "claude-test-agent";
    await secretStore.saveAgentSecret("premiere", agentClientId, randomBytes(32));

    const bridge = new PulseUxpBridge({
      secretStore,
      port: 0,
      bridgePort: 0,
      sessionFilePath,
      visionHandoffDir,
      confirmMutations: opts?.confirmMutations ?? false,
      localAssetScanOptions: {
        mogrtDirs: [mogrtDir],
        lutDirs: [],
        presetFiles: [],
        includeMogrt: true,
        includeLuts: false,
        includePresets: false,
        cacheFilePath: null,
      },
    });
    cleanups.push(() => bridge.stop());

    const status = await bridge.start();
    const session = await readUxpBridgeSession(sessionFilePath);
    expect(session).not.toBeNull();

    const mock = createDeferredMockPremiereUxpApi({ withFactories: opts?.withFactories ?? true });
    const adapter = new PremiereUxpHostAdapter({ api: mock.api });

    const snapshots: UxpPanelStateSnapshot[] = [];
    const panelClient = new UxpPanelClient({
      bridgeUrl: `ws://127.0.0.1:${status.bridgePort}`,
      bridgeSecret: session!.secret,
      adapter,
      liveContextPollMs: opts?.liveContextPollMs ?? 0,
      webSocketFactory: (url) => new WebSocket(url),
    });
    cleanups.push(() => panelClient.disconnect());
    panelClient.onPanelState((snap) => snapshots.push(snap));

    const agentClient = new PulseAgentClient({
      app: "premiere",
      clientId: agentClientId,
      secretStore,
      port: status.panelPort,
    });
    cleanups.push(() => agentClient.disconnect());
    if (opts?.onNotification) {
      agentClient.onNotification(opts.onNotification);
    }

    if (opts?.connectAgentFirst) {
      await agentClient.connect();
      await panelClient.connect();
    } else {
      await panelClient.connect();
      await agentClient.connect();
    }

    return {
      tmpDir,
      sessionFilePath,
      visionHandoffDir,
      secretStore,
      bridge,
      status,
      session: session!,
      mock,
      panelClient,
      agentClient,
      snapshots,
    };
  }

  it("executes health_check, get_project_state, and single-transaction batch_execute end-to-end", async () => {
    const { agentClient, mock } = await setupStack();

    const health = await agentClient.request(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" });
    const parsedHealth = PremiereHealthCheckResultSchema.parse(health);
    expect(parsedHealth.ok).toBe(true);
    expect(parsedHealth.appVersion).toBe("25.6.1");

    const projectState = await agentClient.request(
      PREMIERE_METHODS.GET_PROJECT_STATE,
      {},
      { tier: "read" },
    );
    const parsedProject = PremiereGetProjectStateResultSchema.parse(projectState);
    expect(parsedProject.projectName).toBe("BridgeDemo.prproj");
    expect(parsedProject.activeSequence?.name).toBe("Main Edit");

    mock.state.executeTransactionCalls = 0;
    const batch = await agentClient.request(
      PREMIERE_METHODS.BATCH_EXECUTE,
      {
        autoCheckpoint: false,
        steps: [
          {
            id: "m1",
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 5, name: "Beat 1" },
          },
          {
            id: "m2",
            method: PREMIERE_METHODS.MANAGE_MARKERS,
            params: { action: "add", timeSec: 8, name: "Beat 2" },
          },
        ],
      },
      { tier: "mutate" },
    );
    const parsedBatch = PremiereBatchExecuteResultSchema.parse(batch);
    expect(parsedBatch.ok).toBe(true);
    expect(parsedBatch.completedSteps).toBe(2);
    expect(mock.state.executeTransactionCalls).toBe(1);
    expect(mock.state.markers.map((m) => m.name)).toContain("Beat 1");
    expect(mock.state.markers.map((m) => m.name)).toContain("Beat 2");
  });

  it("merges local .mogrt assets with UXP VideoFilterFactory entries and serves mogrt-only when UXP factories are unavailable", async () => {
    const { agentClient } = await setupStack({ withFactories: true, withMogrt: true });

    const allAssetsRaw = await agentClient.request(
      PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
      {},
      { tier: "read" },
    );
    const allAssets = PremiereListInstalledAssetsResultSchema.parse(allAssetsRaw);
    expect(
      allAssets.assets.some((a) => a.kind === "video_effect" && a.name === "Gaussian Blur"),
    ).toBe(true);
    expect(
      allAssets.assets.some((a) => a.kind === "mogrt" && a.name === "Lower Third Studio"),
    ).toBe(true);

    const searchRaw = await agentClient.request(
      PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
      { search: "Lower Third" },
      { tier: "read" },
    );
    const searchRes = PremiereListInstalledAssetsResultSchema.parse(searchRaw);
    expect(searchRes.assets).toHaveLength(1);
    expect(searchRes.assets[0]?.kind).toBe("mogrt");

    // Second bridge where UXP factories are missing -> kinds: ["mogrt"] still works cleanly!
    const noFactoryStack = await setupStack({ withFactories: false, withMogrt: true });
    const mogrtOnlyRaw = await noFactoryStack.agentClient.request(
      PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
      { kinds: ["mogrt"] },
      { tier: "read" },
    );
    const mogrtOnly = PremiereListInstalledAssetsResultSchema.parse(mogrtOnlyRaw);
    expect(mogrtOnly.assets).toHaveLength(1);
    expect(mogrtOnly.assets[0]?.name).toBe("Lower Third Studio");
  });

  it("writes PNG bytes to visionHandoffDir with verified sha256 and no base64 for capture_frame transferMode='file'", async () => {
    const { agentClient, visionHandoffDir } = await setupStack();

    const capturedRaw = await agentClient.request(
      PREMIERE_METHODS.CAPTURE_FRAME,
      { timeSec: 4, transferMode: "file" },
      { tier: "read" },
    );
    const captured = PremiereCaptureFrameResultSchema.parse(capturedRaw);
    expect(captured.base64).toBeUndefined();
    expect(captured.framePath).toBeDefined();
    expect(captured.sha256).toBeDefined();

    const resolvedHandoff = await fs.realpath(visionHandoffDir);
    expect(captured.framePath!.startsWith(resolvedHandoff)).toBe(true);

    const diskBytes = await fs.readFile(captured.framePath!);
    expect(diskBytes.equals(VALID_PNG_BYTES)).toBe(true);
    const actualSha = createHash("sha256").update(diskBytes).digest("hex");
    expect(captured.sha256).toBe(actualSha);
  });

  it("relays live context updates from UxpPanelClient to PulseAgentClient.onNotification", async () => {
    const notifications: RpcNotification[] = [];
    const { mock, bridge } = await setupStack({
      liveContextPollMs: 40,
      connectAgentFirst: true,
      onNotification: (n) => notifications.push(n),
    });

    // Wait for initial live context push (agent connected + subscribed before panel connects)
    const first = await waitForCondition(() =>
      notifications.find((n) => n.method === PULSE_EVENTS.LIVE_CONTEXT_UPDATED),
    );
    expect(first.method).toBe(PULSE_EVENTS.LIVE_CONTEXT_UPDATED);

    // Mutate mock playhead & selection and verify a second change push arrives
    const countBefore = notifications.length;
    mock.state.playheadSec = 9;
    mock.state.selectedClipName = "broll.mp4";

    const updated = await waitForCondition(() => {
      const next = notifications.slice(countBefore);
      return next.find((n) => n.method === PULSE_EVENTS.LIVE_CONTEXT_UPDATED);
    });
    const payload = updated.params as {
      liveContext: { selectionLabels: string[]; playheadSec: number };
    };
    expect(payload.liveContext.playheadSec).toBe(9);
    expect(payload.liveContext.selectionLabels).toEqual(["broll.mp4"]);
    expect(bridge.getSnapshot().liveContext?.playheadSec).toBe(9);
  });

  it("completes Approval Gate approve and reject roundtrips via uxp_panel_state and resolve_approval", async () => {
    const { agentClient, panelClient, snapshots } = await setupStack({ confirmMutations: true });

    // 1. Approve flow
    const approvePromise = agentClient.request(
      PREMIERE_METHODS.MANAGE_MARKERS,
      { action: "add", timeSec: 6, name: "Approved Marker" },
      { tier: "mutate" },
    );

    const pendingSnap = await waitForCondition(() =>
      snapshots.find((s) => s.pendingApproval !== null),
    );
    const reqId = pendingSnap.pendingApproval!.requestId;
    expect(pendingSnap.pendingApproval!.method).toBe(PREMIERE_METHODS.MANAGE_MARKERS);

    panelClient.sendPanelCommand({
      command: "resolve_approval",
      requestId: reqId,
      decision: "approve",
    });

    const approvedRes = (await approvePromise) as { markers: Array<{ name: string }> };
    expect(approvedRes.markers.some((m) => m.name === "Approved Marker")).toBe(true);

    // 2. Reject flow
    const snapCountBeforeDeny = snapshots.length;
    const denyPromise = agentClient.request(
      PREMIERE_METHODS.MANAGE_MARKERS,
      { action: "add", timeSec: 7, name: "Denied Marker" },
      { tier: "mutate" },
    );

    const denyPendingSnap = await waitForCondition(() =>
      snapshots.slice(snapCountBeforeDeny).find((s) => s.pendingApproval !== null),
    );
    panelClient.sendPanelCommand({
      command: "resolve_approval",
      requestId: denyPendingSnap.pendingApproval!.requestId,
      decision: "reject",
    });

    await expect(denyPromise).rejects.toMatchObject({
      code: "ERR_PERMISSION_DENIED",
    });
  });

  it("handles start_pairing and cancel_pairing panel commands and updates uxp_panel_state", async () => {
    const { panelClient, snapshots } = await setupStack();

    const beforePairing = snapshots.length;
    panelClient.sendPanelCommand({
      command: "start_pairing",
      clientId: "cursor-agent",
    });

    const pairedSnap = await waitForCondition(() =>
      snapshots.slice(beforePairing).find((s) => s.activePairing !== null),
    );
    expect(pairedSnap.activePairing?.clientId).toBe("cursor-agent");
    expect(pairedSnap.activePairing?.pin).toBeTruthy();
    expect(pairedSnap.activePairing?.pairingKey).toBeTruthy();
    expect(pairedSnap.pairedClients).toContain("cursor-agent");

    const beforeCancel = snapshots.length;
    panelClient.sendPanelCommand({ command: "cancel_pairing" });

    const cancelledSnap = await waitForCondition(() =>
      snapshots.slice(beforeCancel).find((s) => s.activePairing === null),
    );
    expect(cancelledSnap.activePairing).toBeNull();
  });

  it("enforces Origin rejection, wrong panelMac close 4002, ERR_HOST_UNREACHABLE on disconnect, and session cleanup on stop()", async () => {
    const { agentClient, panelClient, bridge, status, sessionFilePath } = await setupStack();

    // 1. Rejects browser Origin header on bridge upgrade with 403
    const originStatusCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${status.bridgePort}`, {
        headers: { Origin: "https://evil.example" },
      });
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("Expected 403 for non-empty Origin header"));
      });
      ws.once("error", () => {
        // Handled via unexpected-response
      });
    });
    expect(originStatusCode).toBe(403);

    // 2. Rejects wrong panelMac with close code 4002
    const wrongMacCloseCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${status.bridgePort}`);
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "uxp_hello",
            protocolVersion: 1,
            panelNonce: generateUxpNonce(),
            hostVersion: "25.6.0",
            capabilities: {
              app: "premiere",
              hostVersion: "25.6.0",
              adapterKind: "uxp",
              supportsAtomicUndoGroup: true,
              supportsSequenceSnapshot: true,
              canEnumerateInstalledEffects: false,
              canCaptureFrame: false,
            },
          }),
        );
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === "uxp_challenge") {
          ws.send(
            JSON.stringify({
              type: "uxp_auth",
              protocolVersion: 1,
              panelMac: encodeBase64Url(randomBytes(32)),
            }),
          );
        }
      });
      ws.once("close", (code) => resolve(code));
      ws.once("error", (err) => reject(err));
    });
    expect(wrongMacCloseCode).toBe(4002);

    // 2b. Mutual auth: UxpPanelClient rejects bridge challenge when configured with a wrong secret
    const badClient = new UxpPanelClient({
      bridgeUrl: `ws://127.0.0.1:${status.bridgePort}`,
      bridgeSecret: encodeBase64Url(randomBytes(32)),
      adapter: new PremiereUxpHostAdapter({ api: createDeferredMockPremiereUxpApi().api }),
      liveContextPollMs: 0,
      webSocketFactory: (url) => new WebSocket(url),
    });
    await expect(badClient.connect()).rejects.toMatchObject({
      code: "ERR_AUTH_INVALID",
    });

    // 3. Disconnect UXP panel -> agent RPC returns ERR_HOST_UNREACHABLE
    await panelClient.disconnect();
    await waitForCondition(() => (bridge.getStatus().uxpPanelConnected ? undefined : true));

    await expect(
      agentClient.request(PREMIERE_METHODS.HEALTH_CHECK, {}, { tier: "read" }),
    ).rejects.toMatchObject({
      code: "ERR_HOST_UNREACHABLE",
    });

    // 4. bridge.stop() removes uxp-bridge-session.json
    await bridge.stop();
    expect(await readUxpBridgeSession(sessionFilePath)).toBeNull();
  });

  it("aborts an in-flight handshake promptly on disconnect() without waiting for handshakeTimeoutMs", async () => {
    // Silent WebSocket server that accepts upgrade but never replies to uxp_hello
    const silentWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => silentWss.once("listening", resolve));
    const addr = silentWss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of silentWss.clients) {
            client.terminate();
          }
          silentWss.close(() => resolve());
        }),
    );

    const mock = createDeferredMockPremiereUxpApi();
    const client = new UxpPanelClient({
      bridgeUrl: `ws://127.0.0.1:${port}`,
      bridgeSecret: encodeBase64Url(randomBytes(32)),
      adapter: new PremiereUxpHostAdapter({ api: mock.api }),
      liveContextPollMs: 0,
      handshakeTimeoutMs: 10_000,
      webSocketFactory: (url) => new WebSocket(url),
    });

    const helloReceived = new Promise<void>((resolve) => {
      silentWss.once("connection", (ws) => {
        ws.once("message", () => resolve());
      });
    });

    const startedAt = Date.now();
    const connectPromise = client.connect();
    await helloReceived;

    await client.disconnect();
    await expect(connectPromise).rejects.toMatchObject({
      code: "ERR_HOST_UNREACHABLE",
    });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("stops auto-reconnecting on ERR_AUTH_INVALID (rotated bridge secret) and notifies connection-state listeners", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-uxp-reconnect-"));
    cleanups.push(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const sessionFilePath = path.join(tmpDir, "session", "uxp-bridge-session.json");
    const secretStore = new MemorySecretStore();

    const bridge1 = new PulseUxpBridge({
      secretStore,
      port: 0,
      bridgePort: 0,
      sessionFilePath,
    });
    cleanups.push(() => bridge1.stop());
    const status1 = await bridge1.start();
    const session1 = await readUxpBridgeSession(sessionFilePath);
    expect(session1).not.toBeNull();

    let socketAttempts = 0;
    const events: UxpPanelConnectionEvent[] = [];
    const client = new UxpPanelClient({
      bridgeUrl: `ws://127.0.0.1:${status1.bridgePort}`,
      bridgeSecret: session1!.secret,
      adapter: new PremiereUxpHostAdapter({ api: createDeferredMockPremiereUxpApi().api }),
      liveContextPollMs: 0,
      reconnectDelayMs: 40,
      webSocketFactory: (url) => {
        socketAttempts += 1;
        return new WebSocket(url);
      },
    });
    cleanups.push(() => client.disconnect());
    client.onConnectionStateChange((ev) => events.push(ev));

    await client.connect();
    expect(events.some((e) => e.connected)).toBe(true);

    // Stop bridge1 and start bridge2 on the same bridgePort with a newly rotated secret
    await bridge1.stop();
    const bridge2 = new PulseUxpBridge({
      secretStore,
      port: 0,
      bridgePort: status1.bridgePort,
      sessionFilePath,
    });
    cleanups.push(() => bridge2.stop());
    await bridge2.start();

    // Wait for reconnect to hit bridge2 and fail with ERR_AUTH_INVALID
    const authErrEvent = await waitForCondition(() =>
      events.find((e) => !e.connected && e.errorCode === "ERR_AUTH_INVALID"),
    );
    expect(authErrEvent.errorCode).toBe("ERR_AUTH_INVALID");

    // Verify reconnect loop stopped cleanly (no further attempts over ~160ms = 4x reconnectDelayMs)
    const attemptsAfterAuthFail = socketAttempts;
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(socketAttempts).toBe(attemptsAfterAuthFail);
  });
});

describe("Built UXP bundle (dist/uxp-bundle/)", () => {
  it("contains manifest.json, index.html, panel.css, and panel.js with zero node:* imports", async () => {
    const bundleDir = path.join(pkgRoot, "dist", "uxp-bundle");
    for (const file of ["manifest.json", "index.html", "panel.css", "panel.js"]) {
      const stat = await fs.stat(path.join(bundleDir, file));
      expect(stat.isFile()).toBe(true);
      expect(stat.size).toBeGreaterThan(0);
    }

    const panelJs = await fs.readFile(path.join(bundleDir, "panel.js"), "utf8");
    expect(panelJs).not.toMatch(/require\s*\(\s*["']node:/);
    expect(panelJs).not.toMatch(/from\s+["']node:/);
  });
});
