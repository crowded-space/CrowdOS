// Pure navigation / permission / external-URL guards for the desktop shell.

import { fileURLToPath } from "node:url";
import { normalize, sep } from "node:path";
import { rendererCandidates } from "../paths.js";

export interface NavigationGuardOptions {
  backendPort: number;
  devServerPort?: number;
  devServerUrl?: string;
  allowedRendererPaths?: string[];
}

export function isAllowedNavigation(
  url: string,
  opts: NavigationGuardOptions,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  switch (parsed.protocol) {
    case "app:":
      return true;
    case "file:": {
      try {
        const filePath = normalize(fileURLToPath(url)).toLowerCase();
        const candidates = opts.allowedRendererPaths ?? rendererCandidates();
        return candidates.some((c) => {
          const candidatePath = normalize(c).toLowerCase();
          const dir = candidatePath.replace(/index\.html$/, "");
          const dirWithSep = dir.endsWith(sep) ? dir : dir + sep;
          return filePath === candidatePath || filePath.startsWith(dirWithSep);
        });
      } catch {
        return false;
      }
    }
    case "http:":
    case "ws:": {
      const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
      if (!isLoopback) return false;
      const portNum = Number(parsed.port);
      if (portNum === opts.backendPort) return true;
      if (opts.devServerPort && portNum === opts.devServerPort) return true;
      if (opts.devServerUrl) {
        try {
          if (parsed.origin === new URL(opts.devServerUrl).origin) return true;
        } catch {
          // ignore malformed devServerUrl
        }
      }
      return false;
    }
    default:
      return false;
  }
}

export const EXTERNAL_HTTPS_ALLOWLIST: readonly string[] = [];

function isLoopbackOrUnspecifiedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h === "[::1]" ||
    h === "::1" ||
    h === "[::]" ||
    h === "::" ||
    h === "[::ffff:127.0.0.1]"
  ) {
    return true;
  }
  return /^127(?:\.\d{1,3}){1,3}$/.test(h);
}

export function isAllowedExternal(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  // Block loopback/unspecified hosts from openExternal to prevent local port confusion.
  if (isLoopbackOrUnspecifiedHost(parsed.hostname)) {
    return false;
  }
  if (EXTERNAL_HTTPS_ALLOWLIST.length > 0) {
    return EXTERNAL_HTTPS_ALLOWLIST.includes(parsed.hostname.toLowerCase());
  }
  return true;
}

export type DesktopPermission =
  | "camera"
  | "microphone"
  | "geolocation"
  | "notifications";

export function getPermissionDecision(
  permission: DesktopPermission,
): boolean {
  return permission === "notifications";
}
