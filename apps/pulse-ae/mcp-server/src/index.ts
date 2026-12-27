import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PulseError, type PermissionTier } from "@pulse/protocol";
import type { PulseAgentClient } from "@pulse/security";
import { registerAeTools, type AeRpcInvoker } from "./tools.js";

export type { AeRpcInvoker };

export interface CreatePulseAgentInvokerOptions {
  client: PulseAgentClient;
}

/** Creates an `AeRpcInvoker` that lazily connects and reconnects once on `ERR_HOST_UNREACHABLE`. */
export function createPulseAgentInvoker(opts: CreatePulseAgentInvokerOptions): AeRpcInvoker {
  let connected = false;
  let connecting: Promise<void> | null = null;

  const ensureConnected = async (): Promise<void> => {
    if (connected) {
      return;
    }
    if (connecting === null) {
      connecting = opts.client
        .connect()
        .then(() => {
          connected = true;
        })
        .finally(() => {
          connecting = null;
        });
    }
    await connecting;
  };

  return {
    async invoke<TParams, TResult>(
      method: string,
      params: TParams,
      reqOpts: { tier: PermissionTier; timeoutMs?: number },
    ): Promise<TResult> {
      await ensureConnected();
      try {
        return await opts.client.request<TParams, TResult>(method, params, reqOpts);
      } catch (err) {
        if (!(err instanceof PulseError) || err.code !== "ERR_HOST_UNREACHABLE") {
          throw err;
        }
        connected = false;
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
