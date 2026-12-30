import path from "node:path";
import {
  DEFAULT_UXP_BRIDGE_PORT,
  PulseUxpBridge,
  getDefaultUxpBridgeSessionPath,
  type PulseUxpBridgeOptions,
  type PulseUxpBridgeStatus,
} from "@pulse/premiere-uxp-plugin";
import { DEFAULT_PORTS, createPlatformSecretStore, type SecretStore } from "@pulse/security";
import { resolvePulsePaths } from "../paths.js";

export interface RunUxpBridgeOptions {
  port?: number;
  bridgePort?: number;
  discoveryFilePath?: string;
  sessionFilePath?: string;
  secretStore?: SecretStore;
  secretsDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  confirmMutations?: boolean;
  allowDestructive?: boolean;
  signal?: AbortSignal;
  bridgeFactory?: (
    opts: PulseUxpBridgeOptions,
  ) => Pick<PulseUxpBridge, "start" | "stop" | "getStatus">;
  onReady?: (status: PulseUxpBridgeStatus) => void;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * Starts the local Node.js `PulseUxpBridge` sidecar for Adobe Premiere Pro 25.6+ UXP,
 * notifies `onReady` with secret-free status metadata, waits until `signal` aborts (if provided),
 * and stops the bridge cleanly so `uxp-bridge-session.json` is removed.
 */
export async function runUxpBridge(
  options: RunUxpBridgeOptions = {},
): Promise<PulseUxpBridgeStatus> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const paths = resolvePulsePaths({
    homeDir: options.homeDir,
    platform,
    env,
  });

  const secretsDir = options.secretsDir ? path.resolve(options.secretsDir) : paths.secretsDir;
  const secretStore =
    options.secretStore ??
    createPlatformSecretStore({
      platform,
      windowsOptions: { storageDir: secretsDir },
      macosOptions: { indexDir: secretsDir },
    });

  const sessionFilePath = options.sessionFilePath
    ? path.resolve(options.sessionFilePath)
    : getDefaultUxpBridgeSessionPath(paths.homeDir);
  const discoveryFilePath = options.discoveryFilePath
    ? path.resolve(options.discoveryFilePath)
    : paths.endpointsFile;

  const bridgeOptions: PulseUxpBridgeOptions = {
    secretStore,
    port: options.port ?? DEFAULT_PORTS.premiere,
    bridgePort: options.bridgePort ?? DEFAULT_UXP_BRIDGE_PORT,
    discoveryFilePath,
    sessionFilePath,
    ...(options.confirmMutations !== undefined
      ? { confirmMutations: options.confirmMutations }
      : {}),
    ...(options.allowDestructive !== undefined
      ? { allowDestructive: options.allowDestructive }
      : {}),
  };

  const bridge = options.bridgeFactory
    ? options.bridgeFactory(bridgeOptions)
    : new PulseUxpBridge(bridgeOptions);

  const status = await bridge.start();
  try {
    if (!options.signal?.aborted) {
      options.onReady?.(status);
      if (options.signal) {
        await waitForAbort(options.signal);
      }
    }
  } finally {
    await bridge.stop();
  }

  return status;
}

/** Formats a concise, secret-free human summary of a running `PulseUxpBridge`. */
export function formatUxpBridgeStatus(status: PulseUxpBridgeStatus): string {
  const lines = [
    "Pulse UXP Bridge listening:",
    `  - MCP panel server: 127.0.0.1:${status.panelPort}`,
    `  - UXP bridge socket: 127.0.0.1:${status.bridgePort}`,
    `  - Session metadata: ${status.sessionFilePath}`,
    `  - UXP panel connected: ${status.uxpPanelConnected ? "yes" : "waiting"}`,
  ];
  if (status.hostVersion) {
    lines.push(`  - Host version: ${status.hostVersion}`);
  }
  if (status.connectedAgents.length > 0) {
    lines.push(`  - Connected agents: ${status.connectedAgents.join(", ")}`);
  }
  lines.push("Press Ctrl+C to stop cleanly and remove uxp-bridge-session.json.");
  return `${lines.join("\n")}\n`;
}
