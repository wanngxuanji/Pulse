import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ActionLogEntry,
  AeEffectInfo,
  ApprovalRequest,
  HostCapabilities,
  LiveContextSummary,
} from "@pulse/protocol";
import {
  ActionLogView,
  LiveContextBar,
  PanelShell,
  PluginCatalogView,
  PulsePanelApp,
  SecuritySettingsView,
  buildDefaultMcpConfigSnippet,
  type ActivePairingDisplay,
  type PulsePanelProps,
} from "../src/index.js";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
});

const sampleCapabilities: HostCapabilities = {
  app: "after-effects",
  hostVersion: "25.1.0",
  adapterKind: "cep-es3",
  supportsAtomicUndoGroup: true,
  supportsSequenceSnapshot: false,
  canEnumerateInstalledEffects: true,
  canCaptureFrame: true,
};

const sampleLogs: ActionLogEntry[] = [
  {
    id: "log-1",
    app: "after-effects",
    clientId: "claude-code",
    method: "ae.create_comp",
    tier: "mutate",
    summary: "Created comp Main (1920x1080 @ 30fps)",
    status: "success",
    startedAt: 1_735_300_000_000,
    durationMs: 48,
    undoToken: "undo-comp-1",
  },
  {
    id: "log-2",
    app: "after-effects",
    clientId: "codex",
    method: "ae.apply_effect",
    tier: "mutate",
    summary: "Failed to apply MissingGlow effect",
    status: "error",
    startedAt: 1_735_300_005_000,
    durationMs: 120,
    errorCode: "ERR_HOST_EXECUTION",
    errorMessage: "Effect matchName not installed",
  },
  {
    id: "log-3",
    app: "after-effects",
    clientId: "antigravity",
    method: "ae.delete_comp",
    tier: "destructive",
    summary: "Blocked destructive deletion",
    status: "blocked",
    startedAt: 1_735_300_010_000,
    durationMs: 3,
    errorCode: "ERR_PERMISSION_DENIED",
    errorMessage: "Destructive actions are disabled",
  },
  {
    id: "log-4",
    app: "after-effects",
    clientId: "claude-code",
    method: "ae.capture_frame",
    tier: "read",
    summary: "Capturing preview frame at 1.5s",
    status: "running",
    startedAt: 1_735_300_015_000,
  },
];

const sampleEffects: AeEffectInfo[] = [
  {
    displayName: "Gaussian Blur",
    matchName: "ADBE Gaussian Blur 2",
    category: "Blur & Sharpen",
    version: "1.0",
    isThirdParty: false,
  },
  {
    displayName: "Glow",
    matchName: "ADBE Glo2",
    category: "Stylize",
    version: "2.0",
    isThirdParty: false,
  },
  {
    displayName: "Deep Glow",
    matchName: "PEDG",
    category: "Plugin Everything",
    version: "1.6.1",
    isThirdParty: true,
  },
  {
    displayName: "S_Shake",
    matchName: "S_Shake",
    category: "Boris FX Sapphire",
    version: "2025.0",
    isThirdParty: true,
  },
];

const sampleApproval: ApprovalRequest = {
  requestId: "req-42",
  clientId: "claude-code",
  method: "ae.apply_effect",
  tier: "mutate",
  summary: "Apply Deep Glow to layer Title Card",
  paramsPreview: '{"compName":"Main","layerIndex":1,"matchName":"PEDG"}',
  requestedAt: 1_735_300_020_000,
};

function createBaseProps(overrides: Partial<PulsePanelProps> = {}): PulsePanelProps {
  return {
    app: "after-effects",
    connectionState: "connected",
    port: 49210,
    connectedClients: ["claude-code"],
    pairedClients: ["claude-code", "codex"],
    capabilities: sampleCapabilities,
    actionLogs: sampleLogs,
    effects: sampleEffects,
    isScanningEffects: false,
    pendingApproval: null,
    confirmMutations: true,
    allowDestructive: false,
    approveAllUntil: null,
    activePairing: null,
    onStartPairing: vi.fn(),
    onRevokeClient: vi.fn(),
    onToggleConfirmMutations: vi.fn(),
    onToggleAllowDestructive: vi.fn(),
    onResolveApproval: vi.fn(),
    onRescanEffects: vi.fn(),
    onUndoAction: vi.fn(),
    onExportLogs: vi.fn(),
    onToggleLock: vi.fn(),
    ...overrides,
  };
}

describe("PulsePanelApp", () => {
  it("renders After Effects title and Connected · Encrypted status pill", () => {
    render(<PulsePanelApp {...createBaseProps({ app: "after-effects" })} />);

    expect(screen.getByText("Shanying · After Effects")).toBeInTheDocument();
    expect(screen.getByText("Connected · Encrypted")).toBeInTheDocument();
    expect(screen.getByText(/49210/)).toBeInTheDocument();
  });

  it("renders Premiere Pro title and accurate labels for each connection state", () => {
    const cases: Array<{ state: PulsePanelProps["connectionState"]; label: string }> = [
      { state: "listening", label: "Listening" },
      { state: "connected", label: "Connected · Encrypted" },
      { state: "locked", label: "Locked" },
      { state: "pairing_required", label: "Pairing Required" },
      { state: "error", label: "Error" },
    ];

    const { rerender } = render(
      <PulsePanelApp {...createBaseProps({ app: "premiere", connectionState: "listening" })} />,
    );
    expect(screen.getByText("Shanying · Premiere Pro")).toBeInTheDocument();

    for (const { state, label } of cases) {
      rerender(<PulsePanelApp {...createBaseProps({ app: "premiere", connectionState: state })} />);
      expect(screen.getByRole("status")).toHaveTextContent(label);
    }
  });

  it("switches between Activity Log, Plugins, and Security tabs with proper ARIA roles", async () => {
    const user = userEvent.setup();
    render(<PulsePanelApp {...createBaseProps()} />);

    const tablist = screen.getByRole("tablist");
    const activityTab = within(tablist).getByRole("tab", { name: /activity log/i });
    const pluginsTab = within(tablist).getByRole("tab", { name: /plugins/i });
    const securityTab = within(tablist).getByRole("tab", { name: /security/i });

    expect(activityTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("ae.create_comp");

    await user.click(pluginsTab);
    expect(pluginsTab).toHaveAttribute("aria-selected", "true");
    expect(activityTab).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Deep Glow");

    await user.click(securityTab);
    expect(securityTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Confirm Mode");

    // Keyboard navigation wraps cleanly within tablist
    securityTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(activityTab).toHaveAttribute("aria-selected", "true");
    expect(activityTab).toHaveFocus();
  });

  it("invokes onToggleLock from the header lock button", async () => {
    const user = userEvent.setup();
    const onToggleLock = vi.fn();
    render(<PulsePanelApp {...createBaseProps({ connectionState: "connected", onToggleLock })} />);

    await user.click(screen.getByRole("button", { name: /lock bridge/i }));
    expect(onToggleLock).toHaveBeenCalledTimes(1);
  });
});

describe("PanelShell approval banner", () => {
  it("renders alertdialog banner with client, method, summary, and resolves all three decisions", async () => {
    const user = userEvent.setup();
    const onResolveApproval = vi.fn();

    render(
      <PanelShell
        app="after-effects"
        connectionState="connected"
        port={49210}
        connectedClients={["claude-code"]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={sampleApproval}
        onResolveApproval={onResolveApproval}
      >
        <div>Panel content</div>
      </PanelShell>,
    );

    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("claude-code")).toBeInTheDocument();
    expect(within(dialog).getByText("ae.apply_effect")).toBeInTheDocument();
    expect(within(dialog).getByText("Apply Deep Glow to layer Title Card")).toBeInTheDocument();
    expect(within(dialog).getByText(/PEDG/)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(onResolveApproval).toHaveBeenNthCalledWith(1, "req-42", "approve");

    await user.click(within(dialog).getByRole("button", { name: "Approve All (5m)" }));
    expect(onResolveApproval).toHaveBeenNthCalledWith(2, "req-42", "approve_5m");

    await user.click(within(dialog).getByRole("button", { name: "Reject" }));
    expect(onResolveApproval).toHaveBeenNthCalledWith(3, "req-42", "reject");
  });

  it("does not render alertdialog when pendingApproval is null", () => {
    render(
      <PanelShell
        app="after-effects"
        connectionState="connected"
        connectedClients={[]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        onResolveApproval={vi.fn()}
      >
        <div>Content</div>
      </PanelShell>,
    );

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("renders Approve All countdown pill without live-region status role", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));

    render(
      <PanelShell
        app="after-effects"
        connectionState="connected"
        connectedClients={[]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        approveAllUntil={Date.now() + 90_000}
        onResolveApproval={vi.fn()}
      >
        <div>Content</div>
      </PanelShell>,
    );

    const pill = screen.getByText(/approve all active/i);
    expect(pill).not.toHaveAttribute("role", "status");
    expect(pill).toHaveAttribute("aria-live", "off");
  });
});

describe("ActionLogView", () => {
  it("renders entries chronologically with clientId, method, durationMs, and status badges", () => {
    const outOfOrder = [sampleLogs[2]!, sampleLogs[0]!, sampleLogs[1]!];
    render(<ActionLogView entries={outOfOrder} />);

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("ae.create_comp");
    expect(items[0]).toHaveTextContent("claude-code");
    expect(items[0]).toHaveTextContent("48ms");
    expect(items[0]).toHaveTextContent(/success/i);

    expect(items[1]).toHaveTextContent("ae.apply_effect");
    expect(items[1]).toHaveTextContent("codex");
    expect(items[1]).toHaveTextContent("120ms");
    expect(items[1]).toHaveTextContent(/error/i);

    expect(items[2]).toHaveTextContent("ae.delete_comp");
    expect(items[2]).toHaveTextContent("antigravity");
    expect(items[2]).toHaveTextContent("3ms");
    expect(items[2]).toHaveTextContent(/blocked/i);
  });

  it("filters entries by error/blocked status and search text", async () => {
    const user = userEvent.setup();
    render(<ActionLogView entries={sampleLogs} />);

    await user.click(screen.getByRole("button", { name: /^error$/i }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("ae.apply_effect")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^blocked$/i }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("ae.delete_comp")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^all$/i }));
    await user.type(screen.getByRole("searchbox", { name: /search action log/i }), "MissingGlow");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("ae.apply_effect")).toBeInTheDocument();
  });

  it("expands details on click, calls onUndoAction(entry) for Undo, and calls onExportLogs", async () => {
    const user = userEvent.setup();
    const onUndoAction = vi.fn();
    const onExportLogs = vi.fn();

    render(
      <ActionLogView
        entries={sampleLogs}
        onUndoAction={onUndoAction}
        onExportLogs={onExportLogs}
      />,
    );

    const toggle = screen.getByRole("button", { name: /ae\.create_comp/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("undo-comp-1")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /undo/i }));
    expect(onUndoAction).toHaveBeenCalledTimes(1);
    expect(onUndoAction).toHaveBeenCalledWith(sampleLogs[0]);

    await user.click(screen.getByRole("button", { name: /export logs/i }));
    expect(onExportLogs).toHaveBeenCalledTimes(1);
  });

  it("gates Undo button to non-read successful entries only", async () => {
    const user = userEvent.setup();
    const readSuccessEntry: ActionLogEntry = {
      id: "log-read-ok",
      app: "after-effects",
      clientId: "claude-code",
      method: "ae.health_check",
      tier: "read",
      summary: "Host is healthy",
      status: "success",
      startedAt: 1_735_300_020_000,
      durationMs: 5,
    };

    render(<ActionLogView entries={[sampleLogs[0]!, readSuccessEntry]} onUndoAction={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /ae\.health_check/i }));
    expect(screen.queryByRole("button", { name: /^undo$/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /ae\.create_comp/i }));
    expect(screen.getAllByRole("button", { name: /^undo$/i })).toHaveLength(1);
  });

  it("surfaces inline error when onUndoAction rejects without unhandled rejection", async () => {
    const user = userEvent.setup();
    const onUndoAction = vi.fn().mockRejectedValue(new Error("Undo stack empty"));

    render(<ActionLogView entries={[sampleLogs[0]!]} onUndoAction={onUndoAction} />);

    await user.click(screen.getByRole("button", { name: /ae\.create_comp/i }));
    await user.click(screen.getByRole("button", { name: /^undo$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Undo failed: Undo stack empty");
  });
});

describe("PluginCatalogView", () => {
  it("lists effects with displayName, matchName, and Built-in vs 3rd-Party badges", () => {
    render(<PluginCatalogView effects={sampleEffects} onRescanEffects={vi.fn()} />);

    expect(screen.getByText("Gaussian Blur")).toBeInTheDocument();
    expect(screen.getByText("ADBE Gaussian Blur 2")).toBeInTheDocument();
    expect(screen.getByText("Deep Glow")).toBeInTheDocument();
    expect(screen.getByText("PEDG")).toBeInTheDocument();
    expect(screen.getAllByText("Built-in")).toHaveLength(2);
    expect(screen.getAllByText("3rd-Party")).toHaveLength(2);
  });

  it("filters by search and 3rd-party toggle, and triggers onRescanEffects", async () => {
    const user = userEvent.setup();
    const onRescanEffects = vi.fn();

    render(<PluginCatalogView effects={sampleEffects} onRescanEffects={onRescanEffects} />);

    const thirdPartyToggle = screen.getByRole("switch", { name: /3rd-party only/i });
    await user.click(thirdPartyToggle);
    expect(thirdPartyToggle).toBeChecked();
    expect(screen.queryByText("Gaussian Blur")).not.toBeInTheDocument();
    const filteredItems = screen.getAllByRole("listitem");
    expect(filteredItems).toHaveLength(2);
    expect(filteredItems[0]).toHaveTextContent("Deep Glow");
    expect(filteredItems[1]).toHaveTextContent("S_Shake");

    await user.type(screen.getByRole("searchbox", { name: /search effects/i }), "sapphire");
    expect(screen.queryByText("Deep Glow")).not.toBeInTheDocument();
    const narrowedItems = screen.getAllByRole("listitem");
    expect(narrowedItems).toHaveLength(1);
    expect(narrowedItems[0]).toHaveTextContent("S_Shake");

    await user.click(screen.getByRole("button", { name: /rescan/i }));
    expect(onRescanEffects).toHaveBeenCalledTimes(1);
  });

  it("disables Rescan while scanning, shows capability notice, and surfaces rescan errors", async () => {
    const user = userEvent.setup();
    const onRescanEffects = vi.fn().mockRejectedValue(new Error("Host offline"));

    const { rerender } = render(
      <PluginCatalogView
        effects={sampleEffects}
        capabilities={{ ...sampleCapabilities, canEnumerateInstalledEffects: false }}
        isScanningEffects={true}
        onRescanEffects={onRescanEffects}
      />,
    );

    expect(screen.getByText(/does not support automatic effect enumeration/i)).toBeInTheDocument();
    const scanningButton = screen.getByRole("button", { name: /scanning\.\.\./i });
    expect(scanningButton).toBeDisabled();

    rerender(
      <PluginCatalogView
        effects={sampleEffects}
        capabilities={sampleCapabilities}
        isScanningEffects={false}
        onRescanEffects={onRescanEffects}
      />,
    );

    await user.click(screen.getByRole("button", { name: /rescan/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Rescan failed: Host offline");
  });
});

describe("SecuritySettingsView", () => {
  it("starts pairing for claude-code, displays active pairing credentials and TTL, and revokes codex", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    const onStartPairing = vi.fn();
    const onRevokeClient = vi.fn();
    const activePairing: ActivePairingDisplay = {
      clientId: "claude-code",
      pin: "482913",
      pairingKey: "pk_test_abcdef1234567890",
      expiresAt: Date.now() + 125_000,
    };

    render(
      <SecuritySettingsView
        connectedClients={["claude-code"]}
        pairedClients={["claude-code", "codex"]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={activePairing}
        onStartPairing={onStartPairing}
        onRevokeClient={onRevokeClient}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );

    expect(screen.getByText("pk_test_abcdef1234567890")).toBeInTheDocument();
    expect(screen.getByText("482913")).toBeInTheDocument();
    expect(screen.getByText(/expires in 2m 5s/i)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByText(/expires in 2m 0s/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /start pairing/i }));
    expect(onStartPairing).toHaveBeenCalledTimes(1);
    expect(onStartPairing).toHaveBeenCalledWith("claude-code");

    await user.click(screen.getByRole("button", { name: /revoke codex/i }));
    expect(onRevokeClient).toHaveBeenCalledTimes(1);
    expect(onRevokeClient).toHaveBeenCalledWith("codex");
  });

  it("toggles Confirm Mode and Allow Destructive switches", async () => {
    const user = userEvent.setup();
    const onToggleConfirmMutations = vi.fn();
    const onToggleAllowDestructive = vi.fn();

    render(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={[]}
        capabilities={null}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={null}
        onStartPairing={vi.fn()}
        onRevokeClient={vi.fn()}
        onToggleConfirmMutations={onToggleConfirmMutations}
        onToggleAllowDestructive={onToggleAllowDestructive}
      />,
    );

    const confirmSwitch = screen.getByRole("switch", { name: /confirm mode/i });
    const destructiveSwitch = screen.getByRole("switch", { name: /allow destructive/i });

    expect(confirmSwitch).toBeChecked();
    expect(destructiveSwitch).not.toBeChecked();

    await user.click(confirmSwitch);
    expect(onToggleConfirmMutations).toHaveBeenCalledWith(false);

    await user.click(destructiveSwitch);
    expect(onToggleAllowDestructive).toHaveBeenCalledWith(true);
  });

  it("falls back to execCommand copy when navigator.clipboard is unavailable or rejects", async () => {
    const user = userEvent.setup();
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });

    const pairing: ActivePairingDisplay = {
      clientId: "claude-code",
      pin: "123456",
      pairingKey: "pk_cep_fallback_1",
      expiresAt: Date.now() + 60_000,
    };

    const { rerender } = render(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={[]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={pairing}
        onStartPairing={vi.fn()}
        onRevokeClient={vi.fn()}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(document.querySelectorAll("textarea")).toHaveLength(0);

    // Changing pairing key resets copy feedback immediately
    rerender(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={[]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={{ ...pairing, pairingKey: "pk_cep_fallback_2" }}
        onStartPairing={vi.fn()}
        onRevokeClient={vi.fn()}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();

    // When writeText rejects, fallback still runs
    const writeText = vi.fn().mockRejectedValue(new Error("Denied on file://"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    execCommand.mockClear();

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("pk_cep_fallback_2");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("shows Copy failed feedback when both clipboard API and execCommand fail", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });

    render(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={[]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={{
          clientId: "claude-code",
          pin: "654321",
          pairingKey: "pk_fail_key",
          expiresAt: Date.now() + 60_000,
        }}
        onStartPairing={vi.fn()}
        onRevokeClient={vi.fn()}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(screen.getByRole("status")).toHaveTextContent(/copy failed/i);
    expect(screen.getByRole("button", { name: "Copy failed" })).toBeInTheDocument();
  });

  it("guards against scheduling timers or state updates if unmounted mid-copy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let resolveCopy!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { unmount } = render(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={[]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={{
          clientId: "claude-code",
          pin: "112233",
          pairingKey: "pk_unmount_race",
          expiresAt: Date.now() + 60_000,
        }}
        onStartPairing={vi.fn()}
        onRevokeClient={vi.fn()}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Copy" }));
    unmount();
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      resolveCopy();
      await Promise.resolve();
    });

    expect(vi.getTimerCount()).toBe(0);
  });

  it("transitions active pairing to Expired with status role without spamming ticking live regions", () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));

    render(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={[]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        approveAllUntil={Date.now() + 60_000}
        activePairing={{
          clientId: "claude-code",
          pin: "998877",
          pairingKey: "pk_expiring_key",
          expiresAt: Date.now() + 3_000,
        }}
        onStartPairing={vi.fn()}
        onRevokeClient={vi.fn()}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );

    const countdownBadge = screen.getByText(/expires in 3s/i);
    expect(countdownBadge).not.toHaveAttribute("role", "status");
    expect(screen.getByText(/approve all window active/i)).toHaveAttribute("aria-live", "off");

    act(() => {
      vi.advanceTimersByTime(4_000);
    });

    const expiredBadge = screen.getByText("Expired");
    expect(expiredBadge).toHaveAttribute("role", "status");
  });

  it("surfaces inline errors when onStartPairing or onRevokeClient rejects", async () => {
    const user = userEvent.setup();
    const onStartPairing = vi.fn().mockRejectedValue(new Error("Bridge locked"));
    const onRevokeClient = vi.fn().mockRejectedValue(new Error("Keystore unavailable"));

    render(
      <SecuritySettingsView
        connectedClients={[]}
        pairedClients={["codex"]}
        capabilities={sampleCapabilities}
        confirmMutations={true}
        allowDestructive={false}
        activePairing={null}
        onStartPairing={onStartPairing}
        onRevokeClient={onRevokeClient}
        onToggleConfirmMutations={vi.fn()}
        onToggleAllowDestructive={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: /start pairing/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Pairing failed: Bridge locked");

    await user.click(screen.getByRole("button", { name: /revoke codex/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Revoke failed: Keystore unavailable",
    );
  });
});

describe("LiveContextBar", () => {
  const premiereContext: LiveContextSummary = {
    app: "premiere",
    hasActiveTarget: true,
    targetName: "Main Edit — Final Cut",
    timecode: "00:01:12:08",
    playheadSec: 72.266,
    selectionCount: 2,
    selectionLabels: ["Clip A", "Clip B"],
    updatedAt: 1_735_300_050_000,
  };

  it("renders active target name, tabular-nums timecode, selection labels, and invokes Refresh & quick action", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    const onQuickAction = vi.fn();

    render(
      <LiveContextBar
        app="premiere"
        context={premiereContext}
        onRefresh={onRefresh}
        onQuickAction={onQuickAction}
        quickActionLabel="Snapshot"
      />,
    );

    expect(screen.getByText("Main Edit — Final Cut")).toBeInTheDocument();
    const timecodeEl = screen.getByText("00:01:12:08");
    expect(timecodeEl).toBeInTheDocument();
    expect(timecodeEl).toHaveClass("pulse-context-timecode");
    expect(screen.getByText("2 selected · Clip A, Clip B")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^refresh$/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /^snapshot$/i }));
    expect(onQuickAction).toHaveBeenCalledTimes(1);
  });

  it("renders empty target states for Premiere and After Effects with fallback timecode", () => {
    const { rerender } = render(<LiveContextBar app="premiere" context={null} />);

    expect(screen.getByText("No active sequence")).toBeInTheDocument();
    expect(screen.getByText("--:--:--:--")).toBeInTheDocument();
    expect(screen.getByText("No clip selected")).toBeInTheDocument();

    rerender(
      <LiveContextBar
        app="after-effects"
        context={{
          app: "after-effects",
          hasActiveTarget: false,
          targetName: null,
          timecode: null,
          playheadSec: null,
          selectionCount: 2,
          selectionLabels: ["Stale Layer"],
          updatedAt: 1_735_300_055_000,
        }}
      />,
    );

    expect(screen.getByText("No active composition")).toBeInTheDocument();
    expect(screen.getByText("--:--:--:--")).toBeInTheDocument();
    expect(screen.getByText("No layer selected")).toBeInTheDocument();
  });

  it("disables Refresh while refreshing and surfaces inline error when quick action rejects", async () => {
    const user = userEvent.setup();
    const onQuickAction = vi.fn().mockRejectedValue(new Error("No sequence open"));

    const { rerender } = render(
      <LiveContextBar
        app="premiere"
        context={premiereContext}
        isRefreshing={true}
        onRefresh={vi.fn()}
        onQuickAction={onQuickAction}
        quickActionLabel="Snapshot"
      />,
    );

    expect(screen.getByRole("button", { name: /refresh/i })).toBeDisabled();

    rerender(
      <LiveContextBar
        app="premiere"
        context={premiereContext}
        isRefreshing={false}
        onRefresh={vi.fn()}
        onQuickAction={onQuickAction}
        quickActionLabel="Snapshot"
      />,
    );

    await user.click(screen.getByRole("button", { name: /^snapshot$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Snapshot failed: No sequence open");
  });

  it("wires optional LiveContextBar props through PulsePanelApp above the tabs and omits bar when unset", async () => {
    const user = userEvent.setup();
    const onRefreshContext = vi.fn();
    const onQuickAction = vi.fn();

    const { rerender } = render(<PulsePanelApp {...createBaseProps()} />);
    expect(screen.queryByRole("region", { name: /live context/i })).not.toBeInTheDocument();

    rerender(
      <PulsePanelApp
        {...createBaseProps({
          app: "premiere",
          liveContext: premiereContext,
          onRefreshContext,
          onQuickAction,
          quickActionLabel: "Snapshot",
        })}
      />,
    );

    const region = screen.getByRole("region", { name: /live context/i });
    expect(region).toBeInTheDocument();
    expect(within(region).getByText("Main Edit — Final Cut")).toBeInTheDocument();
    expect(within(region).getByText("00:01:12:08")).toBeInTheDocument();

    await user.click(within(region).getByRole("button", { name: /^refresh$/i }));
    await user.click(within(region).getByRole("button", { name: /^snapshot$/i }));
    expect(onRefreshContext).toHaveBeenCalledTimes(1);
    expect(onQuickAction).toHaveBeenCalledTimes(1);
  });
});

describe("PanelShell UX polish (Review Focus #4)", () => {
  const activeContext: LiveContextSummary = {
    app: "after-effects",
    hasActiveTarget: true,
    targetName: "Hero_Intro_1080p",
    timecode: "00:00:04:12",
    playheadSec: 4.4,
    selectionCount: 1,
    selectionLabels: ["Title Text"],
    updatedAt: 1_735_300_060_000,
  };

  it("renders 3-check readiness strip (Bridge, Project, Active Target) with pass/warn/fail tones", () => {
    const { rerender } = render(
      <PanelShell
        app="after-effects"
        connectionState="connected"
        connectedClients={["claude-code"]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        onResolveApproval={vi.fn()}
        hasActiveProject={true}
        liveContext={activeContext}
      >
        <div>Body</div>
      </PanelShell>,
    );

    const group = screen.getByRole("group", { name: "Readiness checks" });
    const bridgePill = group.querySelector('[data-readiness-check="bridge"]');
    const projectPill = group.querySelector('[data-readiness-check="project"]');
    const targetPill = group.querySelector('[data-readiness-check="target"]');

    expect(bridgePill).toHaveTextContent("Bridge");
    expect(bridgePill).toHaveAttribute("data-status", "pass");
    expect(projectPill).toHaveTextContent("Project");
    expect(projectPill).toHaveAttribute("data-status", "pass");
    expect(targetPill).toHaveTextContent("Active Target");
    expect(targetPill).toHaveAttribute("data-status", "pass");

    // Listening without active project or target -> bridge pass, project warn, target warn
    rerender(
      <PanelShell
        app="after-effects"
        connectionState="listening"
        connectedClients={[]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        onResolveApproval={vi.fn()}
        hasActiveProject={false}
        liveContext={null}
      >
        <div>Body</div>
      </PanelShell>,
    );
    expect(group.querySelector('[data-readiness-check="bridge"]')).toHaveAttribute(
      "data-status",
      "pass",
    );
    expect(group.querySelector('[data-readiness-check="project"]')).toHaveAttribute(
      "data-status",
      "warn",
    );
    expect(group.querySelector('[data-readiness-check="target"]')).toHaveAttribute(
      "data-status",
      "warn",
    );

    // Locked with active target infers Project pass even when hasActiveProject is omitted
    rerender(
      <PanelShell
        app="after-effects"
        connectionState="locked"
        connectedClients={[]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        onResolveApproval={vi.fn()}
        liveContext={activeContext}
      >
        <div>Body</div>
      </PanelShell>,
    );
    expect(group.querySelector('[data-readiness-check="bridge"]')).toHaveAttribute(
      "data-status",
      "warn",
    );
    expect(group.querySelector('[data-readiness-check="project"]')).toHaveAttribute(
      "data-status",
      "pass",
    );
    expect(group.querySelector('[data-readiness-check="target"]')).toHaveAttribute(
      "data-status",
      "pass",
    );

    // Pairing required -> bridge warn; Error -> bridge fail
    rerender(
      <PanelShell
        app="after-effects"
        connectionState="pairing_required"
        connectedClients={[]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        onResolveApproval={vi.fn()}
      >
        <div>Body</div>
      </PanelShell>,
    );
    expect(group.querySelector('[data-readiness-check="bridge"]')).toHaveAttribute(
      "data-status",
      "warn",
    );

    rerender(
      <PanelShell
        app="after-effects"
        connectionState="error"
        connectedClients={[]}
        activeTab="activity"
        onTabChange={vi.fn()}
        pendingApproval={null}
        onResolveApproval={vi.fn()}
      >
        <div>Body</div>
      </PanelShell>,
    );
    expect(group.querySelector('[data-readiness-check="bridge"]')).toHaveAttribute(
      "data-status",
      "fail",
    );
  });

  it("displays lock-mode 'N refused' badge only when locked with count > 0 and derives count in PulsePanelApp", () => {
    const lockLogs: ActionLogEntry[] = [
      ...sampleLogs,
      {
        id: "log-lock-1",
        app: "after-effects",
        clientId: "codex",
        method: "ae.add_layer",
        tier: "mutate",
        summary: "Refused while locked",
        status: "blocked",
        startedAt: 1_735_300_020_000,
        errorCode: "ERR_PERMISSION_DENIED",
        errorMessage: "Bridge is locked by user",
      },
      {
        id: "log-lock-2",
        app: "after-effects",
        clientId: "claude-code",
        method: "ae.set_property",
        tier: "mutate",
        summary: "Request refused: bridge lock active",
        status: "blocked",
        startedAt: 1_735_300_025_000,
      },
    ];

    // Unlocked: hidden even with lock-blocked logs and explicit lockedRefusedCount
    const { rerender } = render(
      <PulsePanelApp
        {...createBaseProps({
          connectionState: "connected",
          actionLogs: lockLogs,
          lockedRefusedCount: 5,
        })}
      />,
    );
    expect(screen.queryByTestId("lock-refused-count")).not.toBeInTheDocument();

    // Locked with count 0: hidden
    rerender(
      <PulsePanelApp
        {...createBaseProps({
          connectionState: "locked",
          actionLogs: sampleLogs,
        })}
      />,
    );
    expect(screen.queryByTestId("lock-refused-count")).not.toBeInTheDocument();

    // Locked with 2 lock-blocked entries (ignoring non-lock destructive block): shows "2 refused"
    rerender(
      <PulsePanelApp
        {...createBaseProps({
          connectionState: "locked",
          actionLogs: lockLogs,
        })}
      />,
    );
    expect(screen.getByTestId("lock-refused-count")).toHaveTextContent("2 refused");

    // Explicit lockedRefusedCount overrides derived count
    rerender(
      <PulsePanelApp
        {...createBaseProps({
          connectionState: "locked",
          actionLogs: lockLogs,
          lockedRefusedCount: 3,
        })}
      />,
    );
    expect(screen.getByTestId("lock-refused-count")).toHaveTextContent("3 refused");
  });

  it("opens accessible MCP Config modal with secret-free JSON, copies with clipboard/fallback, and dismisses via Close and Escape", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    // Verify default snippets for both apps contain valid JSON and ZERO secrets
    const aeSnippet = buildDefaultMcpConfigSnippet("after-effects");
    const prSnippet = buildDefaultMcpConfigSnippet("premiere");
    const aeParsed = JSON.parse(aeSnippet) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    const prParsed = JSON.parse(prSnippet) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(aeParsed.mcpServers["pulse-ae"]).toEqual({
      command: "node",
      args: ["<path-to-pulse>/apps/pulse-ae/mcp-server/dist/cli.js"],
      env: { PULSE_CLIENT_ID: "antigravity" },
    });
    expect(prParsed.mcpServers["pulse-premiere"]).toEqual({
      command: "node",
      args: ["<path-to-pulse>/apps/pulse-premiere/mcp-server/dist/cli.js"],
      env: { PULSE_CLIENT_ID: "antigravity" },
    });
    for (const snippet of [aeSnippet, prSnippet]) {
      expect(snippet).not.toMatch(/secret|token|pin|pairingKey|password|bearer/i);
    }

    const { rerender } = render(<PulsePanelApp {...createBaseProps({ app: "after-effects" })} />);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "MCP Config" }));
    const dialog = screen.getByRole("dialog", { name: "MCP Client Config" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveTextContent("pulse-ae");
    expect(dialog).toHaveTextContent("<path-to-pulse>/apps/pulse-ae/mcp-server/dist/cli.js");

    // Copy JSON via navigator.clipboard.writeText
    await user.click(within(dialog).getByRole("button", { name: "Copy JSON" }));
    expect(writeText).toHaveBeenCalledWith(aeSnippet);
    expect(within(dialog).getByRole("button", { name: "Copied" })).toBeInTheDocument();

    // Dismiss via Close button
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Reopen for Premiere with execCommand fallback and dismiss via Escape
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });

    rerender(<PulsePanelApp {...createBaseProps({ app: "premiere" })} />);
    await user.click(screen.getByRole("button", { name: "MCP Config" }));
    const prDialog = screen.getByRole("dialog", { name: "MCP Client Config" });
    expect(prDialog).toHaveTextContent("pulse-premiere");

    await user.click(within(prDialog).getByRole("button", { name: "Copy JSON" }));
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(within(prDialog).getByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(document.querySelectorAll("textarea")).toHaveLength(0);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
