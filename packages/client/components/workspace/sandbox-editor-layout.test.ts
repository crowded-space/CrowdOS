import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SANDBOX_DEFAULT_DOCK_RATIO,
  SANDBOX_MIN_DOCK_H,
  SANDBOX_MIN_H,
  SANDBOX_SNAP_FULL_MARGIN,
  SANDBOX_SNAP_MIN_THRESHOLD,
  clampDockHeight,
  loadCustomDockHeight,
  nextViewOnChevron,
  nextViewOnMaximize,
  resolveDefaultDockHeight,
  resolveDragHeight,
  resolveEditorHeight,
  sandboxEditorHeightKey,
  saveCustomDockHeight,
} from './sandbox-editor-layout';
import {
  SANDBOX_EDITOR_HEIGHT_KEY_PREFIX,
  getStorageKind,
} from '@/src/config/desktop-storage';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('sandbox-editor-layout', () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  describe('view transitions', () => {
    it('chevron expands min -> dock and minimizes dock/full -> min', () => {
      expect(nextViewOnChevron('min')).toBe('dock');
      expect(nextViewOnChevron('dock')).toBe('min');
      expect(nextViewOnChevron('full')).toBe('min');
    });

    it('maximize toggles full <-> min and enters full from dock', () => {
      expect(nextViewOnMaximize('min')).toBe('full');
      expect(nextViewOnMaximize('dock')).toBe('full');
      expect(nextViewOnMaximize('full')).toBe('min');
    });
  });

  describe('height resolution & clamping', () => {
    it('resolves default dock height to 30% of fullH when above SANDBOX_MIN_DOCK_H', () => {
      expect(resolveDefaultDockHeight(1000)).toBe(Math.round(1000 * SANDBOX_DEFAULT_DOCK_RATIO));
    });

    it('enforces SANDBOX_MIN_DOCK_H when 30% is smaller, and caps at fullH', () => {
      expect(resolveDefaultDockHeight(300)).toBe(SANDBOX_MIN_DOCK_H);
      expect(resolveDefaultDockHeight(100)).toBe(100);
      expect(resolveDefaultDockHeight(20)).toBe(SANDBOX_MIN_H);
    });

    it('clamps custom dock height to valid bounds', () => {
      expect(clampDockHeight(50, 800)).toBe(SANDBOX_MIN_DOCK_H);
      expect(clampDockHeight(950, 800)).toBe(800);
      expect(clampDockHeight(245.6, 800)).toBe(246);
      expect(clampDockHeight(Number.NaN, 800)).toBe(resolveDefaultDockHeight(800));
    });

    it('resolves editor height for min, full, and dock (default and custom)', () => {
      expect(resolveEditorHeight('min', 800, 320)).toBe(SANDBOX_MIN_H);
      expect(resolveEditorHeight('full', 800, 320)).toBe(800);
      expect(resolveEditorHeight('full', 20, null)).toBe(SANDBOX_MIN_H);
      expect(resolveEditorHeight('dock', 800, null)).toBe(240);
      expect(resolveEditorHeight('dock', 800, 350)).toBe(350);
      expect(resolveEditorHeight('dock', 800, 999)).toBe(800);
    });
  });

  describe('drag snap resolution', () => {
    it('snaps to min when rawHeight <= SANDBOX_SNAP_MIN_THRESHOLD and preserves customDockH', () => {
      expect(resolveDragHeight(SANDBOX_SNAP_MIN_THRESHOLD, 800, 300)).toEqual({
        view: 'min',
        height: SANDBOX_MIN_H,
        customDockH: 300,
      });
      expect(resolveDragHeight(10, 800, null)).toEqual({
        view: 'min',
        height: SANDBOX_MIN_H,
        customDockH: null,
      });
    });

    it('snaps to full when rawHeight >= fullH - SANDBOX_SNAP_FULL_MARGIN and preserves customDockH', () => {
      expect(resolveDragHeight(800 - SANDBOX_SNAP_FULL_MARGIN, 800, 260)).toEqual({
        view: 'full',
        height: 800,
        customDockH: 260,
      });
    });

    it('clamps intermediate drag heights to dock and updates customDockH', () => {
      expect(resolveDragHeight(100, 800, 260)).toEqual({
        view: 'dock',
        height: SANDBOX_MIN_DOCK_H,
        customDockH: SANDBOX_MIN_DOCK_H,
      });
      expect(resolveDragHeight(312.4, 800, 260)).toEqual({
        view: 'dock',
        height: 312,
        customDockH: 312,
      });
    });
  });

  describe('persistence & storage classification', () => {
    it('builds workspace-scoped keys and classifies them as ui-pref', () => {
      expect(sandboxEditorHeightKey('ws-1')).toBe(`${SANDBOX_EDITOR_HEIGHT_KEY_PREFIX}ws-1`);
      expect(sandboxEditorHeightKey(null)).toBe(`${SANDBOX_EDITOR_HEIGHT_KEY_PREFIX}default`);
      expect(sandboxEditorHeightKey(undefined)).toBe(`${SANDBOX_EDITOR_HEIGHT_KEY_PREFIX}default`);
      expect(getStorageKind(sandboxEditorHeightKey('ws-1'))).toBe('ui-pref');
      expect(getStorageKind('crowdos_sandbox_editor_height')).toBe('ui-pref');
    });

    it('round-trips custom dock height per workspace', () => {
      expect(loadCustomDockHeight('ws-a')).toBeNull();
      saveCustomDockHeight('ws-a', 320.4);
      saveCustomDockHeight('ws-b', 410);
      expect(loadCustomDockHeight('ws-a')).toBe(320);
      expect(loadCustomDockHeight('ws-b')).toBe(410);

      saveCustomDockHeight('ws-a', null);
      expect(loadCustomDockHeight('ws-a')).toBeNull();
      expect(loadCustomDockHeight('ws-b')).toBe(410);
    });

    it('returns null on corrupt, NaN, or non-positive stored values', () => {
      const key = sandboxEditorHeightKey('ws-bad');
      localStorage.setItem(key, 'not-a-number');
      expect(loadCustomDockHeight('ws-bad')).toBeNull();

      localStorage.setItem(key, '-50');
      expect(loadCustomDockHeight('ws-bad')).toBeNull();

      localStorage.setItem(key, '0');
      expect(loadCustomDockHeight('ws-bad')).toBeNull();

      localStorage.setItem(key, 'Infinity');
      expect(loadCustomDockHeight('ws-bad')).toBeNull();
    });

    it('removes key when saving invalid height', () => {
      saveCustomDockHeight('ws-x', 250);
      expect(loadCustomDockHeight('ws-x')).toBe(250);
      saveCustomDockHeight('ws-x', Number.NaN);
      expect(loadCustomDockHeight('ws-x')).toBeNull();
      saveCustomDockHeight('ws-y', -10);
      expect(loadCustomDockHeight('ws-y')).toBeNull();
    });
  });
});
