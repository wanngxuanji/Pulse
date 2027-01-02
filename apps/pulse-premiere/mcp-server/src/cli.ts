#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ClientIdSchema } from "@pulse/protocol";
import { PulseAgentClient, createPlatformSecretStore, type SecretStore } from "@pulse/security";

function createLazyPlatformSecretStore(): SecretStore {
  let resolved: SecretStore | null = null;
  const getStore = (): SecretStore => {
    if (resolved === null) {
      resolved = createPlatformSecretStore();
    }
    return resolved;
  };
  return {
    saveAgentSecret: async (app, clientId, secret) =>
      getStore().saveAgentSecret(app, clientId, secret),
    getAgentSecret: async (app, clientId) => getStore().getAgentSecret(app, clientId),
    hasAgentSecret: async (app, clientId) => {
      const store = getStore();
      if (typeof store.hasAgentSecret === "function") {
        return store.hasAgentSecret(app, clientId);
      }
      return (await store.getAgentSecret(app, clientId)) !== null;
    },
    listAgentIds: async (app) => getStore().listAgentIds(app),
    revokeAgentSecret: async (app, clientId) => getStore().revokeAgentSecret(app, clientId),
  };
}
import {
  createDefaultMediaServices,
  createPremiereAgentInvoker,
  createPremiereMcpServer,
} from "./index.js";

const DEFAULT_CLIENT_ID = "mcp-client";

export interface CliConfig {
  clientId: string;
  discoveryFilePath?: string;
}

function readOptionValue(argv: string[], index: number, flag: string): [string, number] {
  const token = argv[index] ?? "";
  if (token === flag) {
    const next = argv[index + 1];
    if (next === undefined || next.length === 0) {
      throw new Error(`Missing value for ${flag}`);
    }
    return [next, index + 1];
  }
  const value = token.slice(flag.length + 1);
  if (value.length === 0) {
    throw new Error(`Missing value for ${flag}`);
  }
  return [value, index];
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv): CliConfig {
  let rawClientId = env.PULSE_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID;
  let discoveryFilePath = env.PULSE_DISCOVERY_FILE?.trim() || undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--client-id" || arg.startsWith("--client-id=")) {
      const [val, nextIdx] = readOptionValue(argv, i, "--client-id");
      rawClientId = val;
      i = nextIdx;
    } else if (arg === "--discovery-file" || arg.startsWith("--discovery-file=")) {
      const [val, nextIdx] = readOptionValue(argv, i, "--discovery-file");
      discoveryFilePath = val;
      i = nextIdx;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const parsedClientId = ClientIdSchema.safeParse(rawClientId);
  if (!parsedClientId.success) {
    throw new Error(
      `Invalid clientId '${rawClientId}': ${parsedClientId.error.issues.map((x) => x.message).join("; ")}`,
    );
  }

  return discoveryFilePath !== undefined
    ? { clientId: parsedClientId.data, discoveryFilePath }
    : { clientId: parsedClientId.data };
}

async function main(): Promise<void> {
  const config = parseCliArgs(process.argv.slice(2), process.env);
  const secretStore = createLazyPlatformSecretStore();
  const client = new PulseAgentClient({
    app: "premiere",
    clientId: config.clientId,
    secretStore,
    ...(config.discoveryFilePath !== undefined
      ? { discoveryFilePath: config.discoveryFilePath }
      : {}),
  });

  const invoker = createPremiereAgentInvoker({ client });
  const mediaServices = createDefaultMediaServices(process.env);
  const server = createPremiereMcpServer({ invoker, mediaServices });
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await Promise.allSettled([server.close(), client.disconnect()]);
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.stdin.once("end", () => {
    void shutdown();
  });
  process.stdin.once("close", () => {
    void shutdown();
  });

  await server.connect(transport);
  const previousOnClose = transport.onclose;
  transport.onclose = () => {
    previousOnClose?.();
    void shutdown();
  };
}

function resolveRealPathSafe(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isEntryModule(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  const resolvedEntry = resolveRealPathSafe(entryPath);
  const resolvedSelf = resolveRealPathSafe(fileURLToPath(import.meta.url));
  if (process.platform === "win32") {
    return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
  }
  return resolvedEntry === resolvedSelf;
}

if (isEntryModule()) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[pulse-premiere-mcp] ${message}\n`);
    process.exit(1);
  });
}
