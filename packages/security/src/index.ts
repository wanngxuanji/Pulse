export {
  createPairingBundle,
  redeemPairingBundle,
  type CreatePairingBundleInput,
  type PairingBundle,
  type RedeemPairingBundleInput,
  type RedeemedPairingBundle,
} from "./crypto/pairing.js";

export { ReplayGuard, type ReplayGuardOptions } from "./crypto/replay-guard.js";

export {
  decryptFrame,
  encryptFrame,
  type DecryptFrameOptions,
  type EncryptFrameOptions,
} from "./crypto/frame.js";

export {
  computeClientHandshakeMac,
  computeServerHandshakeMac,
  deriveSessionKey,
  generateHandshakeNonce,
  verifyHandshakeMac,
  type HandshakeContext,
} from "./crypto/handshake.js";

export { type SecretStore } from "./keystore/types.js";
export { MemorySecretStore } from "./keystore/memory.js";
export {
  WindowsDpapiSecretStore,
  type WindowsDpapiSecretStoreOptions,
} from "./keystore/windows-dpapi.js";
export {
  MacOsKeychainSecretStore,
  type MacOsKeychainSecretStoreOptions,
  type SecurityCommandResult,
  type SecurityCommandRunner,
} from "./keystore/macos-keychain.js";
export { createPlatformSecretStore, type PlatformSecretStoreOptions } from "./keystore/platform.js";

export {
  DEFAULT_PORTS,
  EndpointRecordSchema,
  readEndpointDiscovery,
  writeEndpointDiscovery,
  type EndpointRecord,
} from "./transport/discovery.js";

export {
  PulsePanelServer,
  type ApprovalGate,
  type PulsePanelServerOptions,
} from "./transport/panel-server.js";

export {
  PulseAgentClient,
  type AgentRequestOptions,
  type PulseAgentClientOptions,
} from "./transport/agent-client.js";

export {
  DEFAULT_VISION_HANDOFF_MAX_BYTES,
  DEFAULT_VISION_HANDOFF_TTL_MS,
  getDefaultVisionHandoffDir,
  readAndConsumeVisionHandoffFile,
  sweepStaleVisionHandoffFiles,
  writeVisionHandoffFile,
  type ReadVisionHandoffOptions,
  type SweepVisionHandoffOptions,
  type VisionHandoffWriteResult,
  type WriteVisionHandoffOptions,
} from "./transport/vision-handoff.js";
