import type { PulseAppId } from "@pulse/protocol";

export interface SecretStore {
  saveAgentSecret(app: PulseAppId, clientId: string, secret: Buffer): Promise<void>;
  getAgentSecret(app: PulseAppId, clientId: string): Promise<Buffer | null>;
  listAgentIds(app: PulseAppId): Promise<string[]>;
  revokeAgentSecret(app: PulseAppId, clientId: string): Promise<boolean>;
}
