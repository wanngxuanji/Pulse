import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  AE_METHODS,
  PULSE_EVENTS,
  PulseError,
  type PermissionTier,
  type RpcNotification,
} from "@pulse/protocol";
import { writeVisionHandoffFile, type PulseAgentClient } from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../src/cli.js";
import {
  AE_LIVE_CONTEXT_RESOURCE_URI,
  createAeMcpServer,
  createPulseAgentInvoker,
  resolveAeToolTier,
  type AeRpcInvoker,
} from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, "..", "src");

const EXPECTED_TOOL_NAMES = [
  "ae_health_check",
  "ae_get_project_state",
  "ae_list_effects",
  "ae_get_comp_detail",
  "ae_get_layer_properties",
  "ae_get_live_context",
  "ae_get_edit_context",
  "ae_capture_frame",
  "ae_capture_clip",
  "ae_create_comp",
  "ae_add_layer",
  "ae_apply_effect",
  "ae_set_property",
  "ae_undo_last",
  "ae_modify_layer",
  "ae_precompose",
  "ae_style_text",
  "ae_text_animate",
  "ae_mask_and_matte",
  "ae_batch_execute",
  "ae_render_overlay",
  "ae_essential_graphics",
  "ae_layout",
  "ae_shape_ops",
  "ae_scene_3d",
  "ae_list_fonts",
  "ae_sample_comp",
  "ae_extract_project_style",
] as const;

type ToolResultContent = Array<
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown }
>;

interface TestHarness {
  client: Client;
  invoker: AeRpcInvoker;
  invokeMock: ReturnType<typeof vi.fn>;
  emitNotification: (notification: RpcNotification) => void;
  close: () => Promise<void>;
}

const activeHarnesses: TestHarness[] = [];

async function createHarness(
  handler?: (
    method: string,
    params: unknown,
    opts: { tier: PermissionTier; timeoutMs?: number },
  ) => Promise<unknown>,
  serverOptions?: { visionHandoffDir?: string },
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
  const invoker: AeRpcInvoker = {
    invoke: invokeMock as AeRpcInvoker["invoke"],
    onNotification(listener) {
      notificationListeners.add(listener);
      return () => {
        notificationListeners.delete(listener);
      };
    },
  };

  const server = createAeMcpServer({
    invoker,
    ...(serverOptions?.visionHandoffDir !== undefined
      ? { visionHandoffDir: serverOptions.visionHandoffDir }
      : {}),
  });
  const client = new Client({ name: "test-mcp-client", version: "0.1.0" });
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

describe("@pulse/ae-mcp tools", () => {
  it("lists all 28 exact AE tools with descriptions and JSON schemas", async () => {
    const { client } = await createHarness();
    const { tools } = await client.listTools();

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOL_NAMES].sort());
    expect(tools).toHaveLength(28);

    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description?.trim().length).toBeGreaterThan(10);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
    }

    const applyEffect = tools.find((t) => t.name === "ae_apply_effect");
    expect(Object.keys(applyEffect?.inputSchema.properties ?? {}).sort()).toEqual([
      "action",
      "compId",
      "compName",
      "displayName",
      "effectIndex",
      "layerIndex",
      "layerName",
      "matchName",
      "params",
      "presetPath",
    ]);

    const setProperty = tools.find((t) => t.name === "ae_set_property");
    expect(Object.keys(setProperty?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "expression",
      "interp",
      "keyframes",
      "layerIndex",
      "layerName",
      "propertyPath",
      "replaceKeyframes",
      "springConfig",
      "value",
    ]);
    expect(setProperty?.description).toContain("replaceKeyframes");

    const addLayer = tools.find((t) => t.name === "ae_add_layer");
    expect(Object.keys(addLayer?.inputSchema.properties ?? {}).sort()).toEqual([
      "anchorPoint",
      "boxSize",
      "color",
      "compId",
      "compName",
      "duration",
      "focalLength",
      "footagePath",
      "inPoint",
      "kind",
      "lightType",
      "name",
      "outPoint",
      "position",
      "shapeSpec",
      "sourceCompId",
      "text",
      "textStyle",
      "threeD",
    ]);

    const captureFrame = tools.find((t) => t.name === "ae_capture_frame");
    expect(captureFrame?.description).toContain("PNG");
    const captureProps = captureFrame?.inputSchema.properties as Record<
      string,
      { enum?: string[]; default?: unknown }
    >;
    expect(captureProps).toBeDefined();
    expect(captureProps.quality).toBeUndefined();
    expect(captureProps.transferMode).toBeUndefined();
    expect(captureProps.format?.enum).toEqual(["png"]);
    expect(captureProps.format?.default).toBe("png");
    expect(captureProps.times).toBeDefined();
    expect(captureProps.columns).toBeDefined();

    const modifyLayer = tools.find((t) => t.name === "ae_modify_layer");
    expect(Object.keys(modifyLayer?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["action", "blendMode", "motionBlur", "threeD", "compMotionBlur"]),
    );

    const precompose = tools.find((t) => t.name === "ae_precompose");
    expect(Object.keys(precompose?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "layerIndices",
      "moveAllAttributes",
      "name",
    ]);

    const styleText = tools.find((t) => t.name === "ae_style_text");
    expect(Object.keys(styleText?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining([
        "text",
        "font",
        "fontSize",
        "fillColor",
        "tracking",
        "justification",
        "characterRanges",
      ]),
    );

    const textAnimate = tools.find((t) => t.name === "ae_text_animate");
    expect(Object.keys(textAnimate?.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["preset", "basedOn", "selectorMode", "clipToBoundsMask"]),
    );

    const maskAndMatte = tools.find((t) => t.name === "ae_mask_and_matte");
    expect(Object.keys(maskAndMatte?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "layerIndex",
      "layerName",
      "mask",
      "trackMatte",
    ]);

    const batchExecute = tools.find((t) => t.name === "ae_batch_execute");
    expect(Object.keys(batchExecute?.inputSchema.properties ?? {}).sort()).toEqual([
      "reviewCompId",
      "reviewCompName",
      "reviewMotion",
      "steps",
      "stopOnError",
      "undoGroupName",
    ]);

    const extractStyle = tools.find((t) => t.name === "ae_extract_project_style");
    expect(extractStyle?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(extractStyle?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "inspectLayerProperties",
      "layerLimit",
      "maxDepth",
      "maxInspectedLayers",
    ]);

    const liveContext = tools.find((t) => t.name === "ae_get_live_context");
    expect(liveContext?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(liveContext?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
    ]);

    const editContext = tools.find((t) => t.name === "ae_get_edit_context");
    expect(editContext?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(editContext?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "includeLayerProperties",
      "maxLayers",
      "maxSelectedInspect",
    ]);

    const captureClip = tools.find((t) => t.name === "ae_capture_clip");
    expect(captureClip?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(captureClip?.inputSchema.properties ?? {}).sort()).toEqual([
      "allowFilmstripFallback",
      "compId",
      "compName",
      "durationSec",
      "endSec",
      "filmstripCount",
      "includeFilmstrip",
      "outputPath",
      "preferSoftwareFallback",
      "startSec",
    ]);

    const renderOverlay = tools.find((t) => t.name === "ae_render_overlay");
    expect(renderOverlay?.annotations?.readOnlyHint).toBe(false);
    expect(renderOverlay?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(renderOverlay?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "endSec",
      "essentialProperties",
      "format",
      "outputDir",
      "outputModuleTemplate",
      "outputPath",
      "overwrite",
      "posterTimeSec",
      "preferSoftwareFallback",
      "startSec",
      "templateName",
      "verifyAlpha",
    ]);

    const essentialGraphics = tools.find((t) => t.name === "ae_essential_graphics");
    expect(essentialGraphics?.annotations?.readOnlyHint).toBe(false);
    expect(essentialGraphics?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(essentialGraphics?.inputSchema.properties ?? {}).sort()).toEqual([
      "action",
      "compId",
      "compName",
      "controllerIndex",
      "newName",
      "properties",
      "templateName",
    ]);

    const layoutTool = tools.find((t) => t.name === "ae_layout");
    expect(layoutTool?.annotations?.readOnlyHint).toBe(false);
    expect(layoutTool?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(layoutTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "action",
      "align",
      "anchorPin",
      "anchorPoint",
      "anchorPreset",
      "axis",
      "compId",
      "compName",
      "height",
      "includeExtents",
      "layerIndex",
      "layerIndices",
      "layerName",
      "marginPx",
      "mode",
      "preserveVisualPosition",
      "reference",
      "scaleLayers",
      "spacingPx",
      "time",
      "width",
    ]);

    const shapeOpsTool = tools.find((t) => t.name === "ae_shape_ops");
    expect(shapeOpsTool?.annotations?.readOnlyHint).toBe(false);
    expect(shapeOpsTool?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(shapeOpsTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "action",
      "compId",
      "compName",
      "createLayer",
      "groupIndex",
      "groupName",
      "groups",
      "layerIndex",
      "layerName",
      "layerStyle",
      "newLayerName",
      "operators",
      "originCompTopLeft",
      "rawMatchName",
      "stroke",
      "styleParams",
    ]);

    const scene3dTool = tools.find((t) => t.name === "ae_scene_3d");
    expect(scene3dTool?.annotations?.readOnlyHint).toBe(false);
    expect(scene3dTool?.annotations?.destructiveHint).toBe(false);
    expect(Object.keys(scene3dTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "action",
      "aperture",
      "blurLevel",
      "cameraType",
      "castsShadows",
      "color",
      "compId",
      "compName",
      "coneAngle",
      "coneFeather",
      "createLayer",
      "depthOfField",
      "distance",
      "duration",
      "ease",
      "falloff",
      "falloffDistance",
      "filmSizeMm",
      "focalLength",
      "focusDistance",
      "focusOnLayerIndex",
      "focusOnLayerName",
      "fovDegrees",
      "fromFocusDistance",
      "fromLayerIndex",
      "fromLayerName",
      "handheld",
      "intensity",
      "layerIndex",
      "layerName",
      "lightType",
      "lockPointOfInterest",
      "lookAtLayerIndex",
      "lookAtLayerName",
      "moveType",
      "newLayerName",
      "orbitCenter",
      "pitchDegrees",
      "pointOfInterest",
      "position",
      "radius",
      "renderer",
      "shadowDarkness",
      "shadowDiffusion",
      "startTime",
      "toFocusDistance",
      "toLayerIndex",
      "toLayerName",
      "waypoints",
      "yawDegrees",
      "zoom",
    ]);
  });

  it("dispatches ae_list_effects with tier read and returns parsed JSON text", async () => {
    const payload = {
      effects: [
        {
          displayName: "Gaussian Blur",
          matchName: "ADBE Gaussian Blur 2",
          category: "Blur & Sharpen",
          version: "1.0",
          isThirdParty: false,
        },
      ],
      totalCount: 1,
    };

    const { client, invokeMock } = await createHarness(async () => payload);
    const result = await client.callTool({
      name: "ae_list_effects",
      arguments: { includeBuiltIn: true, search: "blur" },
    });

    expect(result.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.LIST_EFFECTS,
      { includeBuiltIn: true, search: "blur" },
      { tier: "read", timeoutMs: 30_000 },
    );

    const parsed = JSON.parse(getTextBlock(result.content as ToolResultContent));
    expect(parsed).toEqual(payload);
  });

  it("dispatches all remaining read tools with tier read", async () => {
    const responses = new Map<string, unknown>([
      [
        AE_METHODS.HEALTH_CHECK,
        {
          ok: true,
          appVersion: "25.1.0",
          scriptingWriteFilesEnabled: true,
          hasActiveProject: true,
          activeCompName: "Main",
        },
      ],
      [
        AE_METHODS.GET_PROJECT_STATE,
        {
          projectName: "demo.aep",
          projectPath: "C:\\demo.aep",
          numItems: 1,
          activeComp: null,
          comps: [],
        },
      ],
      [
        AE_METHODS.GET_COMP_DETAIL,
        {
          comp: {
            id: 1,
            name: "Main",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 0,
          },
          layers: [],
          totalLayers: 0,
          nextOffset: null,
        },
      ],
      [
        AE_METHODS.GET_LAYER_PROPERTIES,
        {
          compName: "Main",
          layerIndex: 1,
          layerName: "Title",
          properties: [],
        },
      ],
    ]);

    const { client, invokeMock } = await createHarness(async (method) => responses.get(method));

    const health = await client.callTool({ name: "ae_health_check", arguments: {} });
    expect(health.isError).toBeFalsy();
    expect(JSON.parse(getTextBlock(health.content as ToolResultContent))).toEqual(
      responses.get(AE_METHODS.HEALTH_CHECK),
    );

    const project = await client.callTool({ name: "ae_get_project_state", arguments: {} });
    expect(project.isError).toBeFalsy();
    expect(JSON.parse(getTextBlock(project.content as ToolResultContent))).toEqual(
      responses.get(AE_METHODS.GET_PROJECT_STATE),
    );

    const comp = await client.callTool({
      name: "ae_get_comp_detail",
      arguments: { compName: "Main", offset: 0, limit: 25 },
    });
    expect(comp.isError).toBeFalsy();
    expect(JSON.parse(getTextBlock(comp.content as ToolResultContent))).toEqual(
      responses.get(AE_METHODS.GET_COMP_DETAIL),
    );

    const props = await client.callTool({
      name: "ae_get_layer_properties",
      arguments: { compName: "Main", layerIndex: 1, maxDepth: 3 },
    });
    expect(props.isError).toBeFalsy();
    expect(JSON.parse(getTextBlock(props.content as ToolResultContent))).toEqual(
      responses.get(AE_METHODS.GET_LAYER_PROPERTIES),
    );

    expect(invokeMock).toHaveBeenNthCalledWith(
      1,
      AE_METHODS.HEALTH_CHECK,
      {},
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      AE_METHODS.GET_PROJECT_STATE,
      {},
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      AE_METHODS.GET_COMP_DETAIL,
      { compName: "Main", offset: 0, limit: 25 },
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      4,
      AE_METHODS.GET_LAYER_PROPERTIES,
      {
        compName: "Main",
        layerIndex: 1,
        maxDepth: 3,
        includeVectorMaterials: false,
        includeKeyframes: false,
        includeShapePaths: false,
        nonDefaultOnly: false,
        maxKeyframesPerProperty: 50,
      },
      { tier: "read", timeoutMs: 30_000 },
    );
  });

  it("dispatches mutate tools with exact ae.* methods and tier mutate", async () => {
    const responses = new Map<string, unknown>([
      [
        AE_METHODS.CREATE_COMP,
        {
          comp: {
            id: 2,
            name: "Intro",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 5,
            numLayers: 0,
          },
        },
      ],
      [
        AE_METHODS.ADD_LAYER,
        {
          compName: "Intro",
          layer: {
            index: 1,
            name: "Headline",
            layerType: "TextLayer",
            enabled: true,
            inPoint: 0,
            outPoint: 5,
            startTime: 0,
            parentIndex: null,
            effectMatchNames: [],
          },
        },
      ],
      [
        AE_METHODS.APPLY_EFFECT,
        {
          compName: "Intro",
          layerIndex: 1,
          effectName: "Glow",
          effectMatchName: "ADBE Glo2",
          effectIndex: 1,
        },
      ],
      [
        AE_METHODS.SET_PROPERTY,
        {
          compName: "Intro",
          layerIndex: 1,
          propertyPath: ["Transform", "Opacity"],
          applied: {
            valueSet: true,
            keyframesSet: 0,
            expressionSet: false,
          },
        },
      ],
      [AE_METHODS.UNDO_LAST, { undone: true, message: "Undid Set Property" }],
    ]);

    const { client, invokeMock } = await createHarness(async (method) => responses.get(method));

    const r1 = await client.callTool({
      name: "ae_create_comp",
      arguments: { name: "Intro", duration: 5 },
    });
    expect(r1.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.CREATE_COMP,
      {
        name: "Intro",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 5,
        pixelAspect: 1,
        openInViewer: true,
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    const r2 = await client.callTool({
      name: "ae_add_layer",
      arguments: { compName: "Intro", kind: "text", name: "Headline", text: "Hello Pulse" },
    });
    expect(r2.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.ADD_LAYER,
      { compName: "Intro", kind: "text", name: "Headline", text: "Hello Pulse" },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    const r3 = await client.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Intro", layerIndex: 1, matchName: "ADBE Glo2" },
    });
    expect(r3.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.APPLY_EFFECT,
      { action: "add", compName: "Intro", layerIndex: 1, matchName: "ADBE Glo2" },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    const r4 = await client.callTool({
      name: "ae_set_property",
      arguments: {
        compName: "Intro",
        layerIndex: 1,
        propertyPath: ["Transform", "Opacity"],
        value: 80,
      },
    });
    expect(r4.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.SET_PROPERTY,
      {
        compName: "Intro",
        layerIndex: 1,
        propertyPath: ["Transform", "Opacity"],
        value: 80,
        replaceKeyframes: false,
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    const r5 = await client.callTool({ name: "ae_undo_last", arguments: {} });
    expect(r5.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.UNDO_LAST,
      {},
      { tier: "mutate", timeoutMs: 75_000 },
    );
  });

  it("returns both native MCP image block and metadata text block for ae_capture_frame", async () => {
    const fakeBase64 = Buffer.from("fake-png-bytes").toString("base64");
    const captureResult = {
      mimeType: "image/png" as const,
      base64: fakeBase64,
      width: 960,
      height: 540,
      time: 2.5,
      compName: "Main Comp",
      byteLength: 14,
    };

    const { client, invokeMock } = await createHarness(async () => captureResult);
    const result = await client.callTool({
      name: "ae_capture_frame",
      arguments: { compName: "Main Comp", time: 2.5, scale: 0.5, format: "png" },
    });

    expect(result.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.CAPTURE_FRAME,
      {
        compName: "Main Comp",
        time: 2.5,
        scale: 0.5,
        format: "png",
        transferMode: "file",
      },
      { tier: "read", timeoutMs: 45_000 },
    );

    const badFormat = await client.callTool({
      name: "ae_capture_frame",
      arguments: { compName: "Main Comp", format: "jpeg" },
    });
    expect(badFormat.isError).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    const content = result.content as ToolResultContent;
    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toEqual({
      type: "image",
      data: fakeBase64,
      mimeType: "image/png",
    });

    const meta = JSON.parse(getTextBlock(content)) as Record<string, unknown>;
    expect(meta).toEqual({
      compName: "Main Comp",
      time: 2.5,
      width: 960,
      height: 540,
      mimeType: "image/png",
      byteLength: 14,
    });
    expect(meta).not.toHaveProperty("base64");
    expect(meta).not.toHaveProperty("framePath");
    expect(meta).not.toHaveProperty("sha256");
  });

  it("consumes file-backed loopback vision handoff for ae_capture_frame, unlinks temp file, omits framePath/sha256/base64 from JSON, and rejects tampered SHA-256", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pulse-ae-mcp-handoff-"));
    const handoffDir = path.join(tempRoot, "handoff");

    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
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
            width: 960,
            height: 540,
            time: 1.25,
            times: [1.25, 2.5],
            isContactSheet: true,
            compName: "Handoff Comp",
            byteLength: handoff.byteLength,
          };
        },
        { visionHandoffDir: handoffDir },
      );

      // 1. Valid file handoff
      const okRes = await client.callTool({
        name: "ae_capture_frame",
        arguments: { compName: "Handoff Comp", times: [1.25, 2.5], columns: 2, scale: 0.5 },
      });
      expect(okRes.isError).toBeFalsy();
      expect(invokeMock).toHaveBeenCalledWith(
        AE_METHODS.CAPTURE_FRAME,
        {
          compName: "Handoff Comp",
          times: [1.25, 2.5],
          columns: 2,
          scale: 0.5,
          format: "png",
          transferMode: "file",
        },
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
        compName: "Handoff Comp",
        time: 1.25,
        times: [1.25, 2.5],
        isContactSheet: true,
        width: 960,
        height: 540,
        mimeType: "image/png",
        byteLength: pngBytes.byteLength,
      });
      expect(meta).not.toHaveProperty("base64");
      expect(meta).not.toHaveProperty("framePath");
      expect(meta).not.toHaveProperty("sha256");

      // Temp handoff file must be deleted after consumption
      await expect(fs.stat(createdFramePath)).rejects.toThrow();

      // 2. Tampered SHA-256 rejected with ERR_AUTH_INVALID and temp file cleaned up
      tamperDigest = true;
      const badRes = await client.callTool({
        name: "ae_capture_frame",
        arguments: { compName: "Handoff Comp", time: 1.25 },
      });
      expect(badRes.isError).toBe(true);
      expect(getTextBlock(badRes.content as ToolResultContent)).toContain("ERR_AUTH_INVALID");
      await expect(fs.stat(createdFramePath)).rejects.toThrow();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("returns contact-sheet image block and metadata including isContactSheet and times for ae_capture_frame", async () => {
    const fakeSheetBase64 = Buffer.from("fake-contact-sheet-png").toString("base64");
    const sheetResult = {
      mimeType: "image/png" as const,
      base64: fakeSheetBase64,
      width: 966,
      height: 274,
      time: 0,
      times: [0, 1, 2],
      isContactSheet: true,
      compName: "Hero Motion",
      byteLength: 22,
    };

    const { client, invokeMock } = await createHarness(async () => sheetResult);
    const result = await client.callTool({
      name: "ae_capture_frame",
      arguments: { compName: "Hero Motion", times: [0, 1, 2], columns: 3, scale: 0.5 },
    });

    expect(result.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.CAPTURE_FRAME,
      {
        compName: "Hero Motion",
        times: [0, 1, 2],
        columns: 3,
        scale: 0.5,
        format: "png",
        transferMode: "file",
      },
      { tier: "read", timeoutMs: 45_000 },
    );

    const content = result.content as ToolResultContent;
    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toEqual({
      type: "image",
      data: fakeSheetBase64,
      mimeType: "image/png",
    });

    const meta = JSON.parse(getTextBlock(content)) as Record<string, unknown>;
    expect(meta).toEqual({
      compName: "Hero Motion",
      time: 0,
      times: [0, 1, 2],
      isContactSheet: true,
      width: 966,
      height: 274,
      mimeType: "image/png",
      byteLength: 22,
    });
  });

  it("resolves fail-closed permission tiers matching AeCepHostAdapter (including $stepId indirection)", () => {
    // Read methods
    expect(resolveAeToolTier(AE_METHODS.HEALTH_CHECK)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.GET_PROJECT_STATE)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.LIST_EFFECTS)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.GET_COMP_DETAIL)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.GET_LAYER_PROPERTIES)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.GET_LIVE_CONTEXT)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.GET_EDIT_CONTEXT)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.CAPTURE_FRAME)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.CAPTURE_CLIP)).toBe("read");

    // Standard mutate methods
    expect(resolveAeToolTier(AE_METHODS.CREATE_COMP)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.ADD_LAYER)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.SET_PROPERTY)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.UNDO_LAST)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.PRECOMPOSE)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.STYLE_TEXT)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.TEXT_ANIMATE)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.MASK_AND_MATTE)).toBe("mutate");

    // ae.modify_layer fail-closed rules
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { layerIndex: 1 })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { action: "update", delete: false })).toBe(
      "mutate",
    );
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { action: "reorder" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { action: "duplicate" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { action: "delete" })).toBe("destructive");
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { delete: true })).toBe("destructive");
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { action: "$s1.action" })).toBe(
      "destructive",
    );
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { delete: "$s1.flag" })).toBe("destructive");
    expect(resolveAeToolTier(AE_METHODS.MODIFY_LAYER, { action: "purge" })).toBe("destructive");

    // ae.apply_effect fail-closed rules
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { matchName: "S_Glow" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "add" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "set" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "enable" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "disable" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "remove" })).toBe("destructive");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "$s1.op" })).toBe("destructive");
    expect(resolveAeToolTier(AE_METHODS.APPLY_EFFECT, { action: "unknown" })).toBe("destructive");

    // ae.batch_execute fail-closed rules (including $stepId indirection & nested batch)
    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [
          {
            id: "s1",
            method: AE_METHODS.ADD_LAYER,
            params: { kind: "text", name: "Title", text: "Hi" },
          },
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: "$s1.layer.index", action: "update", motionBlur: true },
          },
        ],
      }),
    ).toBe("mutate");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.MODIFY_LAYER, params: { layerIndex: 1, action: "delete" } }],
      }),
    ).toBe("destructive");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [
          { method: AE_METHODS.MODIFY_LAYER, params: { layerIndex: 1, action: "$s1.action" } },
        ],
      }),
    ).toBe("destructive");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: 1, action: "$steps[0].layer.name" },
          },
        ],
      }),
    ).toBe("destructive");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.MODIFY_LAYER, params: { layerIndex: 1, delete: "$s1.flag" } }],
      }),
    ).toBe("destructive");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.APPLY_EFFECT, params: { layerIndex: 1, action: "remove" } }],
      }),
    ).toBe("destructive");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [
          { method: AE_METHODS.APPLY_EFFECT, params: { layerIndex: 1, action: "$s1.effectOp" } },
        ],
      }),
    ).toBe("destructive");

    expect(
      resolveAeToolTier(AE_METHODS.BATCH_EXECUTE, {
        steps: [{ method: AE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
      }),
    ).toBe("destructive");

    // Unknown method defaults conservatively to mutate
    expect(resolveAeToolTier("ae.future_unknown" as never)).toBe("mutate");
  });

  it("dispatches all 6 M3 Pro Motion tools and destructive action tiers accurately", async () => {
    const { client, invokeMock } = await createHarness(async (method, params) => {
      switch (method) {
        case AE_METHODS.MODIFY_LAYER: {
          const action = (params as { action?: string }).action ?? "update";
          if (action === "delete") {
            return {
              compName: "Intro",
              action: "delete",
              layer: null,
              deletedLayerIndex: 2,
              updatedFields: [],
            };
          }
          return {
            compName: "Intro",
            action,
            layer: {
              index: 1,
              name: "Title",
              layerType: "TextLayer",
              enabled: true,
              inPoint: 0,
              outPoint: 5,
              startTime: 0,
              parentIndex: null,
              effectMatchNames: [],
            },
            updatedFields: ["motionBlur"],
          };
        }
        case AE_METHODS.PRECOMPOSE:
          return {
            parentCompName: "Intro",
            precomp: {
              id: 3,
              name: "Title Precomp",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 5,
              numLayers: 2,
            },
            precompLayer: {
              index: 1,
              name: "Title Precomp",
              layerType: "AVLayer",
              enabled: true,
              inPoint: 0,
              outPoint: 5,
              startTime: 0,
              parentIndex: null,
              effectMatchNames: [],
            },
            movedLayerCount: 2,
          };
        case AE_METHODS.STYLE_TEXT:
          return {
            compName: "Intro",
            layerIndex: 1,
            layerName: "Title",
            appliedProperties: ["font", "fontSize", "fillColor"],
            font: "Inter-Bold",
            fontSize: 96,
          };
        case AE_METHODS.TEXT_ANIMATE:
          return {
            compName: "Intro",
            layerIndex: 1,
            layerName: "Title",
            animatorName: "Fade Up",
            preset: "fade_up",
            basedOn: "words",
            clipMaskAdded: true,
          };
        case AE_METHODS.MASK_AND_MATTE:
          return {
            compName: "Intro",
            layerIndex: 1,
            layerName: "Title",
            maskIndex: 1,
            maskName: "Reveal Mask",
            trackMatteType: "alpha",
            matteLayerIndex: 2,
          };
        case AE_METHODS.APPLY_EFFECT:
          return {
            compName: "Intro",
            layerIndex: 1,
            effectName: "Glow",
            effectMatchName: "ADBE Glo2",
            effectIndex: 1,
            action: (params as { action?: string }).action,
            removed: (params as { action?: string }).action === "remove",
          };
        case AE_METHODS.BATCH_EXECUTE:
          return {
            ok: true,
            undoGroupName: "Pulse: M3 Batch",
            totalSteps: 1,
            completedSteps: 1,
            failedStepIndex: null,
            receipts: [{ index: 0, method: AE_METHODS.STYLE_TEXT, ok: true }],
            reviewFindings: [],
          };
        default:
          return {};
      }
    });

    // ae_modify_layer (mutate)
    const modUpdate = await client.callTool({
      name: "ae_modify_layer",
      arguments: { compName: "Intro", layerIndex: 1, motionBlur: true },
    });
    expect(modUpdate.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.MODIFY_LAYER,
      { compName: "Intro", layerIndex: 1, action: "update", motionBlur: true },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // ae_modify_layer (delete -> destructive)
    const modDelete = await client.callTool({
      name: "ae_modify_layer",
      arguments: { compName: "Intro", layerIndex: 2, action: "delete" },
    });
    expect(modDelete.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.MODIFY_LAYER,
      { compName: "Intro", layerIndex: 2, action: "delete" },
      { tier: "destructive", timeoutMs: 75_000 },
    );

    // ae_apply_effect (remove -> destructive)
    const fxRemove = await client.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Intro", layerIndex: 1, action: "remove", effectIndex: 1 },
    });
    expect(fxRemove.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.APPLY_EFFECT,
      { compName: "Intro", layerIndex: 1, action: "remove", effectIndex: 1 },
      { tier: "destructive", timeoutMs: 75_000 },
    );

    // ae_precompose
    const precomp = await client.callTool({
      name: "ae_precompose",
      arguments: { compName: "Intro", layerIndices: [1, 2], name: "Title Precomp" },
    });
    expect(precomp.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.PRECOMPOSE,
      {
        compName: "Intro",
        layerIndices: [1, 2],
        name: "Title Precomp",
        moveAllAttributes: true,
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // ae_style_text
    const style = await client.callTool({
      name: "ae_style_text",
      arguments: {
        compName: "Intro",
        layerIndex: 1,
        font: "Inter-Bold",
        fontSize: 96,
        fillColor: [1, 1, 1],
      },
    });
    expect(style.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.STYLE_TEXT,
      {
        compName: "Intro",
        layerIndex: 1,
        font: "Inter-Bold",
        fontSize: 96,
        fillColor: [1, 1, 1],
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // ae_text_animate
    const anim = await client.callTool({
      name: "ae_text_animate",
      arguments: {
        compName: "Intro",
        layerIndex: 1,
        preset: "fade_up",
        basedOn: "words",
        clipToBoundsMask: true,
      },
    });
    expect(anim.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.TEXT_ANIMATE,
      {
        compName: "Intro",
        layerIndex: 1,
        preset: "fade_up",
        basedOn: "words",
        selectorMode: "range",
        startTime: 0,
        duration: 0.6,
        clipToBoundsMask: true,
        units: "percentage",
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // ae_mask_and_matte
    const mask = await client.callTool({
      name: "ae_mask_and_matte",
      arguments: {
        compName: "Intro",
        layerIndex: 1,
        mask: {
          name: "Reveal Mask",
          shape: { type: "rect", left: 0, top: 0, width: 800, height: 200 },
        },
        trackMatte: { type: "alpha", matteLayerIndex: 2 },
      },
    });
    expect(mask.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.MASK_AND_MATTE,
      expect.objectContaining({
        compName: "Intro",
        layerIndex: 1,
        trackMatte: { type: "alpha", matteLayerIndex: 2 },
      }),
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // ae_batch_execute (benign -> mutate, 75s timeout)
    const benignBatch = await client.callTool({
      name: "ae_batch_execute",
      arguments: {
        undoGroupName: "Pulse: M3 Batch",
        steps: [
          {
            id: "st1",
            method: AE_METHODS.STYLE_TEXT,
            params: { layerIndex: 1, fontSize: 96 },
          },
        ],
      },
    });
    expect(benignBatch.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.BATCH_EXECUTE,
      expect.objectContaining({
        undoGroupName: "Pulse: M3 Batch",
        stopOnError: true,
        reviewMotion: false,
      }),
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // ae_batch_execute ($stepId indirection on action -> destructive, 75s timeout)
    const indirectBatch = await client.callTool({
      name: "ae_batch_execute",
      arguments: {
        undoGroupName: "Pulse: M3 Batch",
        steps: [
          {
            method: AE_METHODS.MODIFY_LAYER,
            params: { layerIndex: 1, action: "$s1.op" },
          },
        ],
      },
    });
    expect(indirectBatch.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.BATCH_EXECUTE,
      expect.objectContaining({ undoGroupName: "Pulse: M3 Batch" }),
      { tier: "destructive", timeoutMs: 75_000 },
    );
  });

  it("rejects refined mutate params without invoking the host", async () => {
    const { client, invokeMock } = await createHarness();

    const badEffect = await client.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Intro", layerIndex: 1 },
    });
    expect(badEffect.isError).toBe(true);

    const badProp = await client.callTool({
      name: "ae_set_property",
      arguments: { compName: "Intro", layerIndex: 1, propertyPath: ["Transform", "Opacity"] },
    });
    expect(badProp.isError).toBe(true);

    const badStyle = await client.callTool({
      name: "ae_style_text",
      arguments: { compName: "Intro", layerIndex: 1 },
    });
    expect(badStyle.isError).toBe(true);

    const badMask = await client.callTool({
      name: "ae_mask_and_matte",
      arguments: { compName: "Intro", layerIndex: 1 },
    });
    expect(badMask.isError).toBe(true);

    const badReorder = await client.callTool({
      name: "ae_modify_layer",
      arguments: { compName: "Intro", layerIndex: 1, action: "reorder" },
    });
    expect(badReorder.isError).toBe(true);

    const nestedBatch = await client.callTool({
      name: "ae_batch_execute",
      arguments: {
        steps: [{ method: AE_METHODS.BATCH_EXECUTE, params: { steps: [] } }],
      },
    });
    expect(nestedBatch.isError).toBe(true);

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("maps ERR_HOST_UNREACHABLE to an actionable After Effects hint", async () => {
    const { client } = await createHarness(async () => {
      throw new PulseError("ERR_HOST_UNREACHABLE", "Unable to reach after-effects host");
    });

    const result = await client.callTool({ name: "ae_health_check", arguments: {} });
    expect(result.isError).toBe(true);
    const text = getTextBlock(result.content as ToolResultContent);
    expect(text).toContain("ERR_HOST_UNREACHABLE");
    expect(text).toContain("Window > Extensions > Pulse");
  });

  it("maps ERR_AUTH_REVOKED to an actionable re-pair hint", async () => {
    const { client } = await createHarness(async () => {
      throw new PulseError("ERR_AUTH_REVOKED", "Agent credential is missing or revoked");
    });

    const result = await client.callTool({ name: "ae_get_project_state", arguments: {} });
    expect(result.isError).toBe(true);
    const text = getTextBlock(result.content as ToolResultContent);
    expect(text).toContain("ERR_AUTH_REVOKED");
    expect(text.toLowerCase()).toContain("re-pair");
  });

  it("preserves ERR_PERMISSION_DENIED and ERR_APPROVAL_TIMEOUT codes", async () => {
    const denied = await createHarness(async () => {
      throw new PulseError("ERR_PERMISSION_DENIED", "User rejected action");
    });
    const r1 = await denied.client.callTool({
      name: "ae_create_comp",
      arguments: { name: "Blocked" },
    });
    expect(r1.isError).toBe(true);
    expect(getTextBlock(r1.content as ToolResultContent)).toContain("ERR_PERMISSION_DENIED");

    const timedOut = await createHarness(async () => {
      throw new PulseError("ERR_APPROVAL_TIMEOUT", "Approval prompt timed out");
    });
    const r2 = await timedOut.client.callTool({
      name: "ae_undo_last",
      arguments: {},
    });
    expect(r2.isError).toBe(true);
    expect(getTextBlock(r2.content as ToolResultContent)).toContain("ERR_APPROVAL_TIMEOUT");
  });

  it("lazily connects and retries once on ERR_HOST_UNREACHABLE for read requests", async () => {
    const connect = vi.fn(async () => {});
    const request = vi
      .fn()
      .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "Socket closed"))
      .mockResolvedValueOnce({ ok: true });

    const invoker = createPulseAgentInvoker({
      client: { connect, request } as unknown as PulseAgentClient,
    });

    const res = await invoker.invoke(AE_METHODS.HEALTH_CHECK, {}, { tier: "read" });
    expect(res).toEqual({ ok: true });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(["mutate", "destructive"] as const)(
    "does NOT retry %s requests on mid-flight ERR_HOST_UNREACHABLE, but marks disconnected",
    async (tier) => {
      const connect = vi.fn(async () => {});
      const request = vi
        .fn()
        .mockRejectedValueOnce(new PulseError("ERR_HOST_UNREACHABLE", "Socket dropped mid-flight"))
        .mockResolvedValueOnce({ comp: { id: 1 } });

      const invoker = createPulseAgentInvoker({
        client: { connect, request } as unknown as PulseAgentClient,
      });

      await expect(
        invoker.invoke(AE_METHODS.CREATE_COMP, { name: "Once" }, { tier }),
      ).rejects.toMatchObject({ code: "ERR_HOST_UNREACHABLE" });

      expect(connect).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);

      // Subsequent call reconnects cleanly because the failed request invalidated the connection.
      const next = await invoker.invoke(AE_METHODS.CREATE_COMP, { name: "Next" }, { tier });
      expect(next).toEqual({ comp: { id: 1 } });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("uses connection generations so stale concurrent failures do not trigger redundant reconnects", async () => {
    const connect = vi.fn(async () => {});
    let rejectFirstRead!: (err: PulseError) => void;
    let rejectSecondRead!: (err: PulseError) => void;
    let resolveBothStarted!: () => void;
    let startedCount = 0;
    const bothStarted = new Promise<void>((resolve) => {
      resolveBothStarted = resolve;
    });
    const markStarted = () => {
      startedCount += 1;
      if (startedCount === 2) {
        resolveBothStarted();
      }
    };

    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirstRead = reject;
            markStarted();
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecondRead = reject;
            markStarted();
          }),
      )
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({ ok: 2 });

    const invoker = createPulseAgentInvoker({
      client: { connect, request } as unknown as PulseAgentClient,
    });

    const p1 = invoker.invoke(AE_METHODS.HEALTH_CHECK, {}, { tier: "read" });
    const p2 = invoker.invoke(AE_METHODS.GET_PROJECT_STATE, {}, { tier: "read" });
    await bothStarted;

    // First failure reconnects from gen 1 -> gen 2 and resolves.
    rejectFirstRead(new PulseError("ERR_HOST_UNREACHABLE", "drop 1"));
    expect(await p1).toEqual({ ok: 1 });
    expect(connect).toHaveBeenCalledTimes(2);

    // Second failure is stale (gen 1 !== gen 2): retries on gen 2 without a 3rd connect().
    rejectSecondRead(new PulseError("ERR_HOST_UNREACHABLE", "drop 2"));
    expect(await p2).toEqual({ ok: 2 });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("resets connection state after a mutate ERR_TIMEOUT so the next mutate reconnects cleanly", async () => {
    const connect = vi.fn().mockResolvedValue(undefined);
    const request = vi
      .fn()
      .mockRejectedValueOnce(new PulseError("ERR_TIMEOUT", "Request timed out"))
      .mockResolvedValueOnce({ undone: true, message: "Undone" });

    const invoker = createPulseAgentInvoker({
      client: { connect, request } as unknown as PulseAgentClient,
    });

    await expect(
      invoker.invoke(AE_METHODS.UNDO_LAST, {}, { tier: "mutate", timeoutMs: 75_000 }),
    ).rejects.toMatchObject({ code: "ERR_TIMEOUT" });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);

    const res = await invoker.invoke(
      AE_METHODS.UNDO_LAST,
      {},
      { tier: "mutate", timeoutMs: 75_000 },
    );
    expect(res).toEqual({ undone: true, message: "Undone" });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("parses CLI args with defaults, flags, equals syntax, env precedence, and validation errors", () => {
    expect(parseCliArgs([], {})).toEqual({ clientId: "mcp-client" });

    expect(
      parseCliArgs([], {
        PULSE_CLIENT_ID: "env-agent",
        PULSE_DISCOVERY_FILE: "C:\\Pulse\\endpoints.json",
      }),
    ).toEqual({
      clientId: "env-agent",
      discoveryFilePath: "C:\\Pulse\\endpoints.json",
    });

    expect(
      parseCliArgs(["--client-id", "flag-agent", "--discovery-file", "D:\\ep.json"], {
        PULSE_CLIENT_ID: "env-agent",
        PULSE_DISCOVERY_FILE: "C:\\Pulse\\endpoints.json",
      }),
    ).toEqual({
      clientId: "flag-agent",
      discoveryFilePath: "D:\\ep.json",
    });

    expect(parseCliArgs(["--client-id=eq-agent", "--discovery-file=E:\\ep.json"], {})).toEqual({
      clientId: "eq-agent",
      discoveryFilePath: "E:\\ep.json",
    });

    expect(parseCliArgs([], { PULSE_CLIENT_ID: "   ", PULSE_DISCOVERY_FILE: "  " })).toEqual({
      clientId: "mcp-client",
    });

    expect(() => parseCliArgs(["--client-id", "../evil"], {})).toThrow(/Invalid clientId/);
    expect(() => parseCliArgs(["--client-id"], {})).toThrow(/Missing value for --client-id/);
    expect(() => parseCliArgs(["--client-id="], {})).toThrow(/Missing value for --client-id/);
    expect(() => parseCliArgs(["--discovery-file"], {})).toThrow(
      /Missing value for --discovery-file/,
    );
    expect(() => parseCliArgs(["--unknown"], {})).toThrow(/Unknown option: --unknown/);
  });

  it("[Review Focus #5] contains zero console.log or process.stdout.write calls in src/", async () => {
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

  it("executes ae_extract_project_style (read-only) with optional layer property inspection", async () => {
    const compSummary = {
      id: 1,
      name: "Main",
      width: 1920,
      height: 1080,
      frameRate: 30,
      duration: 6,
      numLayers: 1,
    };

    const { client, invokeMock } = await createHarness(async (method) => {
      if (method === AE_METHODS.GET_PROJECT_STATE) {
        return {
          projectName: "Motion.aep",
          projectPath: "C:\\Projects\\Motion.aep",
          numItems: 1,
          activeComp: compSummary,
          comps: [compSummary],
        };
      }
      if (method === AE_METHODS.GET_COMP_DETAIL) {
        return {
          comp: compSummary,
          layers: [
            {
              index: 1,
              name: "Title",
              layerType: "TextLayer",
              enabled: true,
              inPoint: 0,
              outPoint: 6,
              startTime: 0,
              parentIndex: null,
              effectMatchNames: ["ADBE Glo2"],
            },
          ],
          totalLayers: 1,
          nextOffset: null,
        };
      }
      if (method === AE_METHODS.GET_LAYER_PROPERTIES) {
        return {
          compName: "Main",
          layerIndex: 1,
          layerName: "Title",
          properties: [
            {
              name: "Opacity",
              matchName: "ADBE Opacity",
              propertyValueType: "OneD",
              value: 100,
              numKeys: 2,
              expressionEnabled: true,
              expression: "value",
            },
          ],
        };
      }
      return {};
    });

    const res = await client.callTool({
      name: "ae_extract_project_style",
      arguments: { compName: "Main", inspectLayerProperties: true },
    });
    expect(res.isError).toBeFalsy();
    const json = JSON.parse(getTextBlock(res.content as ToolResultContent));
    expect(json).toMatchObject({
      app: "ae",
      projectName: "Motion.aep",
      durationSec: 6,
      composition: {
        compCount: 1,
        layerCount: 1,
        layerTypes: { TextLayer: 1 },
        expressionCount: 1,
        keyframedPropertyCount: 1,
      },
    });
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(invokeMock).toHaveBeenNthCalledWith(
      1,
      AE_METHODS.GET_PROJECT_STATE,
      {},
      {
        tier: "read",
        timeoutMs: 30_000,
      },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      AE_METHODS.GET_COMP_DETAIL,
      { compName: "Main", offset: 0, limit: 100 },
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      AE_METHODS.GET_LAYER_PROPERTIES,
      {
        compId: 1,
        layerIndex: 1,
        maxDepth: 4,
        includeTransform: true,
        includeEffects: true,
      },
      { tier: "read", timeoutMs: 30_000 },
    );
  });

  it("dispatches ae_get_live_context with tier read and returns structured live context JSON", async () => {
    const livePayload = {
      hasActiveComp: true,
      comp: {
        id: 1,
        name: "Main",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 10,
        numLayers: 2,
      },
      projectPath: "D:\\Projects\\Motion.aep",
      playheadSec: 2.5,
      timecode: "00:00:02:15",
      workAreaStartSec: 1.0,
      workAreaDurationSec: 5.0,
      selectedLayers: [{ index: 1, name: "Title", layerType: "text" }],
    };

    const { client, invokeMock } = await createHarness(async () => livePayload);
    const res = await client.callTool({
      name: "ae_get_live_context",
      arguments: { compName: "Main" },
    });

    expect(res.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.GET_LIVE_CONTEXT,
      { compName: "Main" },
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(JSON.parse(getTextBlock(res.content as ToolResultContent))).toEqual(livePayload);
  });

  it("dispatches ae_capture_clip with 95s timeout, omits filmstrip.base64 from JSON text, and emits MCP image block", async () => {
    const fakePngBase64 = Buffer.from("fake-filmstrip-png-bytes").toString("base64");
    const clipPayload = {
      compName: "Main",
      mode: "mp4" as const,
      startSec: 0,
      endSec: 4,
      durationSec: 4,
      width: 1920,
      height: 1080,
      clipPath: "C:\\Temp\\pulse_ae_clip_1.mp4",
      mimeType: "video/mp4" as const,
      byteLength: 102400,
      usedSoftwareFallback: true,
      filmstrip: {
        mimeType: "image/png" as const,
        base64: fakePngBase64,
        width: 966,
        height: 544,
        times: [0, 1.3333, 2.6667, 4],
        byteLength: 24,
      },
      qa: {
        hasBlackFrames: false,
        blackFrameCount: 0,
        isClipping: false,
        integratedLufs: -15.5,
        truePeakDbtp: -1.2,
      },
      warnings: ["Retried with software fallback (-mfr OFF)"],
    };

    const { client, invokeMock } = await createHarness(async () => clipPayload);
    const res = await client.callTool({
      name: "ae_capture_clip",
      arguments: { compName: "Main", startSec: 0, endSec: 4, filmstripCount: 4 },
    });

    expect(res.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.CAPTURE_CLIP,
      {
        compName: "Main",
        startSec: 0,
        endSec: 4,
        durationSec: 5,
        includeFilmstrip: true,
        filmstripCount: 4,
        allowFilmstripFallback: true,
        preferSoftwareFallback: true,
      },
      { tier: "read", timeoutMs: 95_000 },
    );

    const content = res.content as ToolResultContent;
    const text = getTextBlock(content);
    expect(text).not.toContain(fakePngBase64);

    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed).toEqual({
      compName: "Main",
      mode: "mp4",
      startSec: 0,
      endSec: 4,
      durationSec: 4,
      width: 1920,
      height: 1080,
      clipPath: "C:\\Temp\\pulse_ae_clip_1.mp4",
      mimeType: "video/mp4",
      byteLength: 102400,
      usedSoftwareFallback: true,
      qa: clipPayload.qa,
      filmstrip: {
        mimeType: "image/png",
        width: 966,
        height: 544,
        times: [0, 1.3333, 2.6667, 4],
        byteLength: 24,
      },
      warnings: ["Retried with software fallback (-mfr OFF)"],
    });

    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toEqual({
      type: "image",
      mimeType: "image/png",
      data: fakePngBase64,
    });

    // Rejects invalid refined clip ranges (>30s or endSec <= startSec) without invoking host
    const invalidRange = await client.callTool({
      name: "ae_capture_clip",
      arguments: { startSec: 10, endSec: 5 },
    });
    expect(invalidRange.isError).toBe(true);
    const tooLongRange = await client.callTool({
      name: "ae_capture_clip",
      arguments: { startSec: 0, endSec: 35 },
    });
    expect(tooLongRange.isError).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("emits tuple-free JSON Schemas (no prefixItems or array-typed items) for full Gemini/Antigravity MCP compatibility", async () => {
    const { client } = await createHarness();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(28);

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

  it("executes ae_get_edit_context as read tier and returns validated compound context", async () => {
    const { client, invokeMock } = await createHarness(async (method) => {
      if (method === AE_METHODS.GET_EDIT_CONTEXT) {
        return {
          liveContext: {
            hasActiveComp: true,
            comp: {
              id: 1,
              name: "Main",
              width: 1920,
              height: 1080,
              frameRate: 30,
              duration: 10,
              numLayers: 2,
            },
            projectPath: "D:\\Projects\\Motion.aep",
            playheadSec: 2,
            timecode: "00:00:02:00",
            workAreaStartSec: 0,
            workAreaDurationSec: 10,
            selectedLayers: [{ index: 1, name: "Title", layerType: "text" }],
          },
          layers: [
            {
              index: 1,
              name: "Title",
              layerType: "text",
              enabled: true,
              inPoint: 0,
              outPoint: 10,
              startTime: 0,
              parentIndex: null,
              effectMatchNames: [],
            },
          ],
          selectedLayerDetails: [
            {
              compName: "Main",
              layerIndex: 1,
              layerName: "Title",
              properties: [],
            },
          ],
          truncatedLayers: true,
          truncatedSelectedDetails: false,
        };
      }
      return {};
    });

    const res = await client.callTool({
      name: "ae_get_edit_context",
      arguments: { compName: "Main", maxLayers: 1, maxSelectedInspect: 3 },
    });
    expect(res.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.GET_EDIT_CONTEXT,
      {
        compName: "Main",
        maxLayers: 1,
        maxSelectedInspect: 3,
        includeLayerProperties: true,
      },
      { tier: "read", timeoutMs: 30_000 },
    );
    const body = JSON.parse(getTextBlock(res.content as ToolResultContent));
    expect(body).toMatchObject({
      liveContext: { hasActiveComp: true, timecode: "00:00:02:00" },
      truncatedLayers: true,
      truncatedSelectedDetails: false,
    });
  });

  it("exposes MCP Resource pulse://ae/live-context and forwards live-context push notifications to notifications/resources/updated", async () => {
    const { client, invokeMock, emitNotification } = await createHarness(async (method) => {
      if (method === AE_METHODS.GET_LIVE_CONTEXT) {
        return {
          hasActiveComp: true,
          comp: {
            id: 1,
            name: "Main",
            width: 1920,
            height: 1080,
            frameRate: 30,
            duration: 10,
            numLayers: 2,
          },
          projectPath: "D:\\Projects\\Motion.aep",
          playheadSec: 4,
          timecode: "00:00:04:00",
          workAreaStartSec: 0,
          workAreaDurationSec: 10,
          selectedLayers: [],
        };
      }
      return {};
    });

    const listed = await client.listResources();
    expect(listed.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri: AE_LIVE_CONTEXT_RESOURCE_URI,
          mimeType: "application/json",
        }),
      ]),
    );

    const readRes = await client.readResource({ uri: AE_LIVE_CONTEXT_RESOURCE_URI });
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.GET_LIVE_CONTEXT,
      {},
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(readRes.contents).toHaveLength(1);
    const firstContent = readRes.contents[0] as { uri: string; mimeType?: string; text?: string };
    expect(firstContent.uri).toBe(AE_LIVE_CONTEXT_RESOURCE_URI);
    expect(firstContent.mimeType).toBe("application/json");
    expect(JSON.parse(firstContent.text ?? "{}")).toMatchObject({
      hasActiveComp: true,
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
      params: { liveContext: { app: "after-effects", timecode: "00:00:06:00" } },
    });

    await gotUpdate;
    expect(updatedUris).toEqual([AE_LIVE_CONTEXT_RESOURCE_URI]);

    // Also verify createPulseAgentInvoker delegates onNotification cleanly
    const unsubscribeMock = vi.fn();
    const onNotificationMock = vi.fn(() => unsubscribeMock);
    const wiredInvoker = createPulseAgentInvoker({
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

  it("emits MCP notifications/progress (0 -> 100) for ae_capture_clip and ae_batch_execute when progressToken is provided", async () => {
    const fakeFilmstripBase64 = Buffer.from("fake-ae-filmstrip").toString("base64");
    const { client } = await createHarness(async (method) => {
      if (method === AE_METHODS.CAPTURE_CLIP) {
        return {
          compName: "Main",
          mode: "filmstrip_fallback",
          startSec: 0,
          endSec: 5,
          durationSec: 5,
          width: 1920,
          height: 1080,
          clipPath: null,
          mimeType: "image/png",
          byteLength: 17,
          usedSoftwareFallback: false,
          filmstrip: {
            mimeType: "image/png",
            base64: fakeFilmstripBase64,
            width: 960,
            height: 540,
            times: [0, 2.5, 5],
            byteLength: 17,
          },
          warnings: [],
        };
      }
      if (method === AE_METHODS.BATCH_EXECUTE) {
        return {
          ok: true,
          undoGroupName: "Pulse: batch",
          totalSteps: 1,
          completedSteps: 1,
          failedStepIndex: null,
          receipts: [{ index: 0, method: AE_METHODS.ADD_LAYER, ok: true }],
          reviewFindings: [],
        };
      }
      return {};
    });

    const captureProgress: Array<{ progress: number; total?: number; message?: string }> = [];
    const captureRes = await client.callTool(
      { name: "ae_capture_clip", arguments: { startSec: 0, durationSec: 5 } },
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
        name: "ae_batch_execute",
        arguments: {
          steps: [{ method: AE_METHODS.ADD_LAYER, params: { kind: "solid", name: "BG" } }],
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

  it("dispatches ae_render_overlay with tier mutate, 125_000ms timeout, and emits notifications/progress (0 -> 100)", async () => {
    expect(resolveAeToolTier(AE_METHODS.RENDER_OVERLAY)).toBe("mutate");

    const overlayPayload = {
      compName: "Lower Third",
      format: "prores4444_alpha" as const,
      outputPath: "D:\\Projects\\Pulse_Renders\\Lower_Third_1234.mov",
      mimeType: "video/quicktime" as const,
      byteLength: 524288,
      width: 1920,
      height: 1080,
      fps: 30,
      startSec: 0,
      endSec: 4,
      durationSec: 4,
      outputModuleTemplate: "High Quality with Alpha",
      usedFallbackFormat: false,
      usedSoftwareFallback: false,
      alphaVerified: true,
      probe: {
        verifiedAlpha: true,
        pixFmt: "yuva444p10le",
        codecName: "prores",
        width: 1920,
        height: 1080,
        fps: 30,
        durationSec: 4,
      },
      warnings: [],
    };

    const { client, invokeMock } = await createHarness(async () => overlayPayload);

    const progressEvents: Array<{ progress: number; total?: number; message?: string }> = [];
    const res = await client.callTool(
      {
        name: "ae_render_overlay",
        arguments: {
          compName: "Lower Third",
          format: "prores4444_alpha",
          startSec: 0,
          endSec: 4,
        },
      },
      undefined,
      {
        onprogress: (p) => {
          progressEvents.push({ progress: p.progress, total: p.total, message: p.message });
        },
      },
    );

    expect(res.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenCalledWith(
      AE_METHODS.RENDER_OVERLAY,
      {
        compName: "Lower Third",
        format: "prores4444_alpha",
        startSec: 0,
        endSec: 4,
        overwrite: true,
        preferSoftwareFallback: true,
        verifyAlpha: true,
      },
      { tier: "mutate", timeoutMs: 125_000 },
    );
    expect(JSON.parse(getTextBlock(res.content as ToolResultContent))).toEqual(overlayPayload);
    expect(progressEvents).toHaveLength(2);
    expect(progressEvents[0]).toMatchObject({ progress: 0, total: 100 });
    expect(progressEvents[1]).toMatchObject({ progress: 100, total: 100 });

    // Rejects refined schema errors (endSec <= startSec) without invoking host
    const invalidRange = await client.callTool({
      name: "ae_render_overlay",
      arguments: { startSec: 5, endSec: 2 },
    });
    expect(invalidRange.isError).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Forwards MOGRT templateName, essentialProperties, and posterTimeSec cleanly
    const mogrtPayload = {
      ...overlayPayload,
      format: "mogrt" as const,
      mimeType: "application/octet-stream" as const,
      outputPath: "D:\\Projects\\Pulse_Renders\\Card.mogrt",
      outputModuleTemplate: null,
      alphaVerified: null,
      templateName: "Card",
      posterPatched: false,
      warnings: ["posterTimeSec patching not yet implemented"],
    };
    invokeMock.mockResolvedValueOnce(mogrtPayload);
    const mogrtRes = await client.callTool({
      name: "ae_render_overlay",
      arguments: {
        compName: "Lower Third",
        format: "mogrt",
        templateName: "Card",
        essentialProperties: [
          { layerIndex: 1, propertyPath: ["Text", "Source Text"], controllerName: "Headline" },
        ],
        posterTimeSec: 1.25,
      },
    });
    expect(mogrtRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.RENDER_OVERLAY,
      {
        compName: "Lower Third",
        format: "mogrt",
        overwrite: true,
        preferSoftwareFallback: true,
        verifyAlpha: true,
        templateName: "Card",
        essentialProperties: [
          {
            layerIndex: 1,
            propertyPath: ["Text", "Source Text"],
            controllerName: "Headline",
            mediaReplacement: false,
          },
        ],
        posterTimeSec: 1.25,
      },
      { tier: "mutate", timeoutMs: 125_000 },
    );
  });

  it("registers ae_essential_graphics with lockstep dynamic permission tier (list -> read, mutations/dynamic -> mutate)", async () => {
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS, {})).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "list" })).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "add_properties" })).toBe(
      "mutate",
    );
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "rename_controller" })).toBe(
      "mutate",
    );
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "set_template_name" })).toBe(
      "mutate",
    );
    expect(resolveAeToolTier(AE_METHODS.ESSENTIAL_GRAPHICS, { action: "$step0.action" })).toBe(
      "mutate",
    );

    const egPayload = {
      compName: "Lower Third",
      templateName: "Card",
      controllerCount: 1,
      controllers: [{ index: 1, name: "Headline" }],
      added: ["Headline"],
      warnings: [],
    };
    const { client, invokeMock } = await createHarness(async () => egPayload);

    const listRes = await client.callTool({
      name: "ae_essential_graphics",
      arguments: { compName: "Lower Third" },
    });
    expect(listRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.ESSENTIAL_GRAPHICS,
      { compName: "Lower Third", action: "list" },
      { tier: "read", timeoutMs: 30_000 },
    );

    const addRes = await client.callTool({
      name: "ae_essential_graphics",
      arguments: {
        compName: "Lower Third",
        action: "add_properties",
        templateName: "Card",
        properties: [
          { layerIndex: 1, propertyPath: ["Text", "Source Text"], controllerName: "Headline" },
        ],
      },
    });
    expect(addRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.ESSENTIAL_GRAPHICS,
      {
        compName: "Lower Third",
        action: "add_properties",
        templateName: "Card",
        properties: [
          {
            layerIndex: 1,
            propertyPath: ["Text", "Source Text"],
            controllerName: "Headline",
            mediaReplacement: false,
          },
        ],
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );
  });

  it("advertises and validates v1.4 deep introspection params and rich comp/layer responses", async () => {
    const richCompDetail = {
      comp: {
        id: 1,
        name: "Main",
        width: 1920,
        height: 1080,
        frameRate: 30,
        duration: 10,
        numLayers: 1,
      },
      layers: [
        {
          index: 1,
          name: "Card Precomp",
          layerType: "av",
          enabled: true,
          inPoint: 0,
          outPoint: 6,
          startTime: 0,
          parentIndex: null,
          effectMatchNames: ["ADBE Glow2"],
          blendMode: "screen",
          trackMatteType: "alpha_inverted",
          matteLayerIndex: 2,
          motionBlur: true,
          threeD: true,
          collapseTransformation: true,
          solo: false,
          shy: false,
          locked: false,
          sourceCompId: 42,
          sourceName: "Card Inner",
        },
      ],
      totalLayers: 1,
      nextOffset: null,
    };

    const richLayerProps = {
      compName: "Main",
      layerIndex: 1,
      layerName: "Headline",
      properties: [
        {
          name: "Text",
          matchName: "ADBE Text Properties",
          propertyValueType: "GROUP",
          numKeys: 0,
          expressionEnabled: false,
          children: [
            {
              name: "Source Text",
              matchName: "ADBE Text Document",
              propertyValueType: "TEXT_DOCUMENT",
              value: "PULSE",
              numKeys: 1,
              expressionEnabled: false,
              isModified: true,
              keyframes: [
                {
                  index: 1,
                  time: 0,
                  value: "PULSE",
                  inInterpolation: "hold",
                  outInterpolation: "hold",
                },
              ],
              textDocument: {
                text: "PULSE",
                font: "Inter-Bold",
                fontSize: 72,
                justification: "center",
              },
            },
          ],
        },
      ],
    };

    const { client, invokeMock } = await createHarness(async (method) => {
      if (method === AE_METHODS.GET_COMP_DETAIL) {
        return richCompDetail;
      }
      if (method === AE_METHODS.GET_LAYER_PROPERTIES) {
        return richLayerProps;
      }
      return {};
    });

    const { tools } = await client.listTools();
    const getLayerProps = tools.find((t) => t.name === "ae_get_layer_properties");
    expect(getLayerProps?.description).toContain("includeKeyframes");
    expect(getLayerProps?.description).toContain("includeShapePaths");
    expect(getLayerProps?.description).toContain("nonDefaultOnly");
    expect(Object.keys(getLayerProps?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "includeEffects",
      "includeKeyframes",
      "includeShapePaths",
      "includeTransform",
      "includeVectorMaterials",
      "layerIndex",
      "layerName",
      "maxDepth",
      "maxKeyframesPerProperty",
      "nonDefaultOnly",
    ]);

    const getCompDetail = tools.find((t) => t.name === "ae_get_comp_detail");
    expect(getCompDetail?.description).toContain("blendMode");
    expect(getCompDetail?.description).toContain("trackMatte");
    expect(getCompDetail?.description).toContain("sourceCompId");

    const compRes = await client.callTool({
      name: "ae_get_comp_detail",
      arguments: { compName: "Main" },
    });
    expect(compRes.isError).toBeFalsy();
    expect(JSON.parse(getTextBlock(compRes.content as ToolResultContent))).toEqual(richCompDetail);

    const propsRes = await client.callTool({
      name: "ae_get_layer_properties",
      arguments: {
        compName: "Main",
        layerIndex: 1,
        maxDepth: 12,
        includeKeyframes: true,
        includeShapePaths: true,
        nonDefaultOnly: true,
        maxKeyframesPerProperty: 25,
      },
    });
    expect(propsRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.GET_LAYER_PROPERTIES,
      {
        compName: "Main",
        layerIndex: 1,
        maxDepth: 12,
        includeVectorMaterials: false,
        includeKeyframes: true,
        includeShapePaths: true,
        nonDefaultOnly: true,
        maxKeyframesPerProperty: 25,
      },
      { tier: "read", timeoutMs: 30_000 },
    );
    expect(JSON.parse(getTextBlock(propsRes.content as ToolResultContent))).toEqual(richLayerProps);
  });

  it("registers ae_layout with lockstep dynamic permission tier (get_bounds -> read, all else -> mutate)", async () => {
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, { action: "get_bounds" })).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, {})).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, { action: "set_anchor" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, { action: "align_layers" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, { action: "distribute_layers" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, { action: "resize_comp" })).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.LAYOUT, { action: "$step0.action" })).toBe("mutate");

    const layoutBoundsPayload = {
      action: "get_bounds" as const,
      compName: "Main",
      compWidth: 1920,
      compHeight: 1080,
      time: 0,
      bounds: [
        {
          layerIndex: 1,
          layerName: "Card",
          time: 0,
          localRect: {
            left: 0,
            top: 0,
            width: 200,
            height: 100,
            right: 200,
            bottom: 100,
            centerX: 100,
            centerY: 50,
          },
          compBounds: {
            left: 860,
            top: 490,
            width: 200,
            height: 100,
            right: 1060,
            bottom: 590,
            centerX: 960,
            centerY: 540,
          },
        },
      ],
      updatedLayers: [],
      warnings: [],
    };
    const alignPayload = {
      action: "align_layers" as const,
      compName: "Main",
      compWidth: 1920,
      compHeight: 1080,
      time: 0,
      updatedLayers: [{ layerIndex: 1, layerName: "Card", deltaPosition: [100, 0] }],
      warnings: [],
    };

    const { client, invokeMock } = await createHarness(async (_method, params) => {
      if ((params as { action?: string }).action === "get_bounds") {
        return layoutBoundsPayload;
      }
      return alignPayload;
    });

    const boundsRes = await client.callTool({
      name: "ae_layout",
      arguments: { action: "get_bounds", layerIndex: 1 },
    });
    expect(boundsRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.LAYOUT,
      {
        action: "get_bounds",
        layerIndex: 1,
        includeExtents: true,
        preserveVisualPosition: true,
        reference: "comp",
        marginPx: 0,
        mode: "gaps",
        anchorPin: "center",
        scaleLayers: "none",
      },
      { tier: "read", timeoutMs: 30_000 },
    );

    const alignRes = await client.callTool({
      name: "ae_layout",
      arguments: { action: "align_layers", layerIndex: 1, align: "center" },
    });
    expect(alignRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.LAYOUT,
      {
        action: "align_layers",
        layerIndex: 1,
        align: "center",
        includeExtents: true,
        preserveVisualPosition: true,
        reference: "comp",
        marginPx: 0,
        mode: "gaps",
        anchorPin: "center",
        scaleLayers: "none",
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // Invalid params (align_layers missing align) must fail without invoking host
    const invalidRes = await client.callTool({
      name: "ae_layout",
      arguments: { action: "align_layers", layerIndex: 1 },
    });
    expect(invalidRes.isError).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("registers ae_shape_ops as mutate tier and enforces Review Focus #1 gradient refusal before invoking host", async () => {
    expect(resolveAeToolTier(AE_METHODS.SHAPE_OPS)).toBe("mutate");
    for (const action of [
      "add_group",
      "add_operator",
      "set_stroke_style",
      "create_from_text",
      "create_from_vector",
      "apply_layer_style",
      "$step0.action",
    ]) {
      expect(resolveAeToolTier(AE_METHODS.SHAPE_OPS, { action })).toBe("mutate");
    }

    const shapePayload = {
      action: "add_group" as const,
      compName: "Main",
      layer: {
        index: 1,
        name: "Badge",
        layerType: "shape",
        enabled: true,
        inPoint: 0,
        outPoint: 10,
        startTime: 0,
        parentIndex: null,
        effectMatchNames: [],
      },
      groupsAdded: ["Front"],
      operatorsAdded: ["trim_paths"],
      appliedStyleParams: [],
      warnings: [],
    };

    const { client, invokeMock } = await createHarness(async () => shapePayload);

    const okRes = await client.callTool({
      name: "ae_shape_ops",
      arguments: {
        action: "add_group",
        createLayer: true,
        newLayerName: "Badge",
        groups: [
          {
            name: "Front",
            shapes: [{ type: "rect", size: [200, 80] }],
            operators: [{ type: "trim_paths", start: 0, end: 100 }],
          },
        ],
      },
    });
    expect(okRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.SHAPE_OPS,
      {
        action: "add_group",
        createLayer: true,
        newLayerName: "Badge",
        originCompTopLeft: false,
        groups: [
          {
            name: "Front",
            shapes: [{ type: "rect", size: [200, 80] }],
            operators: [{ type: "trim_paths", start: 0, end: 100 }],
          },
        ],
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // Review Focus #1: gradient fill must fail with ERR_INVALID_PARAMS without invoking host
    const gradRes = await client.callTool({
      name: "ae_shape_ops",
      arguments: {
        action: "add_group",
        groups: [
          {
            shapes: [{ type: "rect", size: [100, 100] }],
            fill: { fillType: "gradient" },
          },
        ],
      },
    });
    expect(gradRes.isError).toBe(true);
    expect(getTextBlock(gradRes.content as ToolResultContent)).toContain("ADBE Vector Grad Colors");
    expect(getTextBlock(gradRes.content as ToolResultContent)).toContain("ADBE Ramp");
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("Review Focus #5: registers ae_scene_3d with lockstep dynamic permission tier (inspect_scene -> read, all else -> mutate)", async () => {
    expect(resolveAeToolTier(AE_METHODS.SCENE_3D, { action: "inspect_scene" })).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.SCENE_3D)).toBe("mutate");
    expect(resolveAeToolTier(AE_METHODS.SCENE_3D, {})).toBe("mutate");
    for (const action of [
      "set_comp_renderer",
      "setup_camera",
      "camera_move",
      "setup_light",
      "$s1.action",
    ]) {
      expect(resolveAeToolTier(AE_METHODS.SCENE_3D, { action })).toBe("mutate");
    }

    const inspectPayload = {
      action: "inspect_scene" as const,
      compName: "Scene 3D",
      renderer: "ADBE Advanced 3d",
      availableRenderers: ["ADBE Advanced 3d", "ADBE Ernst", "ADBE Picasso"],
      cameras: [],
      lights: [],
      threeDLayers: [],
      rigLayers: [],
      appliedFields: [],
      warnings: [],
    };
    const camPayload = {
      action: "setup_camera" as const,
      compName: "Scene 3D",
      layer: {
        index: 1,
        name: "Hero Cam",
        layerType: "camera",
        enabled: true,
        inPoint: 0,
        outPoint: 10,
        startTime: 0,
        parentIndex: null,
        effectMatchNames: [],
      },
      rigLayers: [],
      appliedFields: ["focalLength"],
      warnings: [],
    };

    const { client, invokeMock } = await createHarness(async (_method, params) => {
      if ((params as { action?: string }).action === "inspect_scene") {
        return inspectPayload;
      }
      return camPayload;
    });

    const inspectRes = await client.callTool({
      name: "ae_scene_3d",
      arguments: { action: "inspect_scene" },
    });
    expect(inspectRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.SCENE_3D,
      {
        action: "inspect_scene",
        createLayer: false,
        filmSizeMm: 36,
        duration: 2,
        ease: "ease_in_out",
        lockPointOfInterest: false,
      },
      { tier: "read", timeoutMs: 30_000 },
    );

    const setupCamRes = await client.callTool({
      name: "ae_scene_3d",
      arguments: {
        action: "setup_camera",
        createLayer: true,
        newLayerName: "Hero Cam",
        focalLength: 50,
      },
    });
    expect(setupCamRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.SCENE_3D,
      {
        action: "setup_camera",
        createLayer: true,
        newLayerName: "Hero Cam",
        focalLength: 50,
        filmSizeMm: 36,
        duration: 2,
        ease: "ease_in_out",
        lockPointOfInterest: false,
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // Invalid params (conflicting lens specs) rejected before invoking host
    const invalidRes = await client.callTool({
      name: "ae_scene_3d",
      arguments: { action: "setup_camera", zoom: 1800, focalLength: 50 },
    });
    expect(invalidRes.isError).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("Review Focus #3: registers ae_list_fonts (27th) and ae_sample_comp (28th) with READ_ANNOTATIONS and read permission tier, plus ae_style_text characterRanges", async () => {
    expect(resolveAeToolTier(AE_METHODS.LIST_FONTS)).toBe("read");
    expect(resolveAeToolTier(AE_METHODS.SAMPLE_COMP)).toBe("read");

    const { client, invokeMock } = await createHarness(async (method) => {
      if (method === AE_METHODS.LIST_FONTS) {
        return {
          available: true,
          fonts: [
            {
              postScriptName: "Inter-Bold",
              familyName: "Inter",
              styleName: "Bold",
              isSubstitute: false,
            },
          ],
          totalCount: 1,
          nextOffset: null,
          warnings: [],
        };
      }
      if (method === AE_METHODS.SAMPLE_COMP) {
        return {
          compName: "Main",
          compWidth: 1920,
          compHeight: 1080,
          duration: 10,
          frameRate: 30,
          times: [0, 1],
          samples: [
            {
              time: 0,
              layers: [
                {
                  layerIndex: 1,
                  layerName: "Title",
                  layerType: "text",
                  active: true,
                  properties: [
                    { path: ["ADBE Transform Group", "ADBE Position"], value: [960, 540] },
                  ],
                },
              ],
            },
            {
              time: 1,
              layers: [
                {
                  layerIndex: 1,
                  layerName: "Title",
                  layerType: "text",
                  active: true,
                  properties: [
                    { path: ["ADBE Transform Group", "ADBE Position"], value: [960, 440] },
                  ],
                },
              ],
            },
          ],
          warnings: [],
        };
      }
      return {
        compName: "Main",
        layerIndex: 1,
        layerName: "Title",
        appliedProperties: ["characterRanges"],
        characterRangesApplied: 1,
      };
    });

    const { tools } = await client.listTools();
    const listFontsTool = tools.find((t) => t.name === "ae_list_fonts");
    expect(listFontsTool?.annotations?.readOnlyHint).toBe(true);
    expect(listFontsTool?.annotations?.idempotentHint).toBe(true);
    expect(Object.keys(listFontsTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "family",
      "includeSubstitutes",
      "limit",
      "offset",
      "search",
    ]);

    const sampleCompTool = tools.find((t) => t.name === "ae_sample_comp");
    expect(sampleCompTool?.annotations?.readOnlyHint).toBe(true);
    expect(sampleCompTool?.annotations?.idempotentHint).toBe(true);
    expect(Object.keys(sampleCompTool?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "includeBounds",
      "layerIndices",
      "preExpression",
      "propertyPaths",
      "times",
    ]);

    const fontsRes = await client.callTool({
      name: "ae_list_fonts",
      arguments: { search: "Inter" },
    });
    expect(fontsRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.LIST_FONTS,
      { search: "Inter", includeSubstitutes: false, offset: 0, limit: 100 },
      { tier: "read", timeoutMs: 30_000 },
    );

    const sampleRes = await client.callTool({
      name: "ae_sample_comp",
      arguments: { times: [0, 1] },
    });
    expect(sampleRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.SAMPLE_COMP,
      {
        times: [0, 1],
        propertyPaths: [
          ["ADBE Transform Group", "ADBE Position"],
          ["ADBE Transform Group", "ADBE Scale"],
          ["ADBE Transform Group", "ADBE Opacity"],
        ],
        preExpression: false,
        includeBounds: false,
      },
      { tier: "read", timeoutMs: 30_000 },
    );

    const richTextRes = await client.callTool({
      name: "ae_style_text",
      arguments: {
        layerIndex: 1,
        characterRanges: [{ substring: "Pulse", fillColor: [0.2, 0.8, 1] }],
      },
    });
    expect(richTextRes.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.STYLE_TEXT,
      {
        layerIndex: 1,
        characterRanges: [{ substring: "Pulse", occurrence: 1, fillColor: [0.2, 0.8, 1] }],
      },
      { tier: "mutate", timeoutMs: 75_000 },
    );

    // Invalid params rejected before invoking host
    const badSearch = await client.callTool({
      name: "ae_list_fonts",
      arguments: { search: "Bad\0Font" },
    });
    expect(badSearch.isError).toBe(true);
    const badRanges = await client.callTool({
      name: "ae_style_text",
      arguments: {
        layerIndex: 1,
        characterRanges: [{ startIndex: 0, endIndex: 5, substring: "Both", fauxBold: true }],
      },
    });
    expect(badRanges.isError).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });
});
