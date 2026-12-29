import { ClientIdSchema, PulseAppIdSchema, PulseError, type PulseAppId } from "@pulse/protocol";
import type { SecretStore } from "./types.js";

function assertValidApp(app: PulseAppId): void {
  if (!PulseAppIdSchema.safeParse(app).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid Pulse app id");
  }
}

function assertValidClientId(clientId: string): void {
  if (!ClientIdSchema.safeParse(clientId).success) {
    throw new PulseError("ERR_INVALID_PARAMS", "Invalid clientId");
  }
}

/** In-memory SecretStore isolated per (app, clientId) pair with defensive Buffer copies. */
export class MemorySecretStore implements SecretStore {
  private readonly secretsByApp = new Map<PulseAppId, Map<string, Buffer>>();

  async saveAgentSecret(app: PulseAppId, clientId: string, secret: Buffer): Promise<void> {
    assertValidApp(app);
    assertValidClientId(clientId);
    if (!Buffer.isBuffer(secret) || secret.length === 0) {
      throw new PulseError("ERR_INVALID_PARAMS", "Secret must be a non-empty Buffer");
    }

    let appMap = this.secretsByApp.get(app);
    if (appMap === undefined) {
      appMap = new Map<string, Buffer>();
      this.secretsByApp.set(app, appMap);
    }

    const existing = appMap.get(clientId);
    if (existing !== undefined) {
      existing.fill(0);
    }
    appMap.set(clientId, Buffer.from(secret));
  }

  async getAgentSecret(app: PulseAppId, clientId: string): Promise<Buffer | null> {
    assertValidApp(app);
    assertValidClientId(clientId);
    const stored = this.secretsByApp.get(app)?.get(clientId);
    return stored === undefined ? null : Buffer.from(stored);
  }

  async hasAgentSecret(app: PulseAppId, clientId: string): Promise<boolean> {
    assertValidApp(app);
    assertValidClientId(clientId);
    return this.secretsByApp.get(app)?.has(clientId) ?? false;
  }

  async listAgentIds(app: PulseAppId): Promise<string[]> {
    assertValidApp(app);
    const appMap = this.secretsByApp.get(app);
    return appMap === undefined ? [] : [...appMap.keys()].sort();
  }

  async revokeAgentSecret(app: PulseAppId, clientId: string): Promise<boolean> {
    assertValidApp(app);
    assertValidClientId(clientId);
    const appMap = this.secretsByApp.get(app);
    const stored = appMap?.get(clientId);
    if (appMap === undefined || stored === undefined) {
      return false;
    }
    stored.fill(0);
    appMap.delete(clientId);
    if (appMap.size === 0) {
      this.secretsByApp.delete(app);
    }
    return true;
  }
}
