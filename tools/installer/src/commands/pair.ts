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

export async function runPair(options: PairOptions): Promise<PairResult> {
  if (typeof options.pairingKey !== "string" || options.pairingKey.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "Missing pairing key (--key pulse-pair-v1...)");
  }
  if (typeof options.pin !== "string" || options.pin.trim().length === 0) {
    throw new PulseError("ERR_INVALID_PARAMS", "Missing 6-digit pairing PIN (--pin)");
  }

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

  const redeemed = await redeemPairingBundle({
    pairingKey: options.pairingKey.trim(),
    pin: options.pin.trim(),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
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

export function formatPairResult(result: PairResult): string {
  const verifyLabel = result.verified ? "verified via health_check" : "credential stored";
  return `Paired client '${result.clientId}' for ${result.app} (127.0.0.1:${result.defaultPort}) [${verifyLabel}].\n`;
}
