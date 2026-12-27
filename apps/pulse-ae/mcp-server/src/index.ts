import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PulseError, type PermissionTier } from "@pulse/protocol";
import type { PulseAgentClient } from "@pulse/security";
import { registerAeTools, type AeRpcInvoker } from "./tools.js";

export type { AeRpcInvoker };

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
        if (!(err instanceof PulseError) || err.code !== "ERR_HOST_UNREACHABLE") {
          throw err;
        }
        if (reqGen === connectionGen) {
          connected = false;
        }
        if (reqOpts.tier !== "read") {
          throw err;
        }
        await ensureConnected();
        return await opts.client.request<TParams, TResult>(method, params, reqOpts);
      }
    },
  };
}

export interface CreateAeMcpServerOptions {
  invoker: AeRpcInvoker;
  name?: string;
  version?: string;
}

/** Creates an `McpServer` configured with all 11 dedicated After Effects and vision tools. */
export function createAeMcpServer(opts: CreateAeMcpServerOptions): McpServer {
  const server = new McpServer({
    name: opts.name ?? "pulse-ae-mcp",
    version: opts.version ?? "0.1.0",
  });
  registerAeTools(server, opts.invoker);
  return server;
}
