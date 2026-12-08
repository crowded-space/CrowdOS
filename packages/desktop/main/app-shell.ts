import { DESKTOP_SECURITY } from "../security-policy.js";
// @ts-ignore - electron is an optional peer dependency; type-only import.
import type { App, BrowserWindow, BrowserWindowConstructorOptions } from "electron";

// Structural shapes so this module stays importable and testable without Electron.
export interface ElectronAppHandle {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
  removeAllListeners?(event: string): unknown;
}

export interface ElectronBrowserWindowStatic {
  new (options: BrowserWindowConstructorOptions): BrowserWindow;
}

export interface DesktopShellHandles {
  app: App & ElectronAppHandle;
  BrowserWindow: ElectronBrowserWindowStatic;
}

export interface CreateMainWindowOptions {
  preloadPath: string;
  icon?: string;
}

export interface WindowBoundsLike {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export function shouldPersistWindowBounds(
  bounds: WindowBoundsLike,
  state?: { isMinimized?: boolean; isMaximized?: boolean },
): boolean {
  if (state?.isMinimized || state?.isMaximized) return false;
  if (typeof bounds.x === "number" && bounds.x <= -10000) return false;
  if (typeof bounds.y === "number" && bounds.y <= -10000) return false;
  if (bounds.width < 200 || bounds.height < 200) return false;
  return true;
}

export function buildMainWindowOptions(
  opts: CreateMainWindowOptions,
): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 800,
    show: false,
    backgroundColor: "#0A0A0B",
    ...(opts.icon ? { icon: opts.icon } : {}),
    webPreferences: {
      preload: opts.preloadPath,
      contextIsolation: DESKTOP_SECURITY.contextIsolation,
      sandbox: DESKTOP_SECURITY.sandbox,
      nodeIntegration: DESKTOP_SECURITY.nodeIntegration,
      webSecurity: DESKTOP_SECURITY.webSecurity,
      backgroundThrottling: false,
    },
  };
}

export function createMainWindow(
  handles: DesktopShellHandles,
  opts: CreateMainWindowOptions,
): BrowserWindow {
  return new handles.BrowserWindow(buildMainWindowOptions(opts));
}

// Single-instance lock: second launches quit so only one backend owns the port.
export function ensureSingleInstanceLock(handles: DesktopShellHandles): boolean {
  const gotLock = handles.app.requestSingleInstanceLock();
  if (!gotLock) {
    handles.app.quit();
    return false;
  }
  return true;
}

export function registerCrowdosProtocol(
  handles: DesktopShellHandles,
  onDeepLink?: (url: string) => void,
): void {
  try {
    (handles.app as unknown as { setAsDefaultProtocolClient?: (scheme: string) => void }).setAsDefaultProtocolClient?.(
      "crowdos",
    );
  } catch {
    // Best-effort: protocol registration must never break startup.
  }
  if (!onDeepLink) return;
  try {
    const appAny = handles.app as unknown as {
      on(event: string, listener: (...args: unknown[]) => void): unknown;
    };
    appAny.on("second-instance", (...args: unknown[]) => {
      try {
        const commandLine = args[1];
        const url = extractDeepLinkFromArgv(
          Array.isArray(commandLine) ? (commandLine as string[]) : [],
        );
        if (url) onDeepLink(url);
      } catch {
        // ignore malformed second-instance argv
      }
    });
    appAny.on("open-url", (...args: unknown[]) => {
      try {
        const raw = args[1];
        const parsed = parseCrowdosUrl(typeof raw === "string" ? raw : String(raw ?? ""));
        if (parsed) onDeepLink(parsed);
      } catch {
        // ignore malformed open-url payloads
      }
    });
  } catch {
    // Best-effort: listener wiring must never break startup.
  }
}

export function parseCrowdosUrl(url: string): string | null {
  if (typeof url !== "string") return null;
  let cleaned = url.trim();
  if (cleaned.length >= 2) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      cleaned = cleaned.slice(1, -1).trim();
    }
  }
  if (!cleaned) return null;
  if (!/^crowdos:\/\//i.test(cleaned)) return null;
  return cleaned;
}

export function extractDeepLinkFromArgv(argv: string[]): string | null {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const idx = arg.toLowerCase().indexOf("crowdos://");
    if (idx === -1) continue;
    let candidate = arg.slice(idx).trim();
    const ws = candidate.search(/\s/);
    if (ws !== -1) candidate = candidate.slice(0, ws);
    candidate = candidate.replace(/['",;]+$/g, "").trim();
    const parsed = parseCrowdosUrl(candidate);
    if (parsed) return parsed;
  }
  return null;
}

const SHUTDOWN_TIMEOUT_MS = 10_000;

export function installGracefulShutdown(
  handles: DesktopShellHandles,
  onShutdown: () => Promise<void>,
): void {
  let isQuitting = false;
  handles.app.on("before-quit", ((event: { preventDefault: () => void }) => {
    if (isQuitting) return;
    try {
      event.preventDefault();
    } catch {
      // ignore
    }
    isQuitting = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.error("[desktop] shutdown timed out after 10s; forcing quit");
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
        (timer as unknown as { unref: () => void }).unref();
      }
    });
    void Promise.race([Promise.resolve(onShutdown()), timeout])
      .catch((err) => {
        console.error("[desktop] shutdown error:", err);
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
        handles.app.quit();
      });
  }) as (...a: never[]) => void);
  handles.app.on("window-all-closed", () => {
    handles.app.quit();
  });
}
