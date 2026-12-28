import { PulseError } from "@pulse/protocol";
import {
  MacOsKeychainSecretStore,
  type MacOsKeychainSecretStoreOptions,
} from "./macos-keychain.js";
import type { SecretStore } from "./types.js";
import { WindowsDpapiSecretStore, type WindowsDpapiSecretStoreOptions } from "./windows-dpapi.js";

export interface PlatformSecretStoreOptions {
  platform?: NodeJS.Platform;
  windowsOptions?: WindowsDpapiSecretStoreOptions;
  macosOptions?: MacOsKeychainSecretStoreOptions;
}

/**
 * Creates the native OS-backed `SecretStore` for the target platform:
 * - `win32` -> `WindowsDpapiSecretStore`
 * - `darwin` -> `MacOsKeychainSecretStore`
 * - Other platforms -> throws `PulseError("ERR_DEPENDENCY_MISSING", ...)`
 */
export function createPlatformSecretStore(options: PlatformSecretStoreOptions = {}): SecretStore {
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    return new WindowsDpapiSecretStore(options.windowsOptions);
  }

  if (platform === "darwin") {
    return new MacOsKeychainSecretStore({
      ...options.macosOptions,
      platform: options.macosOptions?.platform ?? platform,
    });
  }

  throw new PulseError(
    "ERR_DEPENDENCY_MISSING",
    `No native OS secret store is available on platform '${platform}'; supported platforms are Windows (DPAPI) and macOS (Keychain)`,
  );
}
