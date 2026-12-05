// Renderer storage split for desktop (P1c, Zero-Auth: PIN stays in localStorage).
// `ui-pref` stays in localStorage; `cursor` is quota-guarded/evictable; `unknown` is refetchable cache.
// Keep this module sync/localStorage-only (must NOT depend on window.crowdos).

export type StorageKind = 'ui-pref' | 'cursor' | 'unknown';

/** Small UI prefs that stay in localStorage (never auto-evicted). */
export const UI_PREF_KEYS: readonly string[] = [
  'crowdos_pin',
  'crowdos_active_channel',
  'crowdos_active_workspace',
  'crowdos_pinned_modes',
  'crowdos_selected_mode',
  'crowdos_is_pinned',
  'crowdos_muted_channels',
  'crowdos_quick_access',
  'crowdos_sandbox_editor_height',
  'crowdos_left_panel_layout',
  'crowdos_right_panel_width',
];

/** Prefix for legacy per-channel mute flags; shares `ui-pref` classification. */
export const MUTE_KEY_PREFIX = 'crowdos_mute_';

/** Prefix for per-workspace sandbox editor height prefs; shares `ui-pref` classification. */
export const SANDBOX_EDITOR_HEIGHT_KEY_PREFIX = 'crowdos_sandbox_editor_height_';

/**
 * Restart-survival mirrors. Future home: main userData (cursors.json).
 * For now localStorage with quota guard — largest entry is evicted first.
 */
export const CURSOR_KEYS: readonly string[] = [
  'crowdos_seq_cursors',
  'crowdos_messages',
  'crowdos_drafts',
  'crowdos_outbox',
  'crowdos_jobs_by_run',
];

function hasLocalStorage(): boolean {
  return typeof localStorage !== 'undefined';
}

export function getStorageKind(key: string): StorageKind {
  if (!key) return 'unknown';
  if ((UI_PREF_KEYS as readonly string[]).indexOf(key) !== -1) return 'ui-pref';
  if (key === 'crowdos_muted_channels' || key.indexOf(MUTE_KEY_PREFIX) === 0) return 'ui-pref';
  if (key.indexOf(SANDBOX_EDITOR_HEIGHT_KEY_PREFIX) === 0) return 'ui-pref';
  if ((CURSOR_KEYS as readonly string[]).indexOf(key) !== -1) return 'cursor';
  return 'unknown';
}

export function safeGet(key: string): string | null {
  if (!hasLocalStorage() || !key) return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeRemove(key: string): void {
  if (!hasLocalStorage() || !key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore (private-mode / unavailable storage)
  }
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  if (e.name === 'QuotaExceededError') return true;
  if (e.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
  if (e.code === 22) return true;
  return false;
}

/** Remove the largest CURSOR_KEYS mirror to free quota. Returns evicted key or null. */
function evictLargestCursorMirror(excludeKey?: string): string | null {
  if (!hasLocalStorage()) return null;
  let largestKey: string | null = null;
  let largestSize = 0;
  for (const k of CURSOR_KEYS) {
    if (k === excludeKey) continue;
    let size = 0;
    try {
      const v = localStorage.getItem(k);
      size = v ? v.length : 0;
    } catch {
      size = 0;
    }
    if (size > largestSize) {
      largestSize = size;
      largestKey = k;
    }
  }
  // Fall back to the key being written if it is itself a cursor mirror and
  // nothing else was found (e.g. single huge crowdos_messages value).
  if (!largestKey && excludeKey && (CURSOR_KEYS as readonly string[]).indexOf(excludeKey) !== -1) {
    largestKey = excludeKey;
  }
  if (!largestKey) return null;
  try {
    localStorage.removeItem(largestKey);
  } catch {
    return null;
  }
  return largestKey;
}

export function safeSet(key: string, value: string): void {
  if (!hasLocalStorage() || !key) return;
  try {
    localStorage.setItem(key, value);
    return;
  } catch (err) {
    if (!isQuotaError(err)) return;
  }
  // On QuotaExceededError: drop the largest CURSOR_KEYS mirror, retry once.
  evictLargestCursorMirror(key);
  try {
    localStorage.setItem(key, value);
  } catch {
    // give up — caller state stays in memory; never throw from storage helper
  }
}
