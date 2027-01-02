import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PulseError, type PermissionTier, type RpcNotification } from "@pulse/protocol";
import type { PulseAgentClient } from "@pulse/security";
import {
  AE_LIVE_CONTEXT_RESOURCE_URI,
  formatToolError,
  registerAeResources,
  registerAeTools,
  resolveAeToolTier,
  type AeRpcInvoker,
  type RegisterAeToolsOptions,
} from "./tools.js";

export {
  AE_LIVE_CONTEXT_RESOURCE_URI,
  formatToolError,
  registerAeResources,
  resolveAeToolTier,
  type AeRpcInvoker,
  type RegisterAeToolsOptions,
};

export interface CreatePulseAgentInvokerOptions {
  client: PulseAgentClient;
}

/**
 * Creates an `AeRpcInvoker` that lazily connects, tracks connection generations,
 * and retries `ERR_HOST_UNREACHABLE` once only for idempotent `read` requests.
 */
export function createPulseAgentInvoker(opts: CreatePulseAgentInvokerOptions): AeRpcInvoker {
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

export interface CreateAeMcpServerOptions {
  invoker: AeRpcInvoker;
  visionHandoffDir?: string;
  name?: string;
  version?: string;
}

/**
 * Creates an `McpServer` configured with all 28 dedicated After Effects and vision tools
 * plus the live context MCP resource (`pulse://ae/live-context`).
 */
export function createAeMcpServer(opts: CreateAeMcpServerOptions): McpServer {
  const server = new McpServer({
    name: opts.name ?? "pulse-ae-mcp",
    version: opts.version ?? "1.5.0",
  });
  registerAeTools(
    server,
    opts.invoker,
    opts.visionHandoffDir !== undefined ? { visionHandoffDir: opts.visionHandoffDir } : undefined,
  );
  registerAeResources(server, opts.invoker);
  return server;
}
