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

  it("allows destructive calls after setAllowDestructive(true)", async () => {
    const h = await setupHarness();
    h.server.setAllowDestructive(true);
    expect(h.server.getSecurityPolicy().allowDestructive).toBe(true);

    const res = await h.client.request("ae.purge_unused", {}, { tier: "destructive" });
    expect(res).toEqual({ method: "ae.purge_unused", params: {} });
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

    const origGet = h.secretStore.getAgentSecret.bind(h.secretStore);
    h.secretStore.getAgentSecret = async (app, clientId) => {
      const secret = await origGet(app, clientId);
      // Toggle allowDestructive off during the post-approval credential verification step.
      if (gateOpened && !toggled) {
        toggled = true;
        h.server.setAllowDestructive(false);
      }
      return secret;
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
});
