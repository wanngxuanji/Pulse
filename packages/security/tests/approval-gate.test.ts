import {
  ActionLogEntrySchema,
  HostCapabilitiesSchema,
  PulseError,
  type ActionLogEntry,
  type ApprovalDecision,
  type ApprovalRequest,
  type HostAdapter,
  type PulseAppId,
} from "@pulse/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  MemorySecretStore,
  PulseAgentClient,
  PulsePanelServer,
  createPairingBundle,
  redeemPairingBundle,
} from "../src/index.js";

const APP_ID: PulseAppId = "after-effects";
const FIVE_MINUTES_MS = 5 * 60 * 1000;

interface TestHarness {
  server: PulsePanelServer;
  client: PulseAgentClient;
  port: number;
  adapter: HostAdapter;
  logs: ActionLogEntry[];
  executedMethods: string[];
  setNow(ms: number): void;
  advanceNow(ms: number): void;
  secretStore: MemorySecretStore;
}

async function expectPulseError(
  fn: () => unknown | Promise<unknown>,
  expectedCode: PulseError["code"],
): Promise<PulseError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PulseError);
    const pulseErr = err as PulseError;
    expect(pulseErr.code).toBe(expectedCode);
    return pulseErr;
  }
  throw new Error(`Expected PulseError(${expectedCode}) to be thrown`);
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PulsePanelServer Confirm Mode and destructive gate", () => {
  const servers: PulsePanelServer[] = [];
  const clients: PulseAgentClient[] = [];
  const unsubscribers: Array<() => void> = [];

  async function setupHarness(opts?: {
    confirmMutations?: boolean;
    allowDestructive?: boolean;
    approvalTimeoutMs?: number;
    approvalGate?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
    resolveMethodTier?: (method: string, params?: unknown) => "read" | "mutate" | "destructive";
    initialNow?: number;
  }): Promise<TestHarness> {
    let clock = opts?.initialNow ?? 1_700_000_000_000;
    const secretStore = new MemorySecretStore();
    const bundle = await createPairingBundle({ app: APP_ID, clientId: "claude-code" });
    const redeemed = await redeemPairingBundle({ pairingKey: bundle.pairingKey, pin: bundle.pin });
    await secretStore.saveAgentSecret(APP_ID, "claude-code", redeemed.secret);
    bundle.secret.fill(0);
    redeemed.secret.fill(0);

    const executedMethods: string[] = [];
    const adapter: HostAdapter = {
      async getCapabilities() {
        return HostCapabilitiesSchema.parse({
          app: APP_ID,
          hostVersion: "25.0",
          adapterKind: "mock",
          supportsAtomicUndoGroup: true,
          supportsSequenceSnapshot: false,
          canEnumerateInstalledEffects: true,
          canCaptureFrame: true,
        });
      },
      async execute<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
        executedMethods.push(method);
        return { method, params } as TResult;
      },
    };

    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore,
      port: 0,
      confirmMutations: opts?.confirmMutations,
      allowDestructive: opts?.allowDestructive,
      approvalTimeoutMs: opts?.approvalTimeoutMs,
      approvalGate: opts?.approvalGate,
      resolveMethodTier: opts?.resolveMethodTier,
      now: () => clock,
    });
    servers.push(server);

    const logs: ActionLogEntry[] = [];
    unsubscribers.push(server.onActionLog((entry) => logs.push(entry)));

    const { port } = await server.start();
    const client = new PulseAgentClient({
      app: APP_ID,
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    return {
      server,
      client,
      port,
      adapter,
      logs,
      executedMethods,
      setNow(ms: number) {
        clock = ms;
      },
      advanceNow(ms: number) {
        clock += ms;
      },
      secretStore,
    };
  }

  afterEach(async () => {
    while (unsubscribers.length > 0) {
      unsubscribers.pop()?.();
    }
    const clientsToClose = clients.splice(0);
    await Promise.allSettled(clientsToClose.map((c) => c.disconnect()));
    const serversToStop = servers.splice(0);
    await Promise.allSettled(serversToStop.map((s) => s.stop()));
  });

  it("blocks destructive calls by default with ERR_PERMISSION_DENIED and emits blocked action log", async () => {
    const h = await setupHarness();

    expect(h.server.getSecurityPolicy()).toEqual({
      confirmMutations: false,
      allowDestructive: false,
      approveAllUntil: null,
    });

    await expectPulseError(
      () => h.client.request("ae.delete_project", {}, { tier: "destructive" }),
      "ERR_PERMISSION_DENIED",
    );

    expect(h.executedMethods).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    const blocked = ActionLogEntrySchema.parse(h.logs[0]);
    expect(blocked.status).toBe("blocked");
    expect(blocked.tier).toBe("destructive");
    expect(blocked.errorCode).toBe("ERR_PERMISSION_DENIED");
  });

  it("fails closed for destructive calls when allowDestructive is true without an approvalGate", async () => {
    const h = await setupHarness();
    h.server.setAllowDestructive(true);
    expect(h.server.getSecurityPolicy().allowDestructive).toBe(true);

    await expectPulseError(
      () => h.client.request("ae.purge_unused", {}, { tier: "destructive" }),
      "ERR_PERMISSION_DENIED",
    );
    expect(h.executedMethods).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]?.status).toBe("blocked");
    expect(h.logs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");
  });

  it("always requires approvalGate confirmation for destructive calls even when confirmMutations is false or approve_5m is active", async () => {
    let gateCalls = 0;
    const h = await setupHarness({
      confirmMutations: false,
      allowDestructive: true,
      approvalGate: async () => {
        gateCalls += 1;
        return gateCalls === 1 ? "approve_5m" : "reject";
      },
    });

    h.server.grantFiveMinuteApproval();
    expect(h.server.getSecurityPolicy().approveAllUntil).not.toBeNull();

    const res = await h.client.request("ae.purge_unused", {}, { tier: "destructive" });
    expect(res).toEqual({ method: "ae.purge_unused", params: {} });
    expect(gateCalls).toBe(1);
    expect(h.executedMethods).toEqual(["ae.purge_unused"]);

    await expectPulseError(
      () => h.client.request("ae.purge_unused", {}, { tier: "destructive" }),
      "ERR_PERMISSION_DENIED",
    );
    expect(gateCalls).toBe(2);
    expect(h.executedMethods).toEqual(["ae.purge_unused"]);
  });

  it("bypasses approvalGate for read tier when confirmMutations is true", async () => {
    let gateCalls = 0;
    const h = await setupHarness({
      confirmMutations: true,
      approvalGate: async () => {
        gateCalls += 1;
        return "reject";
      },
    });

    const res = await h.client.request("ae.get_project_state", {}, { tier: "read" });
    expect(res).toEqual({ method: "ae.get_project_state", params: {} });
    expect(gateCalls).toBe(0);
    expect(h.executedMethods).toEqual(["ae.get_project_state"]);
  });

  it("blocks mutate call when approvalGate returns reject", async () => {
    const seenRequests: ApprovalRequest[] = [];
    const h = await setupHarness({
      confirmMutations: true,
      approvalGate: async (req) => {
        seenRequests.push(req);
        return "reject";
      },
    });

    await expectPulseError(
      () => h.client.request("ae.apply_effect", { matchName: "ADBE Glow2" }, { tier: "mutate" }),
      "ERR_PERMISSION_DENIED",
    );

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.clientId).toBe("claude-code");
    expect(seenRequests[0]?.method).toBe("ae.apply_effect");
    expect(seenRequests[0]?.tier).toBe("mutate");
    expect(h.executedMethods).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]?.status).toBe("blocked");
    expect(h.logs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");
  });

  it("blocks mutate call with ERR_APPROVAL_TIMEOUT when approvalGate exceeds approvalTimeoutMs", async () => {
    const never = createDeferred<ApprovalDecision>();
    const h = await setupHarness({
      confirmMutations: true,
      approvalTimeoutMs: 50,
      approvalGate: () => never.promise,
    });

    await expectPulseError(
      () => h.client.request("ae.apply_effect", { matchName: "ADBE Glow2" }, { tier: "mutate" }),
      "ERR_APPROVAL_TIMEOUT",
    );

    expect(h.executedMethods).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    const blocked = ActionLogEntrySchema.parse(h.logs[0]);
    expect(blocked.status).toBe("blocked");
    expect(blocked.errorCode).toBe("ERR_APPROVAL_TIMEOUT");
  });

  it("caches approve_5m approval for 5 minutes and re-prompts after 5m + 1ms", async () => {
    let gateCalls = 0;
    const h = await setupHarness({
      confirmMutations: true,
      initialNow: 1_700_000_000_000,
      approvalGate: async () => {
        gateCalls += 1;
        return gateCalls === 1 ? "approve_5m" : "approve";
      },
    });

    await h.client.request("ae.create_comp", { name: "C1" }, { tier: "mutate" });
    expect(gateCalls).toBe(1);
    expect(h.server.getSecurityPolicy().approveAllUntil).toBe(1_700_000_000_000 + FIVE_MINUTES_MS);

    h.advanceNow(FIVE_MINUTES_MS);
    await h.client.request("ae.add_layer", { name: "L1" }, { tier: "mutate" });
    expect(gateCalls).toBe(1);

    h.advanceNow(1);
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();
    await h.client.request("ae.set_property", { value: 50 }, { tier: "mutate" });
    expect(gateCalls).toBe(2);
    expect(h.executedMethods).toEqual(["ae.create_comp", "ae.add_layer", "ae.set_property"]);
  });

  it("supports manual grantFiveMinuteApproval, clearFiveMinuteApproval, and setConfirmMutations", async () => {
    let gateCalls = 0;
    const h = await setupHarness({
      confirmMutations: false,
      initialNow: 1_700_000_000_000,
      approvalGate: async () => {
        gateCalls += 1;
        return "approve";
      },
    });

    h.server.setConfirmMutations(true);
    h.server.grantFiveMinuteApproval();
    expect(h.server.getSecurityPolicy()).toEqual({
      confirmMutations: true,
      allowDestructive: false,
      approveAllUntil: 1_700_000_000_000 + FIVE_MINUTES_MS,
    });

    await h.client.request("ae.create_comp", { name: "Fast" }, { tier: "mutate" });
    expect(gateCalls).toBe(0);

    h.server.clearFiveMinuteApproval();
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();
    await h.client.request("ae.add_layer", { name: "Prompted" }, { tier: "mutate" });
    expect(gateCalls).toBe(1);
  });

  it("fails closed with ERR_PERMISSION_DENIED when confirmMutations is true and no approvalGate is configured", async () => {
    const h = await setupHarness({
      confirmMutations: true,
    });

    await expectPulseError(
      () => h.client.request("ae.create_comp", { name: "Blocked" }, { tier: "mutate" }),
      "ERR_PERMISSION_DENIED",
    );

    expect(h.executedMethods).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]?.status).toBe("blocked");
    expect(h.logs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");
  });

  it("aborts cleanly without executing or granting approve_5m if client is revoked during approval", async () => {
    const gateEntered = createDeferred<void>();
    const gateDecision = createDeferred<ApprovalDecision>();
    const h = await setupHarness({
      confirmMutations: true,
      approvalTimeoutMs: 5_000,
      approvalGate: () => {
        gateEntered.resolve();
        return gateDecision.promise;
      },
    });

    const pendingAssertion = expectPulseError(
      () => h.client.request("ae.create_comp", { name: "Race" }, { tier: "mutate" }),
      "ERR_AUTH_REVOKED",
    );
    await gateEntered.promise;

    await h.server.revokeClient("claude-code");
    gateDecision.resolve("approve_5m");

    await pendingAssertion;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.executedMethods).toHaveLength(0);
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();
  });

  it("does not let approve_5m bypass or be granted by destructive calls when allowDestructive and confirmMutations are true", async () => {
    let gateCalls = 0;
    const h = await setupHarness({
      confirmMutations: true,
      allowDestructive: true,
      approvalGate: async () => {
        gateCalls += 1;
        return "approve_5m";
      },
    });

    await h.client.request("ae.purge_unused", {}, { tier: "destructive" });
    expect(gateCalls).toBe(1);
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();

    h.server.grantFiveMinuteApproval();
    expect(h.server.getSecurityPolicy().approveAllUntil).not.toBeNull();

    await h.client.request("ae.purge_unused", {}, { tier: "destructive" });
    expect(gateCalls).toBe(2);
    expect(h.executedMethods).toEqual(["ae.purge_unused", "ae.purge_unused"]);
  });

  it("fails closed when approvalGate throws synchronously or rejects, keeping FIFO queue healthy", async () => {
    let callNum = 0;
    const h = await setupHarness({
      confirmMutations: true,
      approvalGate: () => {
        callNum += 1;
        if (callNum === 1) {
          throw new Error("sync boom");
        }
        return Promise.reject(new Error("async boom"));
      },
    });

    await expectPulseError(
      () => h.client.request("ae.create_comp", { name: "SyncThrow" }, { tier: "mutate" }),
      "ERR_PERMISSION_DENIED",
    );
    await expectPulseError(
      () => h.client.request("ae.create_comp", { name: "AsyncReject" }, { tier: "mutate" }),
      "ERR_PERMISSION_DENIED",
    );

    const readResult = await h.client.request("ae.get_project_state", {}, { tier: "read" });
    expect(readResult).toEqual({ method: "ae.get_project_state", params: {} });
    expect(h.executedMethods).toEqual(["ae.get_project_state"]);
    expect(h.logs[0]?.status).toBe("blocked");
    expect(h.logs[1]?.status).toBe("blocked");
  });

  it("ignores late approve_5m resolution after timeout and keeps FIFO queue healthy", async () => {
    const deferred = createDeferred<ApprovalDecision>();
    const h = await setupHarness({
      confirmMutations: true,
      approvalTimeoutMs: 50,
      approvalGate: () => deferred.promise,
    });

    await expectPulseError(
      () => h.client.request("ae.apply_effect", { matchName: "ADBE Glow2" }, { tier: "mutate" }),
      "ERR_APPROVAL_TIMEOUT",
    );

    deferred.resolve("approve_5m");
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(h.executedMethods).toHaveLength(0);
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();

    const readResult = await h.client.request("ae.get_project_state", {}, { tier: "read" });
    expect(readResult).toEqual({ method: "ae.get_project_state", params: {} });
  });

  it("truncates large nested paramsPreview to <= 500 UTF-16 code units without lone surrogates", async () => {
    const seen: ApprovalRequest[] = [];
    const h = await setupHarness({
      confirmMutations: true,
      approvalGate: async (req) => {
        seen.push(req);
        return "reject";
      },
    });

    const deepPayload = {
      text: `${"a".repeat(490)}${"😀".repeat(200)}`,
      nested: {
        level1: {
          level2: {
            level3: {
              level4: { value: "too-deep" },
            },
          },
        },
      },
      extra: Array.from({ length: 100 }, (_, i) => `item-${i}`),
    };

    await expectPulseError(
      () => h.client.request("ae.set_property", deepPayload, { tier: "mutate" }),
      "ERR_PERMISSION_DENIED",
    );

    expect(seen).toHaveLength(1);
    const preview = seen[0]?.paramsPreview ?? "";
    expect(preview.length).toBeGreaterThan(0);
    expect(preview.length).toBeLessThanOrEqual(500);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(preview),
    ).toBe(false);
  });

  it("validates approvalTimeoutMs bounds and clamps values above 2_147_483_647", async () => {
    const secretStore = new MemorySecretStore();
    const adapter: HostAdapter = {
      async getCapabilities() {
        return HostCapabilitiesSchema.parse({
          app: APP_ID,
          hostVersion: "25.0",
          adapterKind: "mock",
          supportsAtomicUndoGroup: true,
          supportsSequenceSnapshot: false,
          canEnumerateInstalledEffects: true,
          canCaptureFrame: true,
        });
      },
      async execute<TParams, TResult>(method: string, params: TParams): Promise<TResult> {
        return { method, params } as TResult;
      },
    };

    for (const badTimeout of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      expect(
        () =>
          new PulsePanelServer({
            app: APP_ID,
            adapter,
            secretStore,
            port: 0,
            approvalTimeoutMs: badTimeout,
          }),
      ).toThrow(PulseError);

      try {
        new PulsePanelServer({
          app: APP_ID,
          adapter,
          secretStore,
          port: 0,
          approvalTimeoutMs: badTimeout,
        });
      } catch (err) {
        expect((err as PulseError).code).toBe("ERR_INVALID_PARAMS");
      }
    }

    const gateDecision = createDeferred<ApprovalDecision>();
    const h = await setupHarness({
      confirmMutations: true,
      approvalTimeoutMs: 5_000_000_000,
      approvalGate: () => gateDecision.promise,
    });

    const pending = h.client.request("ae.create_comp", { name: "Clamped" }, { tier: "mutate" });
    await new Promise((resolve) => setTimeout(resolve, 25));
    gateDecision.resolve("approve");

    const res = await pending;
    expect(res).toEqual({ method: "ae.create_comp", params: { name: "Clamped" } });
  });

  it("does not grant approve_5m if confirmMutations was disabled while awaiting approval", async () => {
    const gateEntered = createDeferred<void>();
    const gateDecision = createDeferred<ApprovalDecision>();
    const h = await setupHarness({
      confirmMutations: true,
      approvalGate: () => {
        gateEntered.resolve();
        return gateDecision.promise;
      },
    });

    const pending = h.client.request("ae.create_comp", { name: "ToggleOff" }, { tier: "mutate" });
    await gateEntered.promise;

    h.server.setConfirmMutations(false);
    gateDecision.resolve("approve_5m");

    await pending;
    expect(h.executedMethods).toEqual(["ae.create_comp"]);
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();
  });

  it("re-checks allowDestructive after verifyActiveCredential following approval", async () => {
    const gateEntered = createDeferred<void>();
    const gateDecision = createDeferred<ApprovalDecision>();
    let gateOpened = false;
    let toggled = false;
    const h = await setupHarness({
      confirmMutations: true,
      allowDestructive: true,
      approvalGate: () => {
        gateOpened = true;
        gateEntered.resolve();
        return gateDecision.promise;
      },
    });

    const origHas = h.secretStore.hasAgentSecret.bind(h.secretStore);
    h.secretStore.hasAgentSecret = async (app, clientId) => {
      const exists = await origHas(app, clientId);
      // Toggle allowDestructive off during the post-approval credential verification step.
      if (gateOpened && !toggled) {
        toggled = true;
        h.server.setAllowDestructive(false);
      }
      return exists;
    };

    const pendingAssertion = expectPulseError(
      () => h.client.request("ae.purge_unused", {}, { tier: "destructive" }),
      "ERR_PERMISSION_DENIED",
    );
    await gateEntered.promise;
    gateDecision.resolve("approve");

    await pendingAssertion;
    expect(h.executedMethods).toHaveLength(0);
    expect(h.logs[0]?.status).toBe("blocked");
    expect(h.logs[0]?.errorCode).toBe("ERR_PERMISSION_DENIED");
  });

  it("enforces max(resolveMethodTier(method), client.tier) against spoofed read tier", async () => {
    const seenApprovals: ApprovalRequest[] = [];
    const seenCtxTiers: string[] = [];
    const secretStore = new MemorySecretStore();
    const bundle = await createPairingBundle({ app: APP_ID, clientId: "claude-code" });
    const redeemed = await redeemPairingBundle({ pairingKey: bundle.pairingKey, pin: bundle.pin });
    await secretStore.saveAgentSecret(APP_ID, "claude-code", redeemed.secret);
    bundle.secret.fill(0);
    redeemed.secret.fill(0);

    const adapter: HostAdapter = {
      async getCapabilities() {
        return HostCapabilitiesSchema.parse({
          app: APP_ID,
          hostVersion: "25.0",
          adapterKind: "mock",
          supportsAtomicUndoGroup: true,
          supportsSequenceSnapshot: false,
          canEnumerateInstalledEffects: true,
          canCaptureFrame: true,
        });
      },
      async execute<TParams, TResult>(
        method: string,
        params: TParams,
        ctx: { tier: string },
      ): Promise<TResult> {
        seenCtxTiers.push(ctx.tier);
        return { method, params } as TResult;
      },
    };

    const server = new PulsePanelServer({
      app: APP_ID,
      adapter,
      secretStore,
      port: 0,
      confirmMutations: true,
      allowDestructive: false,
      approvalGate: async (req) => {
        seenApprovals.push(req);
        return "approve";
      },
      resolveMethodTier: (method) => (method === "ae.create_comp" ? "mutate" : "read"),
    });
    servers.push(server);
    const logs: ActionLogEntry[] = [];
    unsubscribers.push(server.onActionLog((entry) => logs.push(entry)));
    const { port } = await server.start();

    const client = new PulseAgentClient({
      app: APP_ID,
      clientId: "claude-code",
      secretStore,
      port,
    });
    clients.push(client);
    await client.connect();

    // Spoofed tier: "read" must still be escalated to "mutate" by resolveMethodTier.
    await client.request("ae.create_comp", { name: "Escalated" }, { tier: "read" });
    expect(seenApprovals).toHaveLength(1);
    expect(seenApprovals[0]?.tier).toBe("mutate");
    expect(seenCtxTiers).toEqual(["mutate"]);
    expect(logs.every((entry) => entry.tier === "mutate")).toBe(true);

    // Higher client-declared tier ("destructive") must never be downgraded by resolveMethodTier ("read").
    await expectPulseError(
      () => client.request("ae.get_project_state", {}, { tier: "destructive" }),
      "ERR_PERMISSION_DENIED",
    );
    expect(logs[logs.length - 1]?.tier).toBe("destructive");
  });

  it("passes RPC params to resolveMethodTier(method, params) so parameterized methods resolve read vs destructive at the server gate", async () => {
    let gateCalls = 0;
    const seenResolverArgs: Array<{ method: string; params: unknown }> = [];
    const h = await setupHarness({
      confirmMutations: true,
      allowDestructive: false,
      approvalGate: async () => {
        gateCalls += 1;
        return "reject";
      },
      resolveMethodTier: (method, params) => {
        seenResolverArgs.push({ method, params });
        const action =
          typeof params === "object" && params !== null && "action" in params
            ? (params as { action?: unknown }).action
            : undefined;
        if (method === "premiere.manage_items") {
          if (action === "list") return "read";
          if (action === "delete") return "destructive";
          return "mutate";
        }
        return "read";
      },
    });

    // Parameterized read action bypasses Confirm Mode without triggering approvalGate.
    const listRes = await h.client.request(
      "premiere.manage_items",
      { action: "list" },
      { tier: "read" },
    );
    expect(listRes).toEqual({ method: "premiere.manage_items", params: { action: "list" } });
    expect(gateCalls).toBe(0);
    expect(h.executedMethods).toEqual(["premiere.manage_items"]);
    expect(h.logs[h.logs.length - 1]?.tier).toBe("read");
    expect(h.logs[h.logs.length - 1]?.status).toBe("success");

    // Parameterized destructive action with spoofed tier: "read" is escalated and blocked at server gate.
    await expectPulseError(
      () => h.client.request("premiere.manage_items", { action: "delete" }, { tier: "read" }),
      "ERR_PERMISSION_DENIED",
    );
    expect(gateCalls).toBe(0);
    expect(h.executedMethods).toEqual(["premiere.manage_items"]);
    expect(h.logs[h.logs.length - 1]?.tier).toBe("destructive");
    expect(h.logs[h.logs.length - 1]?.status).toBe("blocked");
    expect(h.logs[h.logs.length - 1]?.errorCode).toBe("ERR_PERMISSION_DENIED");
    expect(seenResolverArgs).toEqual([
      { method: "premiere.manage_items", params: { action: "list" } },
      { method: "premiere.manage_items", params: { action: "delete" } },
    ]);
  });

  it("closes socket on mutate timeout so server cancels pending approval and never executes stale mutation, while read timeout keeps socket open", async () => {
    const gateEntered = createDeferred<void>();
    const gateDecision = createDeferred<ApprovalDecision>();
    const h = await setupHarness({
      confirmMutations: true,
      approvalTimeoutMs: 5_000,
      approvalGate: () => {
        gateEntered.resolve();
        return gateDecision.promise;
      },
    });

    const mutateAssertion = expectPulseError(
      () =>
        h.client.request(
          "ae.create_comp",
          { name: "TimedOutMutate" },
          { tier: "mutate", timeoutMs: 60 },
        ),
      "ERR_TIMEOUT",
    );
    await gateEntered.promise;
    await mutateAssertion;

    // Wait briefly for socket close cancellation to run on server.
    await new Promise((resolve) => setTimeout(resolve, 40));
    gateDecision.resolve("approve");
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(h.executedMethods).toHaveLength(0);
    expect(
      h.logs.some((l) => l.status === "blocked" && l.errorCode === "ERR_PERMISSION_DENIED"),
    ).toBe(true);

    // Reconnect and verify a read request timeout leaves the socket open for subsequent requests.
    await h.client.connect();
    const slowReadGate = createDeferred<void>();
    const origExec = h.adapter.execute.bind(h.adapter);
    h.adapter.execute = async <TParams, TResult>(
      method: string,
      params: TParams,
      ctx: { requestId: string; clientId: string; tier: "read" | "mutate" | "destructive" },
    ): Promise<TResult> => {
      if (method === "ae.slow_read") {
        await slowReadGate.promise;
      }
      return origExec<TParams, TResult>(method, params, ctx);
    };

    await expectPulseError(
      () => h.client.request("ae.slow_read", {}, { tier: "read", timeoutMs: 50 }),
      "ERR_TIMEOUT",
    );
    slowReadGate.resolve();

    const followUp = await h.client.request("ae.get_project_state", {}, { tier: "read" });
    expect(followUp).toEqual({ method: "ae.get_project_state", params: {} });
  });

  it("clears approveAllUntil synchronously on revokeClient so other clients must re-approve", async () => {
    let gateCalls = 0;
    const h = await setupHarness({
      confirmMutations: true,
      initialNow: 1_700_000_000_000,
      approvalGate: async () => {
        gateCalls += 1;
        return "approve";
      },
    });

    const codexBundle = await createPairingBundle({ app: APP_ID, clientId: "codex" });
    const codexRedeemed = await redeemPairingBundle({
      pairingKey: codexBundle.pairingKey,
      pin: codexBundle.pin,
    });
    await h.secretStore.saveAgentSecret(APP_ID, "codex", codexRedeemed.secret);
    codexBundle.secret.fill(0);
    codexRedeemed.secret.fill(0);

    const codexClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "codex",
      secretStore: h.secretStore,
      port: h.port,
    });
    clients.push(codexClient);
    await codexClient.connect();

    h.server.grantFiveMinuteApproval();
    expect(h.server.getSecurityPolicy().approveAllUntil).not.toBeNull();

    const revokePromise = h.server.revokeClient("claude-code");
    expect(h.server.getSecurityPolicy().approveAllUntil).toBeNull();
    await revokePromise;

    await codexClient.request("ae.create_comp", { name: "AfterRevoke" }, { tier: "mutate" });
    expect(gateCalls).toBe(1);
  });

  it("emits sorted deduplicated connected client IDs and serializes runSerialized with RPC FIFO queue", async () => {
    const h = await setupHarness();
    const snapshots: string[][] = [];
    unsubscribers.push(h.server.onConnectedClientsChange((ids) => snapshots.push(ids)));

    expect(h.server.getConnectedClientIds()).toEqual(["claude-code"]);

    const codexBundle = await createPairingBundle({ app: APP_ID, clientId: "codex" });
    const codexRedeemed = await redeemPairingBundle({
      pairingKey: codexBundle.pairingKey,
      pin: codexBundle.pin,
    });
    await h.secretStore.saveAgentSecret(APP_ID, "codex", codexRedeemed.secret);
    codexBundle.secret.fill(0);
    codexRedeemed.secret.fill(0);

    const codexClient = new PulseAgentClient({
      app: APP_ID,
      clientId: "codex",
      secretStore: h.secretStore,
      port: h.port,
    });
    const claudeDup = new PulseAgentClient({
      app: APP_ID,
      clientId: "claude-code",
      secretStore: h.secretStore,
      port: h.port,
    });
    clients.push(codexClient, claudeDup);
    await Promise.all([codexClient.connect(), claudeDup.connect()]);

    await codexClient.request("ae.get_project_state", {}, { tier: "read" });
    await h.client.request("ae.get_project_state", {}, { tier: "read" });
    await claudeDup.request("ae.get_project_state", {}, { tier: "read" });

    expect(h.server.getConnectedClientIds()).toEqual(["claude-code", "codex"]);
    expect(snapshots).toEqual([["claude-code", "codex"]]);

    // Verify runSerialized shares FIFO queue with RPC calls and recovers after rejection.
    const order: string[] = [];
    const blockRpc = createDeferred<void>();
    const origExec = h.adapter.execute.bind(h.adapter);
    h.adapter.execute = async <TParams, TResult>(
      method: string,
      params: TParams,
      ctx: { requestId: string; clientId: string; tier: "read" | "mutate" | "destructive" },
    ): Promise<TResult> => {
      order.push(`rpc-start:${method}`);
      if (method === "ae.block") {
        await blockRpc.promise;
      }
      const res = await origExec<TParams, TResult>(method, params, ctx);
      order.push(`rpc-end:${method}`);
      return res;
    };

    const pRpc = h.client.request("ae.block", {}, { tier: "read" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pSerialFail = h.server
      .runSerialized(async () => {
        order.push("serial-fail");
        throw new Error("serial boom");
      })
      .catch((err: unknown) => err);
    const pSerialOk = h.server.runSerialized(async () => {
      order.push("serial-ok");
      return 42;
    });

    blockRpc.resolve();
    await pRpc;
    expect(await pSerialFail).toBeInstanceOf(Error);
    expect(await pSerialOk).toBe(42);
    expect(order).toEqual(["rpc-start:ae.block", "rpc-end:ae.block", "serial-fail", "serial-ok"]);

    await h.server.revokeClient("codex");
    expect(h.server.getConnectedClientIds()).toEqual(["claude-code"]);

    await h.server.stop();
    expect(h.server.getConnectedClientIds()).toEqual([]);
    expect(snapshots[snapshots.length - 1]).toEqual([]);
  });
});
