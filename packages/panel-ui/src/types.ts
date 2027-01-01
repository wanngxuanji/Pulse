import type { ReactNode } from "react";
import type {
  ActionLogEntry,
  AeEffectInfo,
  ApprovalDecision,
  ApprovalRequest,
  HostCapabilities,
  LiveContextSummary,
  PulseAppId,
} from "@pulse/protocol";

export type ConnectionState = "listening" | "connected" | "locked" | "pairing_required" | "error";

export type PanelTab = "activity" | "plugins" | "security";

export interface ActivePairingDisplay {
  clientId: string;
  pin: string;
  pairingKey: string;
  expiresAt: number;
}

export interface LiveContextBarProps {
  app: PulseAppId;
  context: LiveContextSummary | null;
  isRefreshing?: boolean;
  onRefresh?: () => void | Promise<void>;
  onQuickAction?: () => void | Promise<void>;
  quickActionLabel?: string;
}

export interface PulsePanelProps {
  app: PulseAppId;
  connectionState: ConnectionState;
  port?: number | null;
  connectedClients: string[];
  pairedClients: string[];
  capabilities: HostCapabilities | null;
  actionLogs: ActionLogEntry[];
  effects: AeEffectInfo[];
  isScanningEffects?: boolean;
  pendingApproval: ApprovalRequest | null;
  confirmMutations: boolean;
  allowDestructive: boolean;
  approveAllUntil?: number | null;
  activePairing: ActivePairingDisplay | null;
  liveContext?: LiveContextSummary | null;
  hasActiveProject?: boolean;
  lockedRefusedCount?: number;
  mcpConfigJson?: string;
  isRefreshingContext?: boolean;
  onRefreshContext?: () => void | Promise<void>;
  onQuickAction?: () => void | Promise<void>;
  quickActionLabel?: string;
  onStartPairing: (clientId: string) => void | Promise<void>;
  onRevokeClient: (clientId: string) => void | Promise<void>;
  onToggleConfirmMutations: (enabled: boolean) => void;
  onToggleAllowDestructive: (enabled: boolean) => void;
  onResolveApproval: (requestId: string, decision: ApprovalDecision) => void;
  onRescanEffects: () => void | Promise<void>;
  onUndoAction?: (entry: ActionLogEntry) => void | Promise<void>;
  onExportLogs?: () => void;
  onToggleLock?: () => void;
}

export interface PanelShellProps {
  app: PulseAppId;
  connectionState: ConnectionState;
  port?: number | null;
  connectedClients: string[];
  activeTab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  pendingApproval: ApprovalRequest | null;
  approveAllUntil?: number | null;
  liveContext?: LiveContextSummary | null;
  hasActiveProject?: boolean;
  lockedRefusedCount?: number;
  mcpConfigJson?: string;
  isRefreshingContext?: boolean;
  onRefreshContext?: () => void | Promise<void>;
  onQuickAction?: () => void | Promise<void>;
  quickActionLabel?: string;
  onResolveApproval: (requestId: string, decision: ApprovalDecision) => void;
  onToggleLock?: () => void;
  activityAlertCount?: number;
  effectCount?: number;
  children: ReactNode;
}

export interface ActionLogViewProps {
  entries: ActionLogEntry[];
  onUndoAction?: (entry: ActionLogEntry) => void | Promise<void>;
  onExportLogs?: () => void;
}

export interface PluginCatalogViewProps {
  effects: AeEffectInfo[];
  capabilities?: HostCapabilities | null;
  isScanningEffects?: boolean;
  onRescanEffects: () => void | Promise<void>;
}

export interface SecuritySettingsViewProps {
  connectedClients: string[];
  pairedClients: string[];
  capabilities: HostCapabilities | null;
  confirmMutations: boolean;
  allowDestructive: boolean;
  approveAllUntil?: number | null;
  activePairing: ActivePairingDisplay | null;
  onStartPairing: (clientId: string) => void | Promise<void>;
  onRevokeClient: (clientId: string) => void | Promise<void>;
  onToggleConfirmMutations: (enabled: boolean) => void;
  onToggleAllowDestructive: (enabled: boolean) => void;
}
