// Pure notification gating and deep-link mapping for the desktop shell.

export interface DesktopNotification {
  title: string;
  body: string;
  channelId?: string;
  workspaceId?: string;
  runId?: string;
}

export type CrowdosDeepLink =
  | `crowdos://c/${string}`
  | `crowdos://w/${string}/${string}`
  | `crowdos://w/${string}`
  | "crowdos://";

export interface NotificationAction {
  deepLink: CrowdosDeepLink;
}

const NATIVE_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "approval-requested",
]);

export function shouldShowNativeNotification(runStatus: string): boolean {
  const normalized = runStatus.trim().toLowerCase().replace(/_/g, "-");
  return NATIVE_STATUSES.has(normalized);
}

export function buildNotificationAction(
  notification: DesktopNotification,
): NotificationAction {
  const raw = (notification.channelId ?? "").trim();
  const parts = raw
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length >= 2) {
    return { deepLink: `crowdos://w/${parts[0]}/${parts[1]}` };
  }
  if (parts.length === 1) {
    return { deepLink: `crowdos://c/${parts[0]}` };
  }
  const wsId = (notification.workspaceId ?? "").trim();
  if (wsId.length > 0) {
    return { deepLink: `crowdos://w/${wsId}` };
  }
  return { deepLink: "crowdos://" };
}
