import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AeCepHostAdapter, AePanelRuntime, resolveAeMethodTier } from "@pulse/ae-cep-plugin";
import {
  AE_METHODS,
  ActionLogEntrySchema,
  type AeEffectInfo,
  type ApprovalRequest,
} from "@pulse/protocol";
import { MemorySecretStore, PulseAgentClient, redeemPairingBundle } from "@pulse/security";
import { afterEach, describe, expect, it } from "vitest";
import { createAeMcpServer, createPulseAgentInvoker, resolveAeToolTier } from "../src/index.js";

const APP_ID = "after-effects" as const;
const CLIENT_ID = "claude-code";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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

function createValid1x1Png(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width = 1
  ihdr.writeUInt32BE(1, 4); // height = 1
  ihdr[8] = 8; // bit depth = 8
  ihdr[9] = 6; // color type = RGBA
  ihdr[10] = 0; // compression = deflate
  ihdr[11] = 0; // filter = adaptive
  ihdr[12] = 0; // interlace = none

  // Filter byte 0 followed by a single RGBA pixel.
  const idat = deflateSync(Buffer.from([0x00, 0x7c, 0x3a, 0xed, 0xff]));
  return Buffer.concat([
    PNG_MAGIC,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", idat),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const VALID_1X1_PNG = createValid1x1Png();

function parseDispatchScript(script: string): { method: string; params: Record<string, unknown> } {
  const prefix = "__pulseAeDispatch(";
  if (!script.startsWith(prefix) || !script.endsWith(")")) {
    throw new Error(`Unexpected ExtendScript invocation: ${script}`);
  }
  const encodedLiteral = script.slice(prefix.length, -1);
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
  runtime: AePanelRuntime,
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

interface SimulatedAeHost {
  executedCalls: Array<{ method: string; params: Record<string, unknown> }>;
  evalScript: (script: string) => Promise<string>;
}

function createSimulatedAeHost(): SimulatedAeHost {
  const installedEffects: AeEffectInfo[] = [
    {
      displayName: "Gaussian Blur",
      matchName: "ADBE Gaussian Blur 2",
      category: "Blur & Sharpen",
      version: "1.0",
      isThirdParty: false,
    },
    {
      displayName: "S_Glow",
      matchName: "S_Glow",
      category: "Boris FX Sapphire Lighting",
      version: "17.0",
      isThirdParty: true,
    },
  ];

  const executedCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let nextCompId = 1;
  let activeComp: {
    id: number;
    name: string;
    width: number;
    height: number;
    frameRate: number;
    duration: number;
    layers: Array<{
      index: number;
      name: string;
      layerType: string;
      enabled: boolean;
      inPoint: number;
      outPoint: number;
      startTime: number;
      parentIndex: number | null;
      effectMatchNames: string[];
    }>;
  } | null = null;

  const evalScript = async (script: string): Promise<string> => {
    const { method, params } = parseDispatchScript(script);
    executedCalls.push({ method, params });

    switch (method) {
      case AE_METHODS.HEALTH_CHECK:
        return JSON.stringify({
          ok: true,
          data: {
            ok: true,
            appVersion: "25.1.0",
            scriptingWriteFilesEnabled: true,
            hasActiveProject: true,
            activeCompName: activeComp?.name ?? null,
          },
        });

      case AE_METHODS.LIST_EFFECTS: {
        const includeBuiltIn = params.includeBuiltIn !== false;
        const search = typeof params.search === "string" ? params.search.trim().toLowerCase() : "";
        const filtered = installedEffects.filter((effect) => {
          if (!includeBuiltIn && !effect.isThirdParty) {
            return false;
          }
          if (search.length === 0) {
            return true;
          }
          return (
            effect.displayName.toLowerCase().includes(search) ||
            effect.matchName.toLowerCase().includes(search) ||
            effect.category.toLowerCase().includes(search)
          );
        });
        return JSON.stringify({
          ok: true,
          data: {
            effects: filtered,
            totalCount: filtered.length,
          },
        });
      }

      case AE_METHODS.CREATE_COMP: {
        const width = typeof params.width === "number" ? params.width : 1920;
        const height = typeof params.height === "number" ? params.height : 1080;
        const frameRate = typeof params.frameRate === "number" ? params.frameRate : 30;
        const duration = typeof params.duration === "number" ? params.duration : 10;
        const name = typeof params.name === "string" ? params.name : "Comp 1";
        activeComp = {
          id: nextCompId,
          name,
          width,
          height,
          frameRate,
          duration,
          layers: [],
        };
        nextCompId += 1;
        return JSON.stringify({
          ok: true,
          data: {
            comp: {
              id: activeComp.id,
              name: activeComp.name,
              width: activeComp.width,
              height: activeComp.height,
              frameRate: activeComp.frameRate,
              duration: activeComp.duration,
              numLayers: activeComp.layers.length,
            },
          },
        });
      }

      case AE_METHODS.ADD_LAYER: {
        if (!activeComp) {
          return JSON.stringify({
            ok: false,
            error: { code: "ERR_HOST_EXECUTION", message: "No active composition" },
          });
        }
        const kind = typeof params.kind === "string" ? params.kind : "solid";
        const name = typeof params.name === "string" ? params.name : "Layer";
        const layerType =
          kind === "text"
            ? "TextLayer"
            : kind === "shape"
              ? "ShapeLayer"
              : kind === "null"
                ? "NullLayer"
                : "AVLayer";
        const layer = {
          index: activeComp.layers.length + 1,
          name,
          layerType,
          enabled: true,
          inPoint: 0,
          outPoint: activeComp.duration,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: [] as string[],
        };
        activeComp.layers.push(layer);
        return JSON.stringify({
          ok: true,
          data: {
            compName: activeComp.name,
            layer,
          },
        });
      }

      case AE_METHODS.APPLY_EFFECT: {
        const matchName =
          typeof params.matchName === "string"
            ? params.matchName
            : typeof params.displayName === "string"
              ? params.displayName
              : "S_Glow";
        const effect = installedEffects.find(
          (item) =>
            item.matchName.toLowerCase() === matchName.toLowerCase() ||
            item.displayName.toLowerCase() === matchName.toLowerCase(),
        );
        const compName =
          typeof params.compName === "string" ? params.compName : (activeComp?.name ?? "Main");
        const layerIndex = typeof params.layerIndex === "number" ? params.layerIndex : 1;
        const targetLayer = activeComp?.layers.find((l) => l.index === layerIndex);
        const effectMatchName = effect?.matchName ?? matchName;
        const effectName = effect?.displayName ?? matchName;
        const effectIndex = targetLayer ? targetLayer.effectMatchNames.length + 1 : 1;
        if (targetLayer) {
          targetLayer.effectMatchNames.push(effectMatchName);
        }
        return JSON.stringify({
          ok: true,
          data: {
            compName,
            layerIndex,
            effectName,
            effectMatchName,
            effectIndex,
          },
        });
      }

      case AE_METHODS.SET_PROPERTY: {
        const compName =
          typeof params.compName === "string" ? params.compName : (activeComp?.name ?? "Main");
        const layerIndex = typeof params.layerIndex === "number" ? params.layerIndex : 1;
        const propertyPath = Array.isArray(params.propertyPath)
          ? (params.propertyPath as string[])
          : ["Transform", "Opacity"];
        const keyframes = Array.isArray(params.keyframes) ? params.keyframes : [];
        return JSON.stringify({
          ok: true,
          data: {
            compName,
            layerIndex,
            propertyPath,
            applied: {
              valueSet: params.value !== undefined,
              keyframesSet: keyframes.length,
              expressionSet: params.expression !== undefined,
            },
          },
        });
      }

      case AE_METHODS.STYLE_TEXT: {
        const compName =
          typeof params.compName === "string" ? params.compName : (activeComp?.name ?? "Main");
        const layerIndex = typeof params.layerIndex === "number" ? params.layerIndex : 1;
        const targetLayer = activeComp?.layers.find((l) => l.index === layerIndex);
        const appliedProperties = Object.keys(params).filter(
          (key) =>
            !["compId", "compName", "layerIndex", "layerName"].includes(key) &&
            params[key] !== undefined,
        );
        return JSON.stringify({
          ok: true,
          data: {
            compName,
            layerIndex,
            layerName: targetLayer?.name ?? "Title",
            appliedProperties,
            ...(typeof params.font === "string" ? { font: params.font } : {}),
            ...(typeof params.fontSize === "number" ? { fontSize: params.fontSize } : {}),
          },
        });
      }

      case AE_METHODS.MODIFY_LAYER: {
        const compName =
          typeof params.compName === "string" ? params.compName : (activeComp?.name ?? "Main");
        const action = typeof params.action === "string" ? params.action : "update";
        const layerIndex = typeof params.layerIndex === "number" ? params.layerIndex : 1;
        if (action === "delete") {
          return JSON.stringify({
            ok: true,
            data: {
              compName,
              action: "delete",
              layer: null,
              deletedLayerIndex: layerIndex,
              updatedFields: [],
            },
          });
        }
        const targetLayer = activeComp?.layers.find((l) => l.index === layerIndex) ?? {
          index: layerIndex,
          name: "Layer",
          layerType: "TextLayer",
          enabled: true,
          inPoint: 0,
          outPoint: 6,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: [],
        };
        return JSON.stringify({
          ok: true,
          data: {
            compName,
            action,
            layer: targetLayer,
            updatedFields: ["motionBlur"],
          },
        });
      }

      case AE_METHODS.BATCH_EXECUTE: {
        const undoGroupName =
          typeof params.undoGroupName === "string" ? params.undoGroupName : "Pulse: batch";
        const steps = Array.isArray(params.steps)
          ? (params.steps as Array<{
              id?: string;
              method: string;
              params?: Record<string, unknown>;
            }>)
          : [];
        const receipts = steps.map((step, index) => ({
          index,
          ...(typeof step.id === "string" ? { id: step.id } : {}),
          method: step.method,
          ok: true,
          result: { ok: true },
        }));
        return JSON.stringify({
          ok: true,
          data: {
            ok: true,
            undoGroupName,
            totalSteps: steps.length,
            completedSteps: steps.length,
            failedStepIndex: null,
            receipts,
            reviewFindings: [],
          },
        });
      }

      case AE_METHODS.CAPTURE_FRAME: {
        const outputPath = typeof params.outputPath === "string" ? params.outputPath : "";
        if (outputPath.length === 0) {
          return JSON.stringify({
            ok: false,
            error: { code: "ERR_INVALID_PARAMS", message: "Missing outputPath" },
          });
        }
        await fs.writeFile(outputPath, VALID_1X1_PNG);
        return JSON.stringify({
          ok: true,
          data: {
            width: 1,
            height: 1,
            time: typeof params.time === "number" ? params.time : 0,
            compName:
              typeof params.compName === "string" ? params.compName : (activeComp?.name ?? "Main"),
          },
        });
      }

      default:
        return JSON.stringify({
          ok: false,
          error: { code: "ERR_INVALID_PARAMS", message: `Unsupported method: ${method}` },
        });
    }
  };

  return { executedCalls, evalScript };
}

interface E2eHarness {
  rootTempDir: string;
  frameTempDir: string;
  host: SimulatedAeHost;
  runtime: AePanelRuntime;
  hostStore: MemorySecretStore;
  clientStore: MemorySecretStore;
  agentClient: PulseAgentClient;
  mcpClient: Client;
  pairClient: (clientId: string) => Promise<void>;
  close: () => Promise<void>;
}

const activeHarnesses: E2eHarness[] = [];

async function createE2eHarness(): Promise<E2eHarness> {
  const rootTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-m1-e2e-"));
  const frameTempDir = path.join(rootTempDir, "frames");
  const discoveryFilePath = path.join(rootTempDir, "endpoints.json");
  await fs.mkdir(frameTempDir, { recursive: true });

  const host = createSimulatedAeHost();
  const adapter = new AeCepHostAdapter({
    evalScript: host.evalScript,
    tempDir: frameTempDir,
  });

  const hostStore = new MemorySecretStore();
  const clientStore = new MemorySecretStore();

  const runtime = new AePanelRuntime({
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

  const invoker = createPulseAgentInvoker({ client: agentClient });
  const mcpServer = createAeMcpServer({ invoker });
  const mcpClient = new Client({ name: "m1-e2e-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const harness: E2eHarness = {
    rootTempDir,
    frameTempDir,
    host,
    runtime,
    hostStore,
    clientStore,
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

describe("M1 end-to-end contract suite", () => {
  it("pairs, introspects effects, builds & animates a comp, captures a PNG frame, cleans temp files, and logs all RPCs", async () => {
    const harness = await createE2eHarness();
    await harness.pairClient(CLIENT_ID);

    const effectsRes = await harness.mcpClient.callTool({
      name: "ae_list_effects",
      arguments: { includeBuiltIn: true },
    });
    expect(effectsRes.isError).toBeFalsy();
    const effectsPayload = JSON.parse(getTextBlock(effectsRes.content as ToolResultContent)) as {
      effects: AeEffectInfo[];
      totalCount: number;
    };
    expect(effectsPayload.totalCount).toBe(2);
    expect(effectsPayload.effects.some((e) => !e.isThirdParty)).toBe(true);
    expect(effectsPayload.effects.some((e) => e.matchName === "S_Glow" && e.isThirdParty)).toBe(
      true,
    );

    const createCompRes = await harness.mcpClient.callTool({
      name: "ae_create_comp",
      arguments: { name: "Pulse E2E", width: 1920, height: 1080, frameRate: 30, duration: 6 },
    });
    expect(createCompRes.isError).toBeFalsy();

    const addLayerRes = await harness.mcpClient.callTool({
      name: "ae_add_layer",
      arguments: { compName: "Pulse E2E", kind: "text", name: "Title", text: "Pulse M1" },
    });
    expect(addLayerRes.isError).toBeFalsy();

    const applyEffectRes = await harness.mcpClient.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Pulse E2E", layerIndex: 1, matchName: "S_Glow" },
    });
    expect(applyEffectRes.isError).toBeFalsy();

    const setPropRes = await harness.mcpClient.callTool({
      name: "ae_set_property",
      arguments: {
        compName: "Pulse E2E",
        layerIndex: 1,
        propertyPath: ["Transform", "Opacity"],
        keyframes: [
          { time: 0, value: 0 },
          { time: 1, value: 100, easeIn: { speed: 0, influence: 60 } },
        ],
        expression: "value",
      },
    });
    expect(setPropRes.isError).toBeFalsy();

    const captureRes = await harness.mcpClient.callTool({
      name: "ae_capture_frame",
      arguments: { compName: "Pulse E2E", time: 1, scale: 0.5, format: "png" },
    });
    expect(captureRes.isError).toBeFalsy();

    const content = captureRes.content as ToolResultContent;
    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toBeDefined();
    expect(imageBlock?.mimeType).toBe("image/png");

    const decoded = Buffer.from(imageBlock?.data ?? "", "base64");
    expect(decoded.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(decoded.subarray(decoded.byteLength - PNG_IEND_TRAILER.byteLength)).toEqual(
      PNG_IEND_TRAILER,
    );
    expect(decoded.equals(VALID_1X1_PNG)).toBe(true);

    // Temp PNG file created by AeCepHostAdapter must be unlinked in finally.
    expect(await fs.readdir(harness.frameTempDir)).toEqual([]);

    const expectedMethods = [
      AE_METHODS.LIST_EFFECTS,
      AE_METHODS.CREATE_COMP,
      AE_METHODS.ADD_LAYER,
      AE_METHODS.APPLY_EFFECT,
      AE_METHODS.SET_PROPERTY,
      AE_METHODS.CAPTURE_FRAME,
    ];
    const logs = harness.runtime.getSnapshot().actionLogs;
    expect(logs).toHaveLength(expectedMethods.length);

    for (const log of logs) {
      expect(ActionLogEntrySchema.safeParse(log).success).toBe(true);
      expect(log.clientId).toBe(CLIENT_ID);
      expect(log.status).toBe("success");
    }
    expect(logs.map((l) => l.method)).toEqual(expectedMethods);
  });

  it("[Review Focus #3] enforces Confirm Mode reject and approve_5m end-to-end", async () => {
    const harness = await createE2eHarness();
    await harness.pairClient(CLIENT_ID);
    harness.runtime.setConfirmMutations(true);

    const applyEffectCount = () =>
      harness.host.executedCalls.filter((c) => c.method === AE_METHODS.APPLY_EFFECT).length;

    // 1. Reject flow: host never executes, MCP returns ERR_PERMISSION_DENIED, action log is blocked.
    const rejectedApprovalPromise = waitForPendingApproval(harness.runtime);
    const rejectedToolPromise = harness.mcpClient.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Main", layerIndex: 1, matchName: "S_Glow" },
    });

    const pendingToReject = await rejectedApprovalPromise;
    expect(pendingToReject.clientId).toBe(CLIENT_ID);
    expect(pendingToReject.method).toBe(AE_METHODS.APPLY_EFFECT);
    harness.runtime.resolveApproval(pendingToReject.requestId, "reject");

    const rejectedResult = await rejectedToolPromise;
    expect(rejectedResult.isError).toBe(true);
    expect(getTextBlock(rejectedResult.content as ToolResultContent)).toContain(
      "ERR_PERMISSION_DENIED",
    );
    expect(applyEffectCount()).toBe(0);
    expect(harness.runtime.getSnapshot().pendingApproval).toBeNull();

    const blockedLogs = harness.runtime
      .getSnapshot()
      .actionLogs.filter((entry) => entry.status === "blocked");
    expect(blockedLogs).toHaveLength(1);
    expect(ActionLogEntrySchema.safeParse(blockedLogs[0]).success).toBe(true);
    expect(blockedLogs[0]?.clientId).toBe(CLIENT_ID);
    expect(blockedLogs[0]?.method).toBe(AE_METHODS.APPLY_EFFECT);
    expect(blockedLogs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");

    // 2. Approve 5m flow: first call prompts & succeeds, second call bypasses approval prompt.
    const approve5mPromise = waitForPendingApproval(harness.runtime);
    const approvedToolPromise = harness.mcpClient.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Main", layerIndex: 1, matchName: "S_Glow" },
    });

    const pendingToApprove = await approve5mPromise;
    harness.runtime.resolveApproval(pendingToApprove.requestId, "approve_5m");

    const approvedResult = await approvedToolPromise;
    expect(approvedResult.isError).toBeFalsy();
    expect(applyEffectCount()).toBe(1);
    expect(harness.runtime.getSnapshot().pendingApproval).toBeNull();
    expect(harness.runtime.getSnapshot().approveAllUntil).not.toBeNull();

    let promptedAgain = false;
    const unsubscribe = harness.runtime.subscribe(() => {
      if (harness.runtime.getSnapshot().pendingApproval !== null) {
        promptedAgain = true;
      }
    });
    try {
      const followUpResult = await harness.mcpClient.callTool({
        name: "ae_apply_effect",
        arguments: { compName: "Main", layerIndex: 1, matchName: "ADBE Gaussian Blur 2" },
      });
      expect(followUpResult.isError).toBeFalsy();
    } finally {
      unsubscribe();
    }

    expect(promptedAgain).toBe(false);
    expect(applyEffectCount()).toBe(2);
    expect(harness.runtime.getSnapshot().pendingApproval).toBeNull();
  });

  it("executes M3 ae_style_text, benign/destructive ae_batch_execute policy gates, and multi-timestamp contact-sheet capture over encrypted loopback", async () => {
    const harness = await createE2eHarness();
    await harness.pairClient(CLIENT_ID);

    // Prepare composition and text layer
    const createRes = await harness.mcpClient.callTool({
      name: "ae_create_comp",
      arguments: { name: "Pulse M3", width: 1920, height: 1080, frameRate: 30, duration: 5 },
    });
    expect(createRes.isError).toBeFalsy();

    const addTextRes = await harness.mcpClient.callTool({
      name: "ae_add_layer",
      arguments: { compName: "Pulse M3", kind: "text", name: "Headline", text: "Motion Craft" },
    });
    expect(addTextRes.isError).toBeFalsy();

    // 1. ae_style_text over encrypted WS
    const styleRes = await harness.mcpClient.callTool({
      name: "ae_style_text",
      arguments: {
        compName: "Pulse M3",
        layerIndex: 1,
        font: "Inter-Bold",
        fontSize: 92,
        fillColor: [1, 1, 1],
        tracking: 40,
        justification: "center",
      },
    });
    expect(styleRes.isError).toBeFalsy();
    const stylePayload = JSON.parse(getTextBlock(styleRes.content as ToolResultContent)) as {
      compName: string;
      layerName: string;
      appliedProperties: string[];
      font: string;
      fontSize: number;
    };
    expect(stylePayload.compName).toBe("Pulse M3");
    expect(stylePayload.layerName).toBe("Headline");
    expect(stylePayload.font).toBe("Inter-Bold");
    expect(stylePayload.fontSize).toBe(92);
    expect(stylePayload.appliedProperties).toEqual(
      expect.arrayContaining(["font", "fontSize", "fillColor", "tracking", "justification"]),
    );

    // 2. Benign ae_batch_execute executes in mutate tier
    const benignBatchRes = await harness.mcpClient.callTool({
      name: "ae_batch_execute",
      arguments: {
        undoGroupName: "Pulse: Style & Blur",
        steps: [
          {
            id: "s1",
            method: AE_METHODS.STYLE_TEXT,
            params: { compName: "Pulse M3", layerIndex: 1, tracking: 60 },
          },
          {
            id: "s2",
            method: AE_METHODS.MODIFY_LAYER,
            params: { compName: "Pulse M3", layerIndex: 1, action: "update", motionBlur: true },
          },
        ],
      },
    });
    expect(benignBatchRes.isError).toBeFalsy();
    const benignBatchPayload = JSON.parse(
      getTextBlock(benignBatchRes.content as ToolResultContent),
    ) as { ok: boolean; completedSteps: number; totalSteps: number };
    expect(benignBatchPayload.ok).toBe(true);
    expect(benignBatchPayload.completedSteps).toBe(2);
    expect(benignBatchPayload.totalSteps).toBe(2);

    const batchHostCallsBeforeBlocked = harness.host.executedCalls.filter(
      (c) => c.method === AE_METHODS.BATCH_EXECUTE,
    ).length;
    expect(batchHostCallsBeforeBlocked).toBe(1);

    // 3. Destructive ae_batch_execute blocked by default security policy (allowDestructive = false)
    const policyBlockedRes = await harness.mcpClient.callTool({
      name: "ae_batch_execute",
      arguments: {
        undoGroupName: "Pulse: Delete Layer Batch",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { compName: "Pulse M3", layerIndex: 1, action: "delete" },
          },
        ],
      },
    });
    expect(policyBlockedRes.isError).toBe(true);
    expect(getTextBlock(policyBlockedRes.content as ToolResultContent)).toContain(
      "ERR_PERMISSION_DENIED",
    );
    expect(
      harness.host.executedCalls.filter((c) => c.method === AE_METHODS.BATCH_EXECUTE),
    ).toHaveLength(1);

    // 4. Confirm Mode + allowDestructive: $stepId indirection fails closed to destructive approval
    harness.runtime.setConfirmMutations(true);
    harness.runtime.setAllowDestructive(true);
    const indirectApprovalPromise = waitForPendingApproval(harness.runtime);
    const indirectBatchPromise = harness.mcpClient.callTool({
      name: "ae_batch_execute",
      arguments: {
        undoGroupName: "Pulse: Indirect Action Batch",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { compName: "Pulse M3", layerIndex: 1, action: "$s1.op" },
          },
        ],
      },
    });

    const pendingIndirect = await indirectApprovalPromise;
    expect(pendingIndirect.method).toBe(AE_METHODS.BATCH_EXECUTE);
    expect(pendingIndirect.tier).toBe("destructive");
    harness.runtime.resolveApproval(pendingIndirect.requestId, "reject");

    const indirectBatchRes = await indirectBatchPromise;
    expect(indirectBatchRes.isError).toBe(true);
    expect(getTextBlock(indirectBatchRes.content as ToolResultContent)).toContain(
      "ERR_PERMISSION_DENIED",
    );
    expect(
      harness.host.executedCalls.filter((c) => c.method === AE_METHODS.BATCH_EXECUTE),
    ).toHaveLength(1);

    // 5. Multi-timestamp contact-sheet capture returns native MCP PNG image + contact-sheet metadata
    const sheetRes = await harness.mcpClient.callTool({
      name: "ae_capture_frame",
      arguments: { compName: "Pulse M3", times: [0, 1, 2], columns: 3, scale: 0.5 },
    });
    expect(sheetRes.isError).toBeFalsy();

    const sheetContent = sheetRes.content as ToolResultContent;
    const sheetImage = sheetContent.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(sheetImage).toBeDefined();
    expect(sheetImage?.mimeType).toBe("image/png");

    const decodedSheet = Buffer.from(sheetImage?.data ?? "", "base64");
    expect(decodedSheet.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(decodedSheet.subarray(decodedSheet.byteLength - PNG_IEND_TRAILER.byteLength)).toEqual(
      PNG_IEND_TRAILER,
    );

    const sheetMeta = JSON.parse(getTextBlock(sheetContent)) as {
      compName: string;
      time: number;
      times: number[];
      isContactSheet: boolean;
      width: number;
      height: number;
      mimeType: string;
      byteLength: number;
    };
    expect(sheetMeta.compName).toBe("Pulse M3");
    expect(sheetMeta.time).toBe(0);
    expect(sheetMeta.times).toEqual([0, 1, 2]);
    expect(sheetMeta.isContactSheet).toBe(true);
    expect(sheetMeta.mimeType).toBe("image/png");
    expect(sheetMeta.width).toBeGreaterThan(3);
    expect(sheetMeta.height).toBeGreaterThan(1);
    expect(sheetMeta.byteLength).toBe(decodedSheet.byteLength);

    // All temporary PNG files created for the 3 frames must be unlinked
    expect(await fs.readdir(harness.frameTempDir)).toEqual([]);

    // Verify action logs captured every encrypted RPC accurately
    const logs = harness.runtime.getSnapshot().actionLogs;
    expect(logs.map((l) => `${l.method}:${l.status}`)).toEqual([
      `${AE_METHODS.CREATE_COMP}:success`,
      `${AE_METHODS.ADD_LAYER}:success`,
      `${AE_METHODS.STYLE_TEXT}:success`,
      `${AE_METHODS.BATCH_EXECUTE}:success`,
      `${AE_METHODS.BATCH_EXECUTE}:blocked`,
      `${AE_METHODS.BATCH_EXECUTE}:blocked`,
      `${AE_METHODS.CAPTURE_FRAME}:success`,
    ]);
    for (const log of logs) {
      expect(ActionLogEntrySchema.safeParse(log).success).toBe(true);
      expect(log.clientId).toBe(CLIENT_ID);
    }
  });

  it("keeps resolveAeToolTier in 100% parity with AeCepHostAdapter resolveAeMethodTier", () => {
    const matrix: Array<[string, unknown?]> = [
      ...Object.values(AE_METHODS).map((method): [string, unknown?] => [method, undefined]),
      [AE_METHODS.MODIFY_LAYER, { action: "update", delete: false }],
      [AE_METHODS.MODIFY_LAYER, { action: "reorder" }],
      [AE_METHODS.MODIFY_LAYER, { action: "duplicate" }],
      [AE_METHODS.MODIFY_LAYER, { action: "delete" }],
      [AE_METHODS.MODIFY_LAYER, { delete: true }],
      [AE_METHODS.MODIFY_LAYER, { action: "$s1.op" }],
      [AE_METHODS.MODIFY_LAYER, { delete: "$s1.flag" }],
      [AE_METHODS.APPLY_EFFECT, { action: "add" }],
      [AE_METHODS.APPLY_EFFECT, { action: "set" }],
      [AE_METHODS.APPLY_EFFECT, { action: "enable" }],
      [AE_METHODS.APPLY_EFFECT, { action: "disable" }],
      [AE_METHODS.APPLY_EFFECT, { action: "remove" }],
      [AE_METHODS.APPLY_EFFECT, { action: "$s1.op" }],
      [
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [
            { method: AE_METHODS.MODIFY_LAYER, params: { layerIndex: "$s1.id", action: "update" } },
          ],
        },
      ],
      [
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: AE_METHODS.MODIFY_LAYER, params: { action: "delete" } }],
        },
      ],
      [
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: AE_METHODS.MODIFY_LAYER, params: { action: "$s1.action" } }],
        },
      ],
      [
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: AE_METHODS.APPLY_EFFECT, params: { action: "$s1.op" } }],
        },
      ],
      [
        AE_METHODS.BATCH_EXECUTE,
        {
          steps: [{ method: AE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
        },
      ],
    ];

    for (const [method, params] of matrix) {
      expect(
        resolveAeToolTier(method as never, params),
        `Tier mismatch for ${method} (${JSON.stringify(params)})`,
      ).toBe(resolveAeMethodTier(method, params));
    }

    expect(resolveAeToolTier(AE_METHODS.GET_LIVE_CONTEXT)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.GET_LIVE_CONTEXT)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.CAPTURE_CLIP)).toBe("read");
    expect(resolveAeMethodTier(AE_METHODS.CAPTURE_CLIP)).toBe("read");
  });
});
