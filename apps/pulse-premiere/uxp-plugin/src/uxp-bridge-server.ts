import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { Socket } from "node:net";
import {
  resolvePremiereMethodTier,
  scanLocalPremiereAssets,
  type LocalAssetScanOptions,
} from "@pulse/premiere-cep-plugin";
import {
  LiveContextSummarySchema,
  PREMIERE_METHODS,
  PULSE_EVENTS,
  PremiereCaptureFrameParamsSchema,
  PremiereCaptureFrameResultSchema,
  PremiereListInstalledAssetsParamsSchema,
  PremiereListInstalledAssetsResultSchema,
  PulseError,
  UXP_BRIDGE_PROTOCOL_VERSION,
  UxpBridgeMessageSchema,
  type ActionLogEntry,
  type ApprovalDecision,
  type ApprovalRequest,
  type ExecutionContext,
  type HostAdapter,
  type HostCapabilities,
  type LiveContextSummary,
  type PremiereInstalledAsset,
  type PulseErrorCode,
  type UxpAuthMessage,
  type UxpBridgeMessage,
  type UxpChallengeMessage,
  type UxpErrorMessage,
  type UxpHelloMessage,
  type UxpPanelCommand,
  type UxpPanelStateMessage,
  type UxpPanelStateSnapshot,
  type UxpReadyMessage,
  type UxpRpcRequestMessage,
  type UxpRpcResponseMessage,
} from "@pulse/protocol";
import {
  DEFAULT_PORTS,
  PulsePanelServer,
  createPairingBundle,
  getDefaultVisionHandoffDir,
  writeVisionHandoffFile,
  type SecretStore,
} from "@pulse/security";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  getDefaultUxpBridgeSessionPath,
  removeUxpBridgeSession,
  writeUxpBridgeSession,
} from "./uxp-bridge-session.js";
import { computeUxpBridgeMac, encodeBase64Url, verifyUxpBridgeMac } from "./uxp-crypto.js";

const APP_ID = "premiere" as const;
const LOOPBACK_HOST = "127.0.0.1" as const;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const AUTH_INVALID_CLOSE_CODE = 4002;
const HANDSHAKE_TIMEOUT_CLOSE_CODE = 4008;
const CLOSE_GRACE_MS = 200;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_ACTION_LOGS = 500;

export const DEFAULT_UXP_BRIDGE_PORT = 19423;

export interface PulseUxpBridgeOptions {
  secretStore: SecretStore;
  port?: number;
  bridgePort?: number;
  discoveryFilePath?: string;
  sessionFilePath?: string;
  visionHandoffDir?: string;
  localAssetScanOptions?: LocalAssetScanOptions;
  confirmMutations?: boolean;
  allowDestructive?: boolean;
  approvalTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  rpcTimeoutMs?: number;
  maxActionLogs?: number;
  now?: () => number;
}

export interface PulseUxpBridgeStatus {
  panelPort: number;
  bridgePort: number;
  sessionFilePath: string;
  uxpPanelConnected: boolean;
  hostVersion: string | null;
  connectedAgents: string[];
}

type BridgeSocketPhase =
  | {
      phase: "awaiting_hello";
      handshakeTimer: ReturnType<typeof setTimeout>;
    }
  | {
      phase: "awaiting_auth";
      handshakeTimer: ReturnType<typeof setTimeout>;
      expectedPanelMac: string;
      hostVersion: string;
      capabilities: HostCapabilities;
    }
  | {
      phase: "ready";
      sessionId: string;
      hostVersion: string;
      capabilities: HostCapabilities;
    };

interface PendingRpcEntry {
  ws: WebSocket;
  resolve: (value: unknown) => void;
  reject: (err: PulseError) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface DeferredApproval {
  request: ApprovalRequest;
  settled: boolean;
  resolve: (decision: ApprovalDecision) => void;
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function hasNonEmptyOriginHeader(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.length > 0) {
    return true;
  }
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === "origin" && (req.rawHeaders[i + 1]?.length ?? 0) > 0) {
      return true;
    }
  }
  return false;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function narrowRecordDetails(details: unknown): Record<string, unknown> | undefined {
  if (typeof details === "object" && details !== null && !Array.isArray(details)) {
    return details as Record<string, unknown>;
  }
  return undefined;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return String(err);
}

function sendJson(ws: WebSocket, payload: UxpBridgeMessage): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState !== WebSocket.OPEN) {
      resolve();
      return;
    }
    try {
      ws.send(JSON.stringify(payload), () => resolve());
    } catch {
      resolve();
    }
  });
}

function closeSocketGracefully(ws: WebSocket, code: number, reason: string): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      ws.terminate();
      finish();
    }, CLOSE_GRACE_MS);
    timer.unref?.();

    ws.once("close", finish);
    try {
      ws.close(code, reason);
    } catch {
      ws.terminate();
      finish();
    }
  });
}

function extractLiveContextPayload(payload: unknown): LiveContextSummary | null {
  const direct = LiveContextSummarySchema.safeParse(payload);
  if (direct.success) {
    return direct.data;
  }
  if (typeof payload === "object" && payload !== null && "liveContext" in payload) {
    const nested = LiveContextSummarySchema.safeParse(
      (payload as { liveContext?: unknown }).liveContext,
    );
    if (nested.success) {
      return nested.data;
    }
  }
  return null;
}

/**
 * Local Node.js sidecar bridge connecting external MCP agents (`PulsePanelServer` on
 * `127.0.0.1:19421`) to the sandboxed Adobe Premiere Pro 25.6+ UXP panel (`127.0.0.1:19423`)
 * over a mutually HMAC-SHA256 authenticated loopback WebSocket.
 */
export class PulseUxpBridge {
  private readonly secretStore: SecretStore;
  private readonly requestedPanelPort: number;
  private readonly requestedBridgePort: number;
  private readonly sessionFilePath: string;
  private readonly visionHandoffDir: string;
  private readonly localAssetScanOptions?: LocalAssetScanOptions;
  private readonly handshakeTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly maxActionLogs: number;
  private readonly now: () => number;

  private readonly panelServer: PulsePanelServer;
  private readonly bridgeSockets = new Set<WebSocket>();
  private readonly socketPhases = new Map<WebSocket, BridgeSocketPhase>();
  private readonly socketQueues = new WeakMap<WebSocket, Promise<void>>();
  private readonly pendingRpcs = new Map<string, PendingRpcEntry>();
  private readonly approvalQueue: DeferredApproval[] = [];

  private bridgeHttpServer: HttpServer | null = null;
  private bridgeWss: WebSocketServer | null = null;
  private boundBridgePort: number | null = null;
  private boundPanelPort: number | null = null;
  private bridgeSecret: Buffer | null = null;
  private bridgeSecretBase64Url: string | null = null;
  private activeUxpSocket: WebSocket | null = null;
  private uxpHostVersion: string | null = null;
  private uxpCapabilities: HostCapabilities | null = null;
  private unsubscribeLogs: (() => void) | null = null;
  private unsubscribeClients: (() => void) | null = null;
  private sessionFileWritten = false;
  private running = false;
  private snapshot: UxpPanelStateSnapshot;

  constructor(options: PulseUxpBridgeOptions) {
    this.secretStore = options.secretStore;
    this.requestedPanelPort = options.port ?? DEFAULT_PORTS.premiere;
    this.requestedBridgePort = options.bridgePort ?? DEFAULT_UXP_BRIDGE_PORT;
    this.sessionFilePath = options.sessionFilePath ?? getDefaultUxpBridgeSessionPath();
    this.visionHandoffDir = options.visionHandoffDir ?? getDefaultVisionHandoffDir();
    this.localAssetScanOptions = options.localAssetScanOptions;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs !== undefined &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? Math.floor(options.handshakeTimeoutMs)
        : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.rpcTimeoutMs =
      options.rpcTimeoutMs !== undefined &&
      Number.isFinite(options.rpcTimeoutMs) &&
      options.rpcTimeoutMs > 0
        ? Math.floor(options.rpcTimeoutMs)
        : DEFAULT_RPC_TIMEOUT_MS;
    this.maxActionLogs =
      options.maxActionLogs !== undefined &&
      Number.isInteger(options.maxActionLogs) &&
      options.maxActionLogs > 0
        ? options.maxActionLogs
        : DEFAULT_MAX_ACTION_LOGS;
    this.now = options.now ?? (() => Date.now());

    const bridgeAdapter: HostAdapter = {
      getCapabilities: () => this.getHostCapabilities(),
      execute: <TParams, TResult>(method: string, params: TParams, ctx: ExecutionContext) =>
        this.executeOnUxpHost<TParams, TResult>(method, params, ctx),
    };

    this.panelServer = new PulsePanelServer({
      app: APP_ID,
      adapter: bridgeAdapter,
      secretStore: this.secretStore,
      port: this.requestedPanelPort,
      discoveryFilePath: options.discoveryFilePath,
      confirmMutations: options.confirmMutations,
      allowDestructive: options.allowDestructive,
      approvalTimeoutMs: options.approvalTimeoutMs,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      approvalGate: (request) => this.enqueueApproval(request),
      resolveMethodTier: (method, params) => resolvePremiereMethodTier(method, params),
      now: this.now,
    });

    const policy = this.panelServer.getSecurityPolicy();
    this.snapshot = {
      connectionState: "offline",
      port: null,
      bridgePort: null,
      connectedClients: [],
      pairedClients: [],
      capabilities: null,
      actionLogs: [],
      liveContext: null,
      pendingApproval: null,
      confirmMutations: policy.confirmMutations,
      allowDestructive: policy.allowDestructive,
      approveAllUntil: policy.approveAllUntil,
      activePairing: null,
      lastError: null,
    };
  }

  getStatus(): PulseUxpBridgeStatus {
    return {
      panelPort: this.boundPanelPort ?? 0,
      bridgePort: this.boundBridgePort ?? 0,
      sessionFilePath: this.sessionFilePath,
      uxpPanelConnected:
        this.activeUxpSocket !== null && this.activeUxpSocket.readyState === WebSocket.OPEN,
      hostVersion: this.uxpHostVersion,
      connectedAgents: this.panelServer.getConnectedClientIds(),
    };
  }

  getSnapshot(): UxpPanelStateSnapshot {
    return this.snapshot;
  }

  private syncPolicyPatch(): Pick<
    UxpPanelStateSnapshot,
    "confirmMutations" | "allowDestructive" | "approveAllUntil"
  > {
    const policy = this.panelServer.getSecurityPolicy();
    return {
      confirmMutations: policy.confirmMutations,
      allowDestructive: policy.allowDestructive,
      approveAllUntil: policy.approveAllUntil,
    };
  }

  private updateSnapshot(patch: Partial<UxpPanelStateSnapshot>): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
    };
    this.pushPanelState();
  }

  private pushPanelState(targetSocket?: WebSocket): void {
    const ws = targetSocket ?? this.activeUxpSocket;
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const msg: UxpPanelStateMessage = {
      type: "uxp_panel_state",
      snapshot: this.snapshot,
    };
    void sendJson(ws, msg);
  }

  private async getHostCapabilities(): Promise<HostCapabilities> {
    if (this.uxpCapabilities !== null) {
      return this.uxpCapabilities;
    }
    return {
      app: APP_ID,
      hostVersion: this.uxpHostVersion ?? "25.6.0",
      adapterKind: "uxp",
      supportsAtomicUndoGroup: true,
      supportsSequenceSnapshot: true,
      canEnumerateInstalledEffects: false,
      canCaptureFrame: false,
    };
  }

  private requireActiveUxpSocket(): WebSocket {
    const ws = this.activeUxpSocket;
    if (!this.running || ws === null || ws.readyState !== WebSocket.OPEN) {
      throw new PulseError(
        "ERR_HOST_UNREACHABLE",
        "No Premiere Pro UXP panel is connected to PulseUxpBridge",
      );
    }
    return ws;
  }

  private sendUxpRpc(method: string, params: unknown, ctx: ExecutionContext): Promise<unknown> {
    if (ctx.signal?.aborted) {
      return Promise.reject(new PulseError("ERR_TIMEOUT", `UXP RPC "${method}" was aborted`));
    }

    const ws = this.requireActiveUxpSocket();
    const id = randomUUID();

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pendingRpcs.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          this.pendingRpcs.delete(id);
        }
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new PulseError("ERR_TIMEOUT", `Premiere Pro UXP call "${method}" timed out`));
      }, this.rpcTimeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (ctx.signal) {
        const onAbort = () => {
          cleanup();
          reject(new PulseError("ERR_TIMEOUT", `Premiere Pro UXP call "${method}" was aborted`));
        };
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => ctx.signal?.removeEventListener("abort", onAbort);
      }

      this.pendingRpcs.set(id, {
        ws,
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
        cleanupAbort,
      });

      const frame: UxpRpcRequestMessage = {
        type: "uxp_rpc_request",
        id,
        method,
        params: params === undefined ? {} : params,
        ctx: {
          requestId: ctx.requestId,
          clientId: ctx.clientId,
          tier: ctx.tier,
        },
      };

      try {
        ws.send(JSON.stringify(frame), (err) => {
          if (err) {
            const entry = this.pendingRpcs.get(id);
            entry?.reject(
              new PulseError(
                "ERR_HOST_UNREACHABLE",
                "Failed to forward RPC to Premiere Pro UXP panel",
              ),
            );
          }
        });
      } catch {
        const entry = this.pendingRpcs.get(id);
        entry?.reject(
          new PulseError("ERR_HOST_UNREACHABLE", "Failed to forward RPC to Premiere Pro UXP panel"),
        );
      }
    });
  }

  private rejectPendingRpcsForSocket(ws: WebSocket | null): void {
    for (const [, entry] of [...this.pendingRpcs]) {
      if (ws === null || entry.ws === ws) {
        entry.reject(
          new PulseError(
            "ERR_HOST_UNREACHABLE",
            "Premiere Pro UXP panel disconnected while RPC was in progress",
          ),
        );
      }
    }
  }

  private async executeOnUxpHost<TParams, TResult>(
    method: string,
    params: TParams,
    ctx: ExecutionContext,
  ): Promise<TResult> {
    // Always verify a UXP panel is connected before servicing any RPC
    this.requireActiveUxpSocket();

    if (method === PREMIERE_METHODS.LIST_INSTALLED_ASSETS) {
      return (await this.executeListInstalledAssets(params, ctx)) as TResult;
    }

    if (method === PREMIERE_METHODS.CAPTURE_FRAME) {
      return (await this.executeCaptureFrame(params, ctx)) as TResult;
    }

    return (await this.sendUxpRpc(method, params, ctx)) as TResult;
  }

  private async executeListInstalledAssets(
    rawParams: unknown,
    ctx: ExecutionContext,
  ): Promise<unknown> {
    const parsedParams = PremiereListInstalledAssetsParamsSchema.safeParse(rawParams ?? {});
    if (!parsedParams.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Invalid parameters for ${PREMIERE_METHODS.LIST_INSTALLED_ASSETS}`,
        { issues: parsedParams.error.issues },
      );
    }

    const params = parsedParams.data;
    const kindFilter = params.kinds ? new Set(params.kinds) : null;
    const needUxp =
      !kindFilter ||
      kindFilter.has("video_effect") ||
      kindFilter.has("audio_effect") ||
      kindFilter.has("video_transition") ||
      kindFilter.has("audio_transition");
    const needMogrt = !kindFilter || kindFilter.has("mogrt");
    const needLuts = !kindFilter || kindFilter.has("lut");
    const needPresets = !kindFilter || kindFilter.has("preset");
    const needLocal = needMogrt || needLuts || needPresets;

    const assets: PremiereInstalledAsset[] = [];
    const warnings: string[] = [];

    if (needUxp) {
      try {
        const uxpParams: Record<string, unknown> = {};
        if (params.kinds) {
          uxpParams.kinds = params.kinds;
        }
        if (params.search) {
          uxpParams.search = params.search;
        }
        const rawUxp = await this.sendUxpRpc(
          PREMIERE_METHODS.LIST_INSTALLED_ASSETS,
          uxpParams,
          ctx,
        );
        const parsedUxp = PremiereListInstalledAssetsResultSchema.safeParse(rawUxp);
        if (!parsedUxp.success) {
          throw new PulseError(
            "ERR_HOST_EXECUTION",
            "Premiere Pro UXP returned invalid installed assets payload",
            { issues: parsedUxp.error.issues },
          );
        }
        assets.push(...parsedUxp.data.assets);
        warnings.push(...parsedUxp.data.warnings);
      } catch (err) {
        if (err instanceof PulseError && err.code === "ERR_UNSUPPORTED" && needLocal) {
          warnings.push(err.message);
        } else {
          throw err;
        }
      }
    }

    if (needLocal) {
      const localScan = await scanLocalPremiereAssets({
        ...this.localAssetScanOptions,
        includeMogrt: (this.localAssetScanOptions?.includeMogrt ?? true) && needMogrt,
        includeLuts: (this.localAssetScanOptions?.includeLuts ?? true) && needLuts,
        includePresets: (this.localAssetScanOptions?.includePresets ?? true) && needPresets,
        includeMogrtControls: params.includeMogrtControls,
      });
      assets.push(...localScan.assets);
      warnings.push(...localScan.warnings);
    }

    const searchNeedle = params.search?.trim().toLowerCase() ?? "";
    const filtered = assets.filter((asset) => {
      if (kindFilter && !kindFilter.has(asset.kind)) {
        return false;
      }
      if (searchNeedle.length > 0) {
        const haystack = [asset.name, asset.matchName ?? "", asset.category ?? "", asset.path ?? ""]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchNeedle)) {
          return false;
        }
      }
      return true;
    });

    const totalCount = filtered.length;
    const limited =
      params.maxResults !== undefined ? filtered.slice(0, params.maxResults) : filtered;

    const validated = PremiereListInstalledAssetsResultSchema.safeParse({
      assets: limited,
      totalCount,
      warnings,
    });
    if (!validated.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Merged installed assets payload failed validation",
        { issues: validated.error.issues },
      );
    }
    return validated.data;
  }

  private async executeCaptureFrame(rawParams: unknown, ctx: ExecutionContext): Promise<unknown> {
    const parsedParams = PremiereCaptureFrameParamsSchema.safeParse(rawParams ?? {});
    if (!parsedParams.success) {
      throw new PulseError(
        "ERR_INVALID_PARAMS",
        `Invalid parameters for ${PREMIERE_METHODS.CAPTURE_FRAME}`,
        { issues: parsedParams.error.issues },
      );
    }

    const params = parsedParams.data;
    const forwardParams: Record<string, unknown> = {
      format: params.format,
      transferMode: "inline",
      ...(params.sequenceId !== undefined ? { sequenceId: params.sequenceId } : {}),
      ...(params.timeSec !== undefined ? { timeSec: params.timeSec } : {}),
    };

    const rawUxp = await this.sendUxpRpc(PREMIERE_METHODS.CAPTURE_FRAME, forwardParams, ctx);
    const parsedUxp = PremiereCaptureFrameResultSchema.safeParse(rawUxp);
    if (!parsedUxp.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Premiere Pro UXP returned invalid capture_frame payload",
        { issues: parsedUxp.error.issues },
      );
    }

    if (params.transferMode !== "file") {
      return parsedUxp.data;
    }

    if (!parsedUxp.data.base64) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "Premiere Pro UXP capture_frame result did not include inline PNG bytes for file handoff",
      );
    }

    const pngBytes = Buffer.from(parsedUxp.data.base64, "base64");
    const handoff = await writeVisionHandoffFile(pngBytes, {
      handoffDir: this.visionHandoffDir,
      extension: "png",
      sweepStale: true,
    });

    const { base64: _omittedBase64, ...rest } = parsedUxp.data;
    const fileResult = {
      ...rest,
      framePath: handoff.framePath,
      sha256: handoff.sha256,
      byteLength: handoff.byteLength,
    };

    const validated = PremiereCaptureFrameResultSchema.safeParse(fileResult);
    if (!validated.success) {
      throw new PulseError(
        "ERR_HOST_EXECUTION",
        "File-mode capture_frame result failed validation",
        { issues: validated.error.issues },
      );
    }
    return validated.data;
  }

  private enqueueApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (!this.running) {
      return Promise.resolve("reject");
    }

    return new Promise<ApprovalDecision>((resolve) => {
      const entry: DeferredApproval = {
        request,
        settled: false,
        resolve,
      };
      this.approvalQueue.push(entry);
      if (this.snapshot.pendingApproval === null) {
        this.updateSnapshot({ pendingApproval: request });
      }
    });
  }

  private settleApprovalEntry(entry: DeferredApproval, decision: ApprovalDecision): void {
    if (entry.settled) {
      return;
    }
    entry.settled = true;
    entry.resolve(decision);
  }

  private dismissApprovals(predicate: (entry: DeferredApproval) => boolean): boolean {
    let removed = false;
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      const entry = this.approvalQueue[i];
      if (entry && predicate(entry)) {
        this.approvalQueue.splice(i, 1);
        this.settleApprovalEntry(entry, "reject");
        removed = true;
      }
    }
    return removed;
  }

  private clearAllApprovals(): void {
    for (const entry of this.approvalQueue.splice(0)) {
      this.settleApprovalEntry(entry, "reject");
    }
  }

  private handleActionLog(entry: ActionLogEntry): void {
    let nextPending = this.snapshot.pendingApproval;
    if (entry.status !== "running") {
      const removed = this.dismissApprovals((item) => item.request.requestId === entry.id);
      if (removed) {
        nextPending = this.approvalQueue[0]?.request ?? null;
      }
    }

    const existingIndex = this.snapshot.actionLogs.findIndex((item) => item.id === entry.id);
    let nextLogs: ActionLogEntry[];
    if (existingIndex >= 0) {
      nextLogs = [...this.snapshot.actionLogs];
      nextLogs[existingIndex] = entry;
    } else {
      nextLogs = [...this.snapshot.actionLogs, entry];
    }

    if (nextLogs.length > this.maxActionLogs) {
      nextLogs = nextLogs.slice(-this.maxActionLogs);
    }

    this.updateSnapshot({
      actionLogs: nextLogs,
      pendingApproval: nextPending,
      ...this.syncPolicyPatch(),
    });
  }

  private handleConnectedClientsChange(clientIds: string[]): void {
    if (!this.running) {
      return;
    }
    this.updateSnapshot({
      connectedClients: clientIds,
      connectionState: clientIds.length > 0 ? "connected" : "listening",
    });
  }

  private async handlePanelCommand(cmd: UxpPanelCommand): Promise<void> {
    switch (cmd.command) {
      case "start_pairing": {
        const bundle = await createPairingBundle({
          app: APP_ID,
          clientId: cmd.clientId,
          nowMs: this.now(),
        });
        try {
          await this.secretStore.saveAgentSecret(APP_ID, cmd.clientId, bundle.secret);
        } catch (err) {
          this.updateSnapshot({ lastError: formatErrorMessage(err) });
          return;
        } finally {
          bundle.secret.fill(0);
        }

        const pairedClients = await this.secretStore.listAgentIds(APP_ID).catch(() => []);
        this.updateSnapshot({
          pairedClients,
          activePairing: {
            clientId: cmd.clientId,
            pin: bundle.pin,
            pairingKey: bundle.pairingKey,
            expiresAt: bundle.expiresAt,
          },
          lastError: null,
        });
        return;
      }

      case "cancel_pairing": {
        this.updateSnapshot({ activePairing: null });
        return;
      }

      case "revoke_client": {
        this.dismissApprovals((entry) => entry.request.clientId === cmd.clientId);
        await this.panelServer.revokeClient(cmd.clientId);
        const pairedClients = await this.secretStore.listAgentIds(APP_ID).catch(() => []);
        const connectedClients = this.panelServer.getConnectedClientIds();
        const activePairing =
          this.snapshot.activePairing?.clientId === cmd.clientId
            ? null
            : this.snapshot.activePairing;
        this.updateSnapshot({
          connectionState: connectedClients.length > 0 ? "connected" : "listening",
          pairedClients,
          connectedClients,
          activePairing,
          pendingApproval: this.approvalQueue[0]?.request ?? null,
          lastError: null,
          ...this.syncPolicyPatch(),
        });
        return;
      }

      case "resolve_approval": {
        const idx = this.approvalQueue.findIndex(
          (entry) => entry.request.requestId === cmd.requestId,
        );
        if (idx < 0) {
          return;
        }
        const [entry] = this.approvalQueue.splice(idx, 1);
        if (!entry) {
          return;
        }
        this.settleApprovalEntry(entry, cmd.decision);
        this.updateSnapshot({
          pendingApproval: this.approvalQueue[0]?.request ?? null,
          ...this.syncPolicyPatch(),
        });
        return;
      }

      case "set_confirm_mutations": {
        this.panelServer.setConfirmMutations(cmd.enabled);
        this.updateSnapshot(this.syncPolicyPatch());
        return;
      }

      case "set_allow_destructive": {
        this.panelServer.setAllowDestructive(cmd.enabled);
        this.updateSnapshot(this.syncPolicyPatch());
        return;
      }

      case "approve_all_window": {
        this.panelServer.grantFiveMinuteApproval();
        this.updateSnapshot(this.syncPolicyPatch());
        return;
      }

      case "clear_logs": {
        this.updateSnapshot({ actionLogs: [] });
        return;
      }

      case "scan_assets": {
        try {
          await scanLocalPremiereAssets(this.localAssetScanOptions);
          this.updateSnapshot({ lastError: null });
        } catch (err) {
          this.updateSnapshot({ lastError: formatErrorMessage(err) });
        }
        return;
      }
    }
  }

  private handleBridgeConnection(ws: WebSocket): void {
    this.bridgeSockets.add(ws);
    this.socketQueues.set(ws, Promise.resolve());

    const handshakeTimer = setTimeout(() => {
      const state = this.socketPhases.get(ws);
      if (!state || state.phase === "ready") {
        return;
      }
      this.cleanupBridgeSocketState(ws);
      const errMsg: UxpErrorMessage = {
        type: "uxp_error",
        code: "ERR_TIMEOUT",
        message: "UXP bridge handshake timed out",
      };
      void sendJson(ws, errMsg).finally(() =>
        closeSocketGracefully(ws, HANDSHAKE_TIMEOUT_CLOSE_CODE, "ERR_TIMEOUT"),
      );
    }, this.handshakeTimeoutMs);
    handshakeTimer.unref?.();

    this.socketPhases.set(ws, { phase: "awaiting_hello", handshakeTimer });

    ws.on("close", () => {
      this.cleanupBridgeSocketState(ws);
      this.bridgeSockets.delete(ws);
      if (this.activeUxpSocket === ws) {
        this.activeUxpSocket = null;
        this.uxpHostVersion = null;
        this.uxpCapabilities = null;
        this.rejectPendingRpcsForSocket(ws);
        this.updateSnapshot({ capabilities: null });
      }
    });

    ws.on("error", () => {
      this.cleanupBridgeSocketState(ws);
    });

    ws.on("message", (data) => {
      const prev = this.socketQueues.get(ws) ?? Promise.resolve();
      const next = prev.then(() => this.handleBridgeMessage(ws, data)).catch(() => undefined);
      this.socketQueues.set(ws, next);
    });
  }

  private cleanupBridgeSocketState(ws: WebSocket): void {
    const state = this.socketPhases.get(ws);
    if (!state) {
      return;
    }
    this.socketPhases.delete(ws);
    if (state.phase === "awaiting_hello" || state.phase === "awaiting_auth") {
      clearTimeout(state.handshakeTimer);
    }
  }

  private async failBridgeHandshake(
    ws: WebSocket,
    code: PulseErrorCode,
    message: string,
    closeCode = AUTH_INVALID_CLOSE_CODE,
  ): Promise<void> {
    this.cleanupBridgeSocketState(ws);
    const errFrame: UxpErrorMessage = { type: "uxp_error", code, message };
    await sendJson(ws, errFrame);
    await closeSocketGracefully(ws, closeCode, code);
  }

  private async handleBridgeMessage(ws: WebSocket, data: RawData): Promise<void> {
    if (!this.running || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const state = this.socketPhases.get(ws);
    if (!state) {
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawDataToString(data));
    } catch {
      if (state.phase !== "ready") {
        await this.failBridgeHandshake(ws, "ERR_AUTH_INVALID", "Malformed UXP bridge frame");
      }
      return;
    }

    const parsed = UxpBridgeMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      if (state.phase !== "ready") {
        await this.failBridgeHandshake(ws, "ERR_AUTH_INVALID", "Invalid UXP bridge protocol frame");
      }
      return;
    }

    const msg = parsed.data;

    if (state.phase === "awaiting_hello") {
      if (msg.type !== "uxp_hello") {
        await this.failBridgeHandshake(
          ws,
          "ERR_AUTH_INVALID",
          "Expected uxp_hello handshake frame",
        );
        return;
      }
      await this.handleBridgeHello(ws, state, msg);
      return;
    }

    if (state.phase === "awaiting_auth") {
      if (msg.type !== "uxp_auth") {
        await this.failBridgeHandshake(ws, "ERR_AUTH_INVALID", "Expected uxp_auth handshake frame");
        return;
      }
      await this.handleBridgeAuth(ws, state, msg);
      return;
    }

    // Authenticated ready phase
    if (msg.type === "uxp_rpc_response") {
      this.handleUxpRpcResponse(ws, msg);
      return;
    }

    if (msg.type === "uxp_panel_command") {
      await this.handlePanelCommand(msg.command);
      return;
    }

    if (msg.type === "uxp_event") {
      if (msg.event === PULSE_EVENTS.LIVE_CONTEXT_UPDATED || msg.event === "live_context_changed") {
        const summary = extractLiveContextPayload(msg.payload);
        if (summary !== null) {
          this.updateSnapshot({ liveContext: summary });
          await this.panelServer
            .broadcastNotification(PULSE_EVENTS.LIVE_CONTEXT_UPDATED, { liveContext: summary })
            .catch(() => undefined);
        }
        return;
      }

      const payloadRecord = narrowRecordDetails(msg.payload);
      await this.panelServer.broadcastNotification(msg.event, payloadRecord).catch(() => undefined);
    }
  }

  private async handleBridgeHello(
    ws: WebSocket,
    state: Extract<BridgeSocketPhase, { phase: "awaiting_hello" }>,
    msg: UxpHelloMessage,
  ): Promise<void> {
    const secretB64u = this.bridgeSecretBase64Url;
    if (secretB64u === null) {
      await this.failBridgeHandshake(ws, "ERR_HOST_EXECUTION", "Bridge secret unavailable");
      return;
    }

    let bridgeNonce: string;
    let bridgeMac: string;
    let expectedPanelMac: string;
    try {
      bridgeNonce = encodeBase64Url(randomBytes(24));
      bridgeMac = computeUxpBridgeMac(
        secretB64u,
        "pulse-uxp-bridge-v1",
        msg.panelNonce,
        bridgeNonce,
      );
      expectedPanelMac = computeUxpBridgeMac(
        secretB64u,
        "pulse-uxp-panel-v1",
        msg.panelNonce,
        bridgeNonce,
      );
    } catch {
      await this.failBridgeHandshake(ws, "ERR_AUTH_INVALID", "UXP bridge handshake failed");
      return;
    }

    this.socketPhases.set(ws, {
      phase: "awaiting_auth",
      handshakeTimer: state.handshakeTimer,
      expectedPanelMac,
      hostVersion: msg.hostVersion,
      capabilities: msg.capabilities,
    });

    const challenge: UxpChallengeMessage = {
      type: "uxp_challenge",
      protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
      bridgeNonce,
      bridgeMac,
    };
    await sendJson(ws, challenge);
  }

  private async handleBridgeAuth(
    ws: WebSocket,
    state: Extract<BridgeSocketPhase, { phase: "awaiting_auth" }>,
    msg: UxpAuthMessage,
  ): Promise<void> {
    if (!verifyUxpBridgeMac(state.expectedPanelMac, msg.panelMac)) {
      await this.failBridgeHandshake(
        ws,
        "ERR_AUTH_INVALID",
        "UXP panel MAC verification failed",
        AUTH_INVALID_CLOSE_CODE,
      );
      return;
    }

    clearTimeout(state.handshakeTimer);
    const sessionId = randomUUID();

    // Replace any previously connected UXP panel socket cleanly
    const previousSocket = this.activeUxpSocket;
    if (previousSocket !== null && previousSocket !== ws) {
      this.activeUxpSocket = null;
      this.rejectPendingRpcsForSocket(previousSocket);
      void closeSocketGracefully(previousSocket, 1001, "Replaced by newer UXP panel connection");
    }

    this.socketPhases.set(ws, {
      phase: "ready",
      sessionId,
      hostVersion: state.hostVersion,
      capabilities: state.capabilities,
    });
    this.activeUxpSocket = ws;
    this.uxpHostVersion = state.hostVersion;
    this.uxpCapabilities = state.capabilities;

    const ready: UxpReadyMessage = {
      type: "uxp_ready",
      protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
      sessionId,
    };
    await sendJson(ws, ready);

    if (!this.running || this.activeUxpSocket !== ws) {
      return;
    }

    this.updateSnapshot({
      capabilities: state.capabilities,
      lastError: null,
    });
  }

  private handleUxpRpcResponse(ws: WebSocket, msg: UxpRpcResponseMessage): void {
    const entry = this.pendingRpcs.get(msg.id);
    if (!entry || entry.ws !== ws) {
      return;
    }
    if (msg.ok) {
      entry.resolve(msg.result);
      return;
    }
    const err = msg.error;
    if (!err) {
      entry.reject(new PulseError("ERR_HOST_EXECUTION", "UXP RPC failed without error details"));
      return;
    }
    entry.reject(new PulseError(err.code, err.message, narrowRecordDetails(err.details)));
  }

  async start(): Promise<PulseUxpBridgeStatus> {
    if (this.running && this.boundPanelPort !== null && this.boundBridgePort !== null) {
      return this.getStatus();
    }

    const secretBuf = randomBytes(32);
    const secretB64u = encodeBase64Url(secretBuf);
    this.bridgeSecret = secretBuf;
    this.bridgeSecretBase64Url = secretB64u;

    const httpServer = createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
    });

    wss.on("connection", (ws) => {
      this.handleBridgeConnection(ws);
    });

    httpServer.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on("error", () => {
        if (!socket.destroyed) {
          socket.destroy();
        }
      });

      if (!this.running) {
        if (!socket.destroyed && socket.writable) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n", () => {
            if (!socket.destroyed) {
              socket.destroy();
            }
          });
        } else if (!socket.destroyed) {
          socket.destroy();
        }
        return;
      }

      if (!isLoopbackRemoteAddress(req.socket.remoteAddress) || hasNonEmptyOriginHeader(req)) {
        if (!socket.destroyed && socket.writable) {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => {
            if (!socket.destroyed) {
              socket.destroy();
            }
          });
        } else if (!socket.destroyed) {
          socket.destroy();
        }
        return;
      }

      if (socket.destroyed) {
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(
            new PulseError(
              "ERR_HOST_EXECUTION",
              `Failed to start UXP bridge listener on ${LOOPBACK_HOST}:${this.requestedBridgePort}`,
              undefined,
              { cause: err },
            ),
          );
        };
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        httpServer.listen(this.requestedBridgePort, LOOPBACK_HOST);
      });

      this.bridgeHttpServer = httpServer;
      this.bridgeWss = wss;

      const bridgeAddr = httpServer.address();
      if (bridgeAddr === null || typeof bridgeAddr === "string") {
        throw new PulseError("ERR_HOST_EXECUTION", "UXP bridge failed to resolve TCP port");
      }

      this.boundBridgePort = bridgeAddr.port;

      this.unsubscribeLogs?.();
      this.unsubscribeLogs = this.panelServer.onActionLog((entry) => {
        this.handleActionLog(entry);
      });
      this.unsubscribeClients?.();
      this.unsubscribeClients = this.panelServer.onConnectedClientsChange((clientIds) => {
        this.handleConnectedClientsChange(clientIds);
      });

      const startedPanel = await this.panelServer.start();
      this.boundPanelPort = startedPanel.port;

      const pairedClients = await this.secretStore.listAgentIds(APP_ID).catch(() => []);
      const connectedClients = this.panelServer.getConnectedClientIds();
      this.running = true;

      this.updateSnapshot({
        connectionState: connectedClients.length > 0 ? "connected" : "listening",
        port: startedPanel.port,
        bridgePort: bridgeAddr.port,
        connectedClients,
        pairedClients,
        lastError: null,
        ...this.syncPolicyPatch(),
      });

      await writeUxpBridgeSession(this.sessionFilePath, {
        protocolVersion: UXP_BRIDGE_PROTOCOL_VERSION,
        host: LOOPBACK_HOST,
        bridgePort: bridgeAddr.port,
        panelPort: startedPanel.port,
        secret: secretB64u,
        pid: process.pid,
        updatedAt: Math.max(0, Math.floor(this.now())),
      });
      this.sessionFileWritten = true;

      return this.getStatus();
    } catch (err) {
      await this.stop().catch(() => undefined);
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearAllApprovals();
    this.rejectPendingRpcsForSocket(null);

    this.unsubscribeLogs?.();
    this.unsubscribeLogs = null;
    this.unsubscribeClients?.();
    this.unsubscribeClients = null;

    for (const ws of [...this.socketPhases.keys()]) {
      this.cleanupBridgeSocketState(ws);
    }

    const wss = this.bridgeWss;
    const httpServer = this.bridgeHttpServer;
    this.bridgeWss = null;
    this.bridgeHttpServer = null;
    this.boundBridgePort = null;
    this.boundPanelPort = null;

    // Stop accepting new TCP connections immediately before draining active sockets.
    const httpClosePromise =
      httpServer !== null
        ? new Promise<void>((resolve) => {
            httpServer.close(() => resolve());
          })
        : Promise.resolve();

    const sockets = [...this.bridgeSockets];
    this.bridgeSockets.clear();
    this.activeUxpSocket = null;
    this.uxpHostVersion = null;
    this.uxpCapabilities = null;

    await Promise.all(sockets.map((ws) => closeSocketGracefully(ws, 1001, "Bridge shutting down")));

    if (wss !== null) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (httpServer !== null) {
      httpServer.closeAllConnections?.();
      await httpClosePromise;
    }

    await this.panelServer.stop();

    if (this.bridgeSecret !== null) {
      this.bridgeSecret.fill(0);
      this.bridgeSecret = null;
    }
    this.bridgeSecretBase64Url = null;

    if (this.sessionFileWritten) {
      this.sessionFileWritten = false;
      await removeUxpBridgeSession(this.sessionFilePath).catch(() => undefined);
    }

    this.snapshot = {
      ...this.snapshot,
      connectionState: "offline",
      port: null,
      bridgePort: null,
      connectedClients: [],
      capabilities: null,
      pendingApproval: null,
      activePairing: null,
      ...this.syncPolicyPatch(),
    };
  }
}
