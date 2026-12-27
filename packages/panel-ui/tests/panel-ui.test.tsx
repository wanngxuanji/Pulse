import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ActionLogEntry,
  AeEffectInfo,
  ApprovalRequest,
  HostCapabilities,
} from "@pulse/protocol";
import {
  ActionLogView,
  PanelShell,
  PluginCatalogView,
  PulsePanelApp,
  SecuritySettingsView,
  type ActivePairingDisplay,
  type PulsePanelProps,
} from "../src/index.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

    expect(screen.getByText("Pulse · After Effects")).toBeInTheDocument();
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
    expect(screen.getByText("Pulse · Premiere Pro")).toBeInTheDocument();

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
});
