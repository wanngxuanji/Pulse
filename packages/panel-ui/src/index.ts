import { createElement, useMemo, useState } from "react";
import { ActionLogView } from "./components/ActionLogView.js";
import { PanelShell } from "./components/PanelShell.js";
import { PluginCatalogView } from "./components/PluginCatalogView.js";
import { SecuritySettingsView } from "./components/SecuritySettingsView.js";
import type { PanelTab, PulsePanelProps } from "./types.js";

export function PulsePanelApp({
  app,
  connectionState,
  port,
  connectedClients,
  pairedClients,
  capabilities,
  actionLogs,
  effects,
  isScanningEffects,
  pendingApproval,
  confirmMutations,
  allowDestructive,
  approveAllUntil,
  activePairing,
  liveContext,
  hasActiveProject,
  lockedRefusedCount,
  mcpConfigJson,
  isRefreshingContext,
  onRefreshContext,
  onQuickAction,
  quickActionLabel,
  onStartPairing,
  onRevokeClient,
  onToggleConfirmMutations,
  onToggleAllowDestructive,
  onResolveApproval,
  onRescanEffects,
  onUndoAction,
  onExportLogs,
  onToggleLock,
}: PulsePanelProps) {
  const [activeTab, setActiveTab] = useState<PanelTab>("activity");

  const activityAlertCount = useMemo(
    () =>
      actionLogs.filter((entry) => entry.status === "error" || entry.status === "blocked").length,
    [actionLogs],
  );

  const effectiveLockedRefusedCount = useMemo(
    () =>
      lockedRefusedCount ??
      actionLogs.filter(
        (entry) =>
          entry.status === "blocked" &&
          /\block(?:ed)?\b/i.test(entry.errorMessage ?? entry.summary),
      ).length,
    [actionLogs, lockedRefusedCount],
  );

  let activeView = null;
  if (activeTab === "activity") {
    activeView = createElement(ActionLogView, {
      entries: actionLogs,
      onUndoAction,
      onExportLogs,
    });
  } else if (activeTab === "plugins") {
    activeView = createElement(PluginCatalogView, {
      effects,
      capabilities,
      isScanningEffects,
      onRescanEffects,
    });
  } else {
    activeView = createElement(SecuritySettingsView, {
      connectedClients,
      pairedClients,
      capabilities,
      confirmMutations,
      allowDestructive,
      approveAllUntil,
      activePairing,
      onStartPairing,
      onRevokeClient,
      onToggleConfirmMutations,
      onToggleAllowDestructive,
    });
  }

  return createElement(PanelShell, {
    app,
    connectionState,
    port,
    connectedClients,
    activeTab,
    onTabChange: setActiveTab,
    pendingApproval,
    approveAllUntil,
    liveContext,
    hasActiveProject,
    lockedRefusedCount: effectiveLockedRefusedCount,
    mcpConfigJson,
    isRefreshingContext,
    onRefreshContext,
    onQuickAction,
    quickActionLabel,
    onResolveApproval,
    onToggleLock,
    activityAlertCount,
    effectCount: effects.length,
    children: activeView,
  });
}

export { ActionLogView } from "./components/ActionLogView.js";
export { LiveContextBar } from "./components/LiveContextBar.js";
export { PanelShell, buildDefaultMcpConfigSnippet } from "./components/PanelShell.js";
export { PluginCatalogView } from "./components/PluginCatalogView.js";
export { SecuritySettingsView } from "./components/SecuritySettingsView.js";
export {
  CEP_EXTENSION_IDS,
  CepIpcPanelController,
  KeepAliveIpcHost,
  createAdobeCepEventBus,
  getCepIpcEventTypes,
  type AdobeCepEventBridge,
  type CepEventBus,
  type CepIpcEventLike,
  type CepIpcEventTypes,
  type CepIpcPanelControllerOptions,
  type KeepAliveBaseSnapshot,
  type KeepAliveIpcHostOptions,
  type KeepAliveRuntimeLike,
} from "./cep-ipc.js";
export type {
  ActionLogViewProps,
  ActivePairingDisplay,
  ConnectionState,
  LiveContextBarProps,
  PanelShellProps,
  PanelTab,
  PluginCatalogViewProps,
  PulsePanelProps,
  SecuritySettingsViewProps,
} from "./types.js";
