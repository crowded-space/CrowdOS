import { safeGet, safeSet } from '@/src/config/desktop-storage';

export type leftPanelMode = 'expanded' | 'rail';

export interface leftPanelLayout {
  mode: leftPanelMode;
  width: number;
}

export const LEFT_PANEL_LAYOUT_KEY = 'crowdos_left_panel_layout';
export const RIGHT_PANEL_WIDTH_KEY = 'crowdos_right_panel_width';

export const LEFT_DEFAULT_W = 260;
export const LEFT_MIN_EXPANDED_W = 130;
export const LEFT_MAX_W = 390;
export const LEFT_RAIL_W = 72;
export const LEFT_COLLAPSE_THRESHOLD_W = 130;
export const LEFT_EXPAND_THRESHOLD_W = 145;

export const RIGHT_DEFAULT_W = 260;
export const RIGHT_MIN_W = 130;
export const RIGHT_MAX_W = 390;

const CATEGORY_ACCENT_PALETTE: readonly string[] = [
  'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
  'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  'bg-amber-500/15 text-amber-300 border-amber-500/30',
  'bg-rose-500/15 text-rose-300 border-rose-500/30',
  'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
  'bg-violet-500/15 text-violet-300 border-violet-500/30',
];

export function clampLeftExpandedWidth(w: number): number {
  if (!Number.isFinite(w)) return LEFT_DEFAULT_W;
  return Math.max(LEFT_MIN_EXPANDED_W, Math.min(LEFT_MAX_W, Math.round(w)));
}

export function clampRightWidth(w: number): number {
  if (!Number.isFinite(w)) return RIGHT_DEFAULT_W;
  return Math.max(RIGHT_MIN_W, Math.min(RIGHT_MAX_W, Math.round(w)));
}

/**
 * Resolve left panel drag with a 15px hysteresis band between rail and expanded:
 * - Expanded collapses to rail at <= 130px, preserving a usable restore width (>= 180px).
 * - Rail expands back only at >= 145px.
 */
export function resolveLeftDrag(rawWidth: number, current: leftPanelLayout): leftPanelLayout {
  if (!Number.isFinite(rawWidth)) return current;

  if (current.mode === 'expanded') {
    if (rawWidth <= LEFT_COLLAPSE_THRESHOLD_W) {
      return {
        mode: 'rail',
        width: Math.max(180, clampLeftExpandedWidth(current.width)),
      };
    }
    return {
      mode: 'expanded',
      width: clampLeftExpandedWidth(rawWidth),
    };
  }

  if (rawWidth >= LEFT_EXPAND_THRESHOLD_W) {
    return {
      mode: 'expanded',
      width: clampLeftExpandedWidth(rawWidth),
    };
  }

  return current;
}

export function getEffectiveLeftWidth(layout: leftPanelLayout): number {
  return layout.mode === 'rail' ? LEFT_RAIL_W : clampLeftExpandedWidth(layout.width);
}

export function toggleLeftPanelMode(current: leftPanelLayout): leftPanelLayout {
  return {
    mode: current.mode === 'expanded' ? 'rail' : 'expanded',
    width: current.width,
  };
}

/**
 * Derive 1-2 character uppercase initials from a channel/category name.
 * Splits on whitespace, '-', '_', and '/'; falls back to '#' if no alphanumeric chars exist.
 */
export function deriveInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '#';

  const tokens = trimmed
    .split(/[\s\-_/]+/)
    .map(token => token.replace(/[^a-zA-Z0-9]/g, ''))
    .filter(token => token.length > 0);

  if (tokens.length === 0) return '#';
  if (tokens.length === 1) return tokens[0].slice(0, 2).toUpperCase();
  return `${tokens[0][0]}${tokens[1][0]}`.toUpperCase();
}

/** Deterministic subtle accent tint classes for rail category/channel badges. */
export function categoryAccentClass(idOrName: string): string {
  let hash = 2166136261;
  for (let i = 0; i < idOrName.length; i++) {
    hash ^= idOrName.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % CATEGORY_ACCENT_PALETTE.length;
  return CATEGORY_ACCENT_PALETTE[index];
}

export function loadLeftPanelLayout(): leftPanelLayout {
  const fallback: leftPanelLayout = { mode: 'expanded', width: LEFT_DEFAULT_W };
  const raw = safeGet(LEFT_PANEL_LAYOUT_KEY);
  if (!raw) return fallback;

  try {
    const parsed = JSON.parse(raw) as { mode?: unknown; width?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return fallback;
    const mode: leftPanelMode =
      parsed.mode === 'rail' || parsed.mode === 'expanded' ? parsed.mode : 'expanded';
    const width =
      typeof parsed.width === 'number' && Number.isFinite(parsed.width)
        ? clampLeftExpandedWidth(parsed.width)
        : LEFT_DEFAULT_W;
    return { mode, width };
  } catch {
    return fallback;
  }
}

export function saveLeftPanelLayout(layout: leftPanelLayout): void {
  const safeLayout: leftPanelLayout = {
    mode: layout.mode === 'rail' ? 'rail' : 'expanded',
    width: clampLeftExpandedWidth(layout.width),
  };
  safeSet(LEFT_PANEL_LAYOUT_KEY, JSON.stringify(safeLayout));
}

export function loadRightPanelWidth(): number {
  const raw = safeGet(RIGHT_PANEL_WIDTH_KEY);
  if (!raw) return RIGHT_DEFAULT_W;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return RIGHT_DEFAULT_W;
  return clampRightWidth(parsed);
}

export function saveRightPanelWidth(width: number): void {
  safeSet(RIGHT_PANEL_WIDTH_KEY, String(clampRightWidth(width)));
}
