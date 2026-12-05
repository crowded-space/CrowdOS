import {
  SANDBOX_EDITOR_HEIGHT_KEY_PREFIX,
  safeGet,
  safeRemove,
  safeSet,
} from '@/src/config/desktop-storage';

export type sandboxViewMode = 'min' | 'dock' | 'full';

export const SANDBOX_MIN_H = 46;
export const SANDBOX_DEFAULT_DOCK_RATIO = 0.3;
export const SANDBOX_MIN_DOCK_H = 140;
export const SANDBOX_SNAP_MIN_THRESHOLD = 78;
export const SANDBOX_SNAP_FULL_MARGIN = 16;

export interface sandboxDragResolution {
  view: sandboxViewMode;
  height: number;
  customDockH: number | null;
}

/** Chevron toggles collapsed -> docked, and from docked or maximized -> collapsed. */
export function nextViewOnChevron(current: sandboxViewMode): sandboxViewMode {
  return current === 'min' ? 'dock' : 'min';
}

/** Maximize toggles between full and collapsed; from docked it enters full. */
export function nextViewOnMaximize(current: sandboxViewMode): sandboxViewMode {
  return current === 'full' ? 'min' : 'full';
}

/** Default docked height is 30% of available height, bounded by min-dock and full height. */
export function resolveDefaultDockHeight(fullH: number): number {
  const safeFullH = Number.isFinite(fullH) ? fullH : SANDBOX_MIN_H;
  const maxH = Math.max(SANDBOX_MIN_H, safeFullH);
  return Math.min(maxH, Math.max(SANDBOX_MIN_DOCK_H, Math.round(safeFullH * SANDBOX_DEFAULT_DOCK_RATIO)));
}

/** Clamp a custom dock height within [min(SANDBOX_MIN_DOCK_H, maxH), maxH]. */
export function clampDockHeight(height: number, fullH: number): number {
  if (!Number.isFinite(height)) {
    return resolveDefaultDockHeight(fullH);
  }
  const safeFullH = Number.isFinite(fullH) ? fullH : SANDBOX_MIN_H;
  const maxH = Math.max(SANDBOX_MIN_H, safeFullH);
  const minDockH = Math.min(SANDBOX_MIN_DOCK_H, maxH);
  return Math.max(minDockH, Math.min(maxH, Math.round(height)));
}

/** Resolve pixel height for a given editor view mode. */
export function resolveEditorHeight(
  view: sandboxViewMode,
  fullH: number,
  customDockH: number | null,
): number {
  if (view === 'min') return SANDBOX_MIN_H;
  const safeFullH = Number.isFinite(fullH) ? fullH : SANDBOX_MIN_H;
  if (view === 'full') return Math.max(SANDBOX_MIN_H, safeFullH);
  return customDockH !== null ? clampDockHeight(customDockH, fullH) : resolveDefaultDockHeight(fullH);
}

/**
 * Resolve drag height with snap-to-min and snap-to-full zones.
 * Snapping to min or full preserves the previous custom dock height so a later
 * chevron expand restores the user's preferred docked height.
 */
export function resolveDragHeight(
  rawHeight: number,
  fullH: number,
  previousCustomDockH: number | null,
): sandboxDragResolution {
  const safeFullH = Number.isFinite(fullH) ? fullH : SANDBOX_MIN_H;
  const maxH = Math.max(SANDBOX_MIN_H, safeFullH);
  const safeRaw = Number.isFinite(rawHeight) ? rawHeight : resolveDefaultDockHeight(safeFullH);

  if (safeRaw <= SANDBOX_SNAP_MIN_THRESHOLD) {
    return {
      view: 'min',
      height: SANDBOX_MIN_H,
      customDockH: previousCustomDockH,
    };
  }

  if (safeRaw >= safeFullH - SANDBOX_SNAP_FULL_MARGIN) {
    return {
      view: 'full',
      height: maxH,
      customDockH: previousCustomDockH,
    };
  }

  const nextDockH = clampDockHeight(safeRaw, safeFullH);
  return {
    view: 'dock',
    height: nextDockH,
    customDockH: nextDockH,
  };
}

export function sandboxEditorHeightKey(workspaceId?: string | null): string {
  return `${SANDBOX_EDITOR_HEIGHT_KEY_PREFIX}${workspaceId || 'default'}`;
}

export function loadCustomDockHeight(workspaceId?: string | null): number | null {
  const raw = safeGet(sandboxEditorHeightKey(workspaceId));
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed);
}

export function saveCustomDockHeight(
  workspaceId: string | null | undefined,
  height: number | null,
): void {
  const key = sandboxEditorHeightKey(workspaceId);
  if (height === null || !Number.isFinite(height) || height <= 0) {
    safeRemove(key);
    return;
  }
  safeSet(key, String(Math.round(height)));
}
