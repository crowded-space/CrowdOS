// Pure tray-menu template builder for the desktop shell.
// @ts-ignore - electron is an optional peer dependency; type-only import.
import type { MenuItemConstructorOptions } from "electron";

export interface TrayRecentWorkspace {
  id: string;
  name: string;
}

export interface TrayMenuState {
  recentWorkspaces: TrayRecentWorkspace[];
  runningCount: number;
  pendingApprovals: number;
}

export interface TrayMenuCallbacks {
  onOpen?: () => void;
  onOpenWorkspace?: (workspaceId: string) => void;
  onCheckUpdates?: () => void;
  onQuit?: () => void;
}

export function getTrayMenuTemplate(
  state: TrayMenuState,
  callbacks?: TrayMenuCallbacks,
): MenuItemConstructorOptions[] {
  const recentItems: MenuItemConstructorOptions[] =
    state.recentWorkspaces.length > 0
      ? state.recentWorkspaces.map((ws) => ({
          label: ws.name,
          id: `crowdos:windows:open-channel:${ws.id}`,
          toolTip: "crowdos:windows:open-channel",
          type: "normal",
          ...(callbacks?.onOpenWorkspace ? { click: () => callbacks.onOpenWorkspace?.(ws.id) } : {}),
        }))
      : [{ label: "(No recent workspaces)", enabled: false }];

  const runningLabel =
    state.runningCount > 0
      ? `Pause/Cancel Run (${state.runningCount} running)`
      : "Pause/Cancel Run";
  const approvalsLabel =
    state.pendingApprovals > 0
      ? `Review Approvals (${state.pendingApprovals} pending)`
      : "Review Approvals";

  return [
    ...(callbacks?.onOpen
      ? [
          {
            label: "Open CrowdOS",
            id: "crowdos:windows:open",
            click: () => callbacks.onOpen?.(),
          } as MenuItemConstructorOptions,
          { type: "separator" as const },
        ]
      : []),
    { label: "Open Recent", submenu: recentItems },
    { type: "separator" },
    {
      label: runningLabel,
      id: "crowdos:runs:pause-cancel",
      toolTip: "crowdos:runs:pause-cancel",
      enabled: state.runningCount > 0,
    },
    {
      label: approvalsLabel,
      id: "crowdos:approvals:list",
      toolTip: "crowdos:approvals:list",
      enabled: state.pendingApprovals > 0,
    },
    { type: "separator" },
    {
      label: "Check for Updates",
      id: "crowdos:updater:check",
      toolTip: "crowdos:updater:check",
      ...(callbacks?.onCheckUpdates ? { click: () => callbacks.onCheckUpdates?.() } : {}),
    },
    { type: "separator" },
    {
      label: "Quit",
      role: "quit",
      ...(callbacks?.onQuit ? { click: () => callbacks.onQuit?.() } : {}),
    },
  ];
}
