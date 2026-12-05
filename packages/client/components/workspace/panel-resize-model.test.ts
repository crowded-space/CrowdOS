import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LEFT_COLLAPSE_THRESHOLD_W,
  LEFT_DEFAULT_W,
  LEFT_EXPAND_THRESHOLD_W,
  LEFT_MAX_W,
  LEFT_MIN_EXPANDED_W,
  LEFT_PANEL_LAYOUT_KEY,
  LEFT_RAIL_W,
  RIGHT_DEFAULT_W,
  RIGHT_MAX_W,
  RIGHT_MIN_W,
  RIGHT_PANEL_WIDTH_KEY,
  categoryAccentClass,
  clampLeftExpandedWidth,
  clampRightWidth,
  deriveInitials,
  getEffectiveLeftWidth,
  loadLeftPanelLayout,
  loadRightPanelWidth,
  resolveLeftDrag,
  saveLeftPanelLayout,
  saveRightPanelWidth,
  toggleLeftPanelMode,
} from './panel-resize-model';
import { getStorageKind } from '@/src/config/desktop-storage';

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

describe('panel-resize-model', () => {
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

  describe('clamping', () => {
    it('clamps left expanded width to [130, 390] and handles non-finite values', () => {
      expect(clampLeftExpandedWidth(50)).toBe(LEFT_MIN_EXPANDED_W);
      expect(clampLeftExpandedWidth(500)).toBe(LEFT_MAX_W);
      expect(clampLeftExpandedWidth(244.7)).toBe(245);
      expect(clampLeftExpandedWidth(Number.NaN)).toBe(LEFT_DEFAULT_W);
    });

    it('clamps right panel width to [130, 390] and handles non-finite values', () => {
      expect(clampRightWidth(80)).toBe(RIGHT_MIN_W);
      expect(clampRightWidth(600)).toBe(RIGHT_MAX_W);
      expect(clampRightWidth(310.2)).toBe(310);
      expect(clampRightWidth(Number.POSITIVE_INFINITY)).toBe(RIGHT_DEFAULT_W);
    });
  });

  describe('left panel drag & 15px hysteresis', () => {
    it('collapses expanded -> rail at <= 130px and preserves >= 180px restore width', () => {
      expect(resolveLeftDrag(LEFT_COLLAPSE_THRESHOLD_W, { mode: 'expanded', width: 260 })).toEqual({
        mode: 'rail',
        width: 260,
      });
      expect(resolveLeftDrag(90, { mode: 'expanded', width: 150 })).toEqual({
        mode: 'rail',
        width: 180,
      });
    });

    it('stays expanded above 130px and clamps width', () => {
      expect(resolveLeftDrag(131, { mode: 'expanded', width: 260 })).toEqual({
        mode: 'expanded',
        width: 131,
      });
      expect(resolveLeftDrag(500, { mode: 'expanded', width: 260 })).toEqual({
        mode: 'expanded',
        width: LEFT_MAX_W,
      });
    });

    it('keeps rail inside hysteresis band (< 145px) and expands back at >= 145px', () => {
      const rail = { mode: 'rail' as const, width: 240 };
      expect(resolveLeftDrag(135, rail)).toEqual(rail);
      expect(resolveLeftDrag(LEFT_EXPAND_THRESHOLD_W - 1, rail)).toEqual(rail);
      expect(resolveLeftDrag(LEFT_EXPAND_THRESHOLD_W, rail)).toEqual({
        mode: 'expanded',
        width: LEFT_EXPAND_THRESHOLD_W,
      });
    });

    it('computes effective width and toggles mode preserving width', () => {
      expect(getEffectiveLeftWidth({ mode: 'rail', width: 280 })).toBe(LEFT_RAIL_W);
      expect(getEffectiveLeftWidth({ mode: 'expanded', width: 280 })).toBe(280);
      expect(toggleLeftPanelMode({ mode: 'expanded', width: 280 })).toEqual({
        mode: 'rail',
        width: 280,
      });
      expect(toggleLeftPanelMode({ mode: 'rail', width: 280 })).toEqual({
        mode: 'expanded',
        width: 280,
      });
    });
  });

  describe('initials & category accents', () => {
    it('derives 1-2 char uppercase initials from channel/category names', () => {
      expect(deriveInitials('general')).toBe('GE');
      expect(deriveInitials('my-channel')).toBe('MC');
      expect(deriveInitials('team_alpha/beta')).toBe('TA');
      expect(deriveInitials('ops room')).toBe('OR');
      expect(deriveInitials('x')).toBe('X');
      expect(deriveInitials('   ')).toBe('#');
      expect(deriveInitials('---!!')).toBe('#');
    });

    it('returns deterministic non-empty accent classes for category ids', () => {
      const a1 = categoryAccentClass('cat-engineering');
      const a2 = categoryAccentClass('cat-engineering');
      expect(a1).toBe(a2);
      expect(a1.length).toBeGreaterThan(0);
    });
  });

  describe('persistence & storage classification', () => {
    it('classifies left and right panel keys as ui-pref', () => {
      expect(getStorageKind(LEFT_PANEL_LAYOUT_KEY)).toBe('ui-pref');
      expect(getStorageKind(RIGHT_PANEL_WIDTH_KEY)).toBe('ui-pref');
    });

    it('round-trips left panel layout and recovers from corrupt storage', () => {
      expect(loadLeftPanelLayout()).toEqual({ mode: 'expanded', width: LEFT_DEFAULT_W });

      saveLeftPanelLayout({ mode: 'rail', width: 310 });
      expect(loadLeftPanelLayout()).toEqual({ mode: 'rail', width: 310 });

      localStorage.setItem(LEFT_PANEL_LAYOUT_KEY, '{bad-json');
      expect(loadLeftPanelLayout()).toEqual({ mode: 'expanded', width: LEFT_DEFAULT_W });

      localStorage.setItem(LEFT_PANEL_LAYOUT_KEY, JSON.stringify({ mode: 'invalid', width: 999 }));
      expect(loadLeftPanelLayout()).toEqual({ mode: 'expanded', width: LEFT_MAX_W });
    });

    it('round-trips right panel width and recovers from corrupt storage', () => {
      expect(loadRightPanelWidth()).toBe(RIGHT_DEFAULT_W);

      saveRightPanelWidth(335.4);
      expect(loadRightPanelWidth()).toBe(335);

      localStorage.setItem(RIGHT_PANEL_WIDTH_KEY, 'not-a-number');
      expect(loadRightPanelWidth()).toBe(RIGHT_DEFAULT_W);

      localStorage.setItem(RIGHT_PANEL_WIDTH_KEY, '20');
      expect(loadRightPanelWidth()).toBe(RIGHT_MIN_W);
    });
  });
});
