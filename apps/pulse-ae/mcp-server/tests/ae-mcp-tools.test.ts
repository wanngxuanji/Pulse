import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AE_METHODS, PulseError, type PermissionTier } from "@pulse/protocol";
import type { PulseAgentClient } from "@pulse/security";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAeMcpServer, createPulseAgentInvoker, type AeRpcInvoker } from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, "..", "src");

const EXPECTED_TOOL_NAMES = [
  "ae_health_check",
  "ae_get_project_state",
  "ae_list_effects",
  "ae_get_comp_detail",
  "ae_get_layer_properties",
  "ae_capture_frame",
  "ae_create_comp",
  "ae_add_layer",
  "ae_apply_effect",
  "ae_set_property",
  "ae_undo_last",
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
  close: () => Promise<void>;
}

const activeHarnesses: TestHarness[] = [];

async function createHarness(
  handler?: (
    method: string,
    params: unknown,
    opts: { tier: PermissionTier; timeoutMs?: number },
  ) => Promise<unknown>,
): Promise<TestHarness> {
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
  };

  const server = createAeMcpServer({ invoker });
  const client = new Client({ name: "test-mcp-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const harness: TestHarness = {
    client,
    invoker,
    invokeMock,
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
  it("lists all 11 exact AE tools with descriptions and JSON schemas", async () => {
    const { client } = await createHarness();
    const { tools } = await client.listTools();

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOL_NAMES].sort());

    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description?.trim().length).toBeGreaterThan(10);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
    }

    const applyEffect = tools.find((t) => t.name === "ae_apply_effect");
    expect(Object.keys(applyEffect?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "displayName",
      "layerIndex",
      "layerName",
      "matchName",
    ]);

    const setProperty = tools.find((t) => t.name === "ae_set_property");
    expect(Object.keys(setProperty?.inputSchema.properties ?? {}).sort()).toEqual([
      "compId",
      "compName",
      "expression",
      "keyframes",
      "layerIndex",
      "layerName",
      "propertyPath",
      "value",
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
      expect.objectContaining({ tier: "read" }),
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
      expect.objectContaining({ tier: "read" }),
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      AE_METHODS.GET_PROJECT_STATE,
      {},
      expect.objectContaining({ tier: "read" }),
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      AE_METHODS.GET_COMP_DETAIL,
      { compName: "Main", offset: 0, limit: 25 },
      expect.objectContaining({ tier: "read" }),
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      4,
      AE_METHODS.GET_LAYER_PROPERTIES,
      { compName: "Main", layerIndex: 1, maxDepth: 3 },
      expect.objectContaining({ tier: "read" }),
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
      expect.objectContaining({ tier: "mutate" }),
    );

    const r2 = await client.callTool({
      name: "ae_add_layer",
      arguments: { compName: "Intro", kind: "text", name: "Headline", text: "Hello Pulse" },
    });
    expect(r2.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.ADD_LAYER,
      { compName: "Intro", kind: "text", name: "Headline", text: "Hello Pulse" },
      expect.objectContaining({ tier: "mutate" }),
    );

    const r3 = await client.callTool({
      name: "ae_apply_effect",
      arguments: { compName: "Intro", layerIndex: 1, matchName: "ADBE Glo2" },
    });
    expect(r3.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.APPLY_EFFECT,
      { compName: "Intro", layerIndex: 1, matchName: "ADBE Glo2" },
      expect.objectContaining({ tier: "mutate" }),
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
      },
      expect.objectContaining({ tier: "mutate" }),
    );

    const r5 = await client.callTool({ name: "ae_undo_last", arguments: {} });
    expect(r5.isError).toBeFalsy();
    expect(invokeMock).toHaveBeenLastCalledWith(
      AE_METHODS.UNDO_LAST,
      {},
      expect.objectContaining({ tier: "mutate" }),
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
        quality: 80,
      },
      expect.objectContaining({ tier: "read" }),
    );

    const content = result.content as ToolResultContent;
    const imageBlock = content.find(
      (c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
    );
    expect(imageBlock).toEqual({
      type: "image",
      data: fakeBase64,
      mimeType: "image/png",
    });

    const text = getTextBlock(content);
    expect(text).toContain("Main Comp");
    expect(text).toContain("2.5");
    expect(text).toContain("960");
    expect(text).toContain("540");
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

  it("lazily connects and reconnects once on ERR_HOST_UNREACHABLE in createPulseAgentInvoker", async () => {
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
});
