import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  FfmpegRunner,
  MediaProber,
  SfxCatalog,
  analyzeLoudness,
  detectBeats,
  detectScenes,
  detectSilences,
  transcribeAudio,
} from "@pulse/media-engine";
import { PulseError, type PermissionTier, type RpcNotification } from "@pulse/protocol";
import type { PulseAgentClient } from "@pulse/security";
import {
  PREMIERE_LIVE_CONTEXT_RESOURCE_URI,
  formatToolError,
  registerPremiereResources,
  registerPremiereTools,
  resolvePremiereToolTier,
  type PremiereMediaServices,
  type PremiereRpcInvoker,
  type RegisterPremiereToolsOptions,
} from "./tools.js";

export {
  PREMIERE_LIVE_CONTEXT_RESOURCE_URI,
  formatToolError,
  registerPremiereResources,
  resolvePremiereToolTier,
  type PremiereMediaServices,
  type PremiereRpcInvoker,
  type RegisterPremiereToolsOptions,
};

export interface CreatePremiereAgentInvokerOptions {
  client: PulseAgentClient;
}

/**
 * Creates a `PremiereRpcInvoker` that lazily connects, tracks connection generations,
 * and retries `ERR_HOST_UNREACHABLE` once strictly for idempotent `read` requests.
 * Mutating and destructive RPCs are NEVER auto-retried.
 */
export function createPremiereAgentInvoker(
  opts: CreatePremiereAgentInvokerOptions,
): PremiereRpcInvoker {
  let connected = false;
  let connectionGen = 0;
  let connecting: Promise<number> | null = null;

  const ensureConnected = async (): Promise<number> => {
    if (connected) {
      return connectionGen;
    }
    if (connecting === null) {
      connecting = opts.client
        .connect()
        .then(() => {
          connected = true;
          connectionGen += 1;
          return connectionGen;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return await connecting;
  };

  return {
    async invoke<TParams, TResult>(
      method: string,
      params: TParams,
      reqOpts: { tier: PermissionTier; timeoutMs?: number },
    ): Promise<TResult> {
      const reqGen = await ensureConnected();
      try {
        return await opts.client.request<TParams, TResult>(method, params, reqOpts);
      } catch (err) {
        if (err instanceof PulseError) {
          const closedSocket =
            err.code === "ERR_HOST_UNREACHABLE" ||
            err.code === "ERR_AUTH_REVOKED" ||
            (err.code === "ERR_TIMEOUT" && reqOpts.tier !== "read");
          if (closedSocket && reqGen === connectionGen) {
            connected = false;
          }
          if (err.code === "ERR_HOST_UNREACHABLE" && reqOpts.tier === "read") {
            const retryGen = await ensureConnected();
            try {
              return await opts.client.request<TParams, TResult>(method, params, reqOpts);
            } catch (retryErr) {
              if (
                retryErr instanceof PulseError &&
                (retryErr.code === "ERR_HOST_UNREACHABLE" ||
                  retryErr.code === "ERR_AUTH_REVOKED") &&
                retryGen === connectionGen
              ) {
                connected = false;
              }
              throw retryErr;
            }
          }
        }
        throw err;
      }
    },
    onNotification(listener: (notification: RpcNotification) => void): () => void {
      return opts.client.onNotification(listener);
    },
  };
}

function splitPathList(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Creates default local media & SFX engine services backed by `@pulse/media-engine`,
 * honoring optional `PULSE_FFMPEG_PATH`, `PULSE_FFPROBE_PATH`, `PULSE_PYTHON_PATH`,
 * `PULSE_SFX_DIRS`, `PULSE_SFX_MANIFESTS`, and `PULSE_FREESOUND_API_KEY` env vars.
 */
export function createDefaultMediaServices(
  env: NodeJS.ProcessEnv = process.env,
): PremiereMediaServices {
  const ffmpegPath = env.PULSE_FFMPEG_PATH?.trim() || undefined;
  const ffprobePath = env.PULSE_FFPROBE_PATH?.trim() || undefined;
  const pythonPath = env.PULSE_PYTHON_PATH?.trim() || undefined;
  const localDirs = splitPathList(env.PULSE_SFX_DIRS);
  const manifestPaths = splitPathList(env.PULSE_SFX_MANIFESTS);
  const freesoundApiKey = env.PULSE_FREESOUND_API_KEY?.trim() || undefined;

  const runner = new FfmpegRunner({
    ...(ffmpegPath !== undefined ? { ffmpegPath } : {}),
    ...(ffprobePath !== undefined ? { ffprobePath } : {}),
  });
  const prober = new MediaProber(runner);
  const catalog = new SfxCatalog({
    localDirs,
    manifestPaths,
    ...(freesoundApiKey !== undefined ? { freesoundApiKey } : {}),
  });

  return {
    probe: (filePath) => prober.probe(filePath),
    detectSilences: (filePath, opts) => detectSilences(runner, prober, filePath, opts),
    detectBeats: (filePath, opts) => detectBeats(runner, prober, filePath, opts),
    detectScenes: (filePath, opts) => detectScenes(runner, prober, filePath, opts),
    analyzeLoudness: (filePath, opts) => analyzeLoudness(runner, prober, filePath, opts),
    searchSfx: (params) => catalog.search(params),
    downloadSfx: (item, targetDir, opts) => catalog.download(item, targetDir, opts),
    transcribe: (filePath, opts) =>
      transcribeAudio(filePath, {
        ...(pythonPath !== undefined ? { pythonPath } : {}),
        ...(opts?.model !== undefined ? { model: opts.model } : {}),
        ...(opts?.language !== undefined ? { language: opts.language } : {}),
        prober,
      }),
  };
}

export interface CreatePremiereMcpServerOptions {
  invoker: PremiereRpcInvoker;
  mediaServices?: PremiereMediaServices;
  visionHandoffDir?: string;
  name?: string;
  version?: string;
}

/**
 * Creates an `McpServer` configured with all 32 Premiere Pro & local media/SFX tools
 * plus the live context MCP resource (`pulse://premiere/live-context`).
 */
export function createPremiereMcpServer(opts: CreatePremiereMcpServerOptions): McpServer {
  const server = new McpServer({
    name: opts.name ?? "pulse-premiere-mcp",
    version: opts.version ?? "1.2.0",
  });
  const mediaServices = opts.mediaServices ?? createDefaultMediaServices();
  registerPremiereTools(
    server,
    opts.invoker,
    mediaServices,
    opts.visionHandoffDir !== undefined ? { visionHandoffDir: opts.visionHandoffDir } : undefined,
  );
  registerPremiereResources(server, opts.invoker);
  return server;
}
