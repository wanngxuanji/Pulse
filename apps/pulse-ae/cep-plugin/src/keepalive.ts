import type {
  AdobeCepEventBridge,
  CepEventBus,
  KeepAliveIpcHost as KeepAliveIpcHostType,
  KeepAliveRuntimeLike,
} from "@pulse/panel-ui";
import type { AePanelRuntimeSnapshot, VisibilitySource } from "./panel-runtime.js";

interface AdobeCepKeepAliveBridge extends AdobeCepEventBridge {
  evalScript(script: string, callback?: (result: string) => void): void;
  getSystemPath?(pathType: string): string;
}

type NodeRequireFn = (id: string) => unknown;

interface KeepAliveCepWindow extends Window {
  __adobe_cep__?: AdobeCepKeepAliveBridge;
  cep_node?: { require?: NodeRequireFn };
  require?: NodeRequireFn;
}

interface KeepAliveRuntimeBundle {
  AeCepHostAdapter: new (options: { evalScript: (script: string) => Promise<string> }) => unknown;
  AePanelRuntime: new (options: {
    adapter: unknown;
    secretStore: unknown;
    port: number;
    discoveryFilePath: string;
    visibilitySource?: VisibilitySource;
  }) => KeepAliveRuntimeLike<AePanelRuntimeSnapshot>;
  KeepAliveIpcHost: new <TSnapshot extends AePanelRuntimeSnapshot>(options: {
    app: "after-effects";
    runtime: KeepAliveRuntimeLike<TSnapshot>;
    bus: CepEventBus;
    approvalExtensionId?: string;
  }) => KeepAliveIpcHostType<TSnapshot>;
  createAdobeCepEventBus: (cepBridge: AdobeCepEventBridge, extensionId: string) => CepEventBus;
  CEP_EXTENSION_IDS: {
    "after-effects": {
      keepalive: string;
      panel: string;
      approval: string;
    };
  };
  createPlatformSecretStore: () => unknown;
  DEFAULT_PORTS: { "after-effects": number };
}

interface NodePathModule {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

interface NodeOsModule {
  homedir(): string;
}

function normalizeCepSystemPath(rawPath: string): string {
  const withoutScheme = /^file:\/\/\/[A-Za-z]:/i.test(rawPath)
    ? rawPath.replace(/^file:\/\/\//i, "")
    : rawPath.replace(/^file:\/\//i, "");
  try {
    return decodeURI(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

export function bootstrapAeKeepAlive(): void {
  if (typeof window === "undefined") {
    return;
  }

  const cepWindow = window as KeepAliveCepWindow;
  const cep = cepWindow.__adobe_cep__;
  const nodeRequire = cepWindow.cep_node?.require ?? cepWindow.require;

  if (!cep || typeof nodeRequire !== "function") {
    return;
  }

  try {
    const nodePath = nodeRequire("node:path") as NodePathModule;
    const nodeOs = nodeRequire("node:os") as NodeOsModule;
    const nodeProcess = nodeRequire("node:process") as {
      env: Record<string, string | undefined>;
      platform?: string;
      cwd(): string;
    };

    const rawExtPath = cep.getSystemPath?.("extension");
    const extDir = rawExtPath ? normalizeCepSystemPath(rawExtPath) : nodeProcess.cwd();
    const runtimePath = nodePath.resolve(nodePath.join(extDir, "panel-runtime.cjs"));
    const runtimeMod = nodeRequire(runtimePath) as KeepAliveRuntimeBundle;

    const dataDir =
      nodeProcess.platform === "darwin"
        ? nodePath.join(nodeOs.homedir(), "Library", "Application Support", "Pulse")
        : nodePath.join(
            nodeProcess.env.LOCALAPPDATA ?? nodePath.join(nodeOs.homedir(), "AppData", "Local"),
            "Pulse",
          );
    const discoveryFilePath = nodePath.join(dataDir, "endpoints.json");

    const evalScript = (script: string): Promise<string> =>
      new Promise<string>((resolve) => {
        cep.evalScript(script, (result) => {
          resolve(typeof result === "string" ? result : String(result ?? ""));
        });
      });

    const adapter = new runtimeMod.AeCepHostAdapter({ evalScript });
    const secretStore = runtimeMod.createPlatformSecretStore();
    const keepAliveVisibilitySource: VisibilitySource = {
      getVisibilityState: () => "visible",
      subscribe: () => () => undefined,
    };

    const runtime = new runtimeMod.AePanelRuntime({
      adapter,
      secretStore,
      port: runtimeMod.DEFAULT_PORTS["after-effects"],
      discoveryFilePath,
      visibilitySource: keepAliveVisibilitySource,
    });

    const bus = runtimeMod.createAdobeCepEventBus(
      cep,
      runtimeMod.CEP_EXTENSION_IDS["after-effects"].keepalive,
    );
    const ipcHost = new runtimeMod.KeepAliveIpcHost({
      app: "after-effects",
      runtime,
      bus,
      approvalExtensionId: runtimeMod.CEP_EXTENSION_IDS["after-effects"].approval,
    });

    ipcHost.start();
    void runtime.start().catch((err) => {
      console.error("Pulse keep-alive runtime failed to start:", err);
    });

    let stopped = false;
    const shutdown = (): void => {
      if (stopped) {
        return;
      }
      stopped = true;
      ipcHost.stop();
      void runtime.stop().catch(() => undefined);
    };

    window.addEventListener("beforeunload", shutdown);
    window.addEventListener("unload", shutdown);
  } catch (err) {
    console.error("Failed to start Pulse AE keep-alive host:", err);
  }
}

bootstrapAeKeepAlive();
