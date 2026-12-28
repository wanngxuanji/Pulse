import { AE_METHODS, PREMIERE_METHODS, PulseError, type PulseAppId } from "@pulse/protocol";
import {
  DEFAULT_PORTS,
  PulseAgentClient,
  createPlatformSecretStore,
  readEndpointDiscovery,
  redeemPairingBundle,
  type AgentRequestOptions,
  type SecretStore,
} from "@pulse/security";

export interface PairVerificationClient {
  connect(): Promise<void>;
  request<TParams, TResult>(
    method: string,
    params: TParams,
    opts?: AgentRequestOptions,
  ): Promise<TResult>;
  disconnect(): Promise<void>;
}

export interface PairVerificationClientOptions {
  app: PulseAppId;
  clientId: string;
  secretStore: SecretStore;
  discoveryFilePath?: string;
  port?: number;
}

export interface PairOptions {
  pairingKey: string;
  pin: string;
  secretStore?: SecretStore;
  secretsDir?: string;
  platform?: NodeJS.Platform;
  verify?: boolean;
  discoveryFilePath?: string;
  endpointsFile?: string;
  port?: number;
  nowMs?: number;
  verifyTimeoutMs?: number;
  verifyClientFactory?: (opts: PairVerificationClientOptions) => PairVerificationClient;
}

export interface PairResult {
  paired: true;
  app: PulseAppId;
  clientId: string;
  defaultPort: number;
  verified: boolean;
  healthCheck?: unknown;
}

/**
 * Redeems a `pulse-pair-v1.*` pairing bundle using its 6-digit PIN, stores the
 * decrypted 32-byte agent credential in `SecretStore` (Windows DPAPI or macOS Keychain by default),
 * zeroes in-memory secret bytes immediately, and optionally verifies live `health_check`.
 *
 * Security invariant: NEVER returns or prints raw secret bytes, pairing keys, or PINs.
 */
export async function runPair(options: PairOptions): Promise<PairResult> {
  if (typeof options.pairingKey !== "string" || options.pairingKey.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "Missing pairing key (--key pulse-pair-v1...)");
  }
  if (typeof options.pin !== "string" || options.pin.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "Missing 6-digit pairing PIN (--pin)");
  }

  const redeemed = await redeemPairingBundle({
    pairingKey: options.pairingKey.trim(),
    pin: options.pin.trim(),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  const secretStore =
    options.secretStore ??
    createPlatformSecretStore({
      platform: options.platform,
      ...(options.secretsDir !== undefined
        ? {
            windowsOptions: { storageDir: options.secretsDir },
            macosOptions: { indexDir: options.secretsDir },
          }
        : {}),
    });

  try {
    await secretStore.saveAgentSecret(redeemed.app, redeemed.clientId, redeemed.secret);
  } finally {
    redeemed.secret.fill(0);
  }

  let verified = false;
  let healthCheck: unknown;

  if (options.verify === true) {
    const clientFactory =
      options.verifyClientFactory ??
      ((opts: PairVerificationClientOptions) => new PulseAgentClient(opts));

    const clientOptions: PairVerificationClientOptions = {
      app: redeemed.app,
      clientId: redeemed.clientId,
      secretStore,
    };

    if (options.port !== undefined) {
      clientOptions.port = options.port;
      if (options.discoveryFilePath !== undefined) {
        clientOptions.discoveryFilePath = options.discoveryFilePath;
      }
    } else if (options.discoveryFilePath !== undefined) {
      clientOptions.discoveryFilePath = options.discoveryFilePath;
    } else if (options.endpointsFile !== undefined) {
      const discovered = await readEndpointDiscovery(options.endpointsFile, redeemed.app).catch(
        () => null,
      );
      if (discovered !== null) {
        clientOptions.discoveryFilePath = options.endpointsFile;
        clientOptions.port = discovered.port;
      } else {
        clientOptions.port = DEFAULT_PORTS[redeemed.app];
      }
    }

    const client = clientFactory(clientOptions);

    const healthMethod =
      redeemed.app === "premiere" ? PREMIERE_METHODS.HEALTH_CHECK : AE_METHODS.HEALTH_CHECK;

    try {
      await client.connect();
      healthCheck = await client.request(
        healthMethod,
        {},
        { tier: "read", timeoutMs: options.verifyTimeoutMs ?? 10_000 },
      );
      verified = true;
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  return {
    paired: true,
    app: redeemed.app,
    clientId: redeemed.clientId,
    defaultPort: DEFAULT_PORTS[redeemed.app],
    verified,
    ...(verified ? { healthCheck } : {}),
  };
}

/** Formats a sanitized summary of `runPair` with zero secret material. */
export function formatPairResult(result: PairResult): string {
  const verifyLabel = result.verified ? "verified via health_check" : "credential stored";
  return `Paired client '${result.clientId}' for ${result.app} (127.0.0.1:${result.defaultPort}) [${verifyLabel}].\n`;
}
