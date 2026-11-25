import type { IncomingHttpHeaders } from "node:http";

// ─── Loopback peer predicate (single source of truth) ────────────
// CrowdOS §19 is a single-user local-app threat model, so "same machine" is
// the trust boundary for keyless access. REST (shared/auth/auth-gate.ts) and
// sockets (shared/sockets/socket-auth.ts) MUST agree on it exactly — if the two
// boundaries drift, one transport becomes a way around the other.
//
// Lives in Shared (gate-exempt per the Domain Facade Standard) so neither
// transport has to import the other: socket-auth already imports auth-gate, so
// auth-gate importing socket-auth would be a cycle.

/**
 * True for same-machine peers: IPv4/IPv6 loopback, including the IPv4-mapped
 * form Node reports for a loopback client on a dual-stack socket.
 */
export function isLoopbackPeer(address: string | undefined | null): boolean {
  if (!address) return false;
  const host = address.trim().toLowerCase();
  return host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1";
}

const PROXY_HOP_HEADERS = [
  "via",
  "cf-connecting-ip",
  "true-client-ip",
  "x-client-ip",
  "fastly-client-ip",
  "x-cluster-client-ip",
] as const;

function readHeaderList(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  name: string,
): string[] | null {
  let raw = headers[name];
  if (raw === undefined) {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) {
        raw = v;
        break;
      }
    }
  }
  if (raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  return list;
}

function stripOptionalPortAndBrackets(raw: string): string {
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  if (!value) return "";
  if (value.startsWith("[")) {
    const closeIdx = value.indexOf("]");
    if (closeIdx <= 1) return "";
    const suffix = value.slice(closeIdx + 1);
    if (suffix && !/^:\d+$/.test(suffix)) return "";
    return value.slice(1, closeIdx).trim();
  }
  const firstColon = value.indexOf(":");
  if (firstColon !== -1 && firstColon === value.lastIndexOf(":")) {
    const portPart = value.slice(firstColon + 1);
    if (/^\d+$/.test(portPart)) {
      return value.slice(0, firstColon).trim();
    }
    return "";
  }
  return value;
}

function areAllIpsLoopback(values: string[]): boolean {
  const parts = values.flatMap((v) => v.split(",")).map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) return false;
  return parts.every((p) => isLoopbackPeer(stripOptionalPortAndBrackets(p)));
}

function isForwardedLoopbackOnly(values: string[]): boolean {
  const elements = values.flatMap((v) => v.split(",")).map((s) => s.trim());
  if (elements.length === 0 || elements.some((e) => e.length === 0)) return false;
  for (const element of elements) {
    const params = element.split(";").map((p) => p.trim()).filter(Boolean);
    const forValues = params
      .filter((p) => p.toLowerCase().startsWith("for="))
      .map((p) => p.slice(4).trim());
    if (forValues.length === 0) return false;
    if (!forValues.every((fv) => isLoopbackPeer(stripOptionalPortAndBrackets(fv)))) {
      return false;
    }
  }
  return true;
}

function isForwardedHostLoopback(values: string[]): boolean {
  const parts = values.flatMap((v) => v.split(",")).map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) return false;
  return parts.every((p) => {
    const host = stripOptionalPortAndBrackets(p).toLowerCase();
    return host === "localhost" || isLoopbackPeer(host);
  });
}

/**
 * Proxy-aware loopback trust check: requires a loopback socket peer AND rejects
 * requests carrying non-loopback proxy-forwarded client addresses or external
 * proxy-hop headers.
 */
export function isDirectLoopbackPeer(
  address: string | undefined | null,
  headers?: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
): boolean {
  if (!isLoopbackPeer(address)) return false;
  if (!headers) return true;

  for (const proxyHeader of PROXY_HOP_HEADERS) {
    const values = readHeaderList(headers, proxyHeader);
    if (values !== null && values.some((v) => v.trim().length > 0)) {
      return false;
    }
  }

  const xff = readHeaderList(headers, "x-forwarded-for");
  if (xff !== null && !areAllIpsLoopback(xff)) return false;

  const realIp = readHeaderList(headers, "x-real-ip");
  if (realIp !== null && !areAllIpsLoopback(realIp)) return false;

  const forwarded = readHeaderList(headers, "forwarded");
  if (forwarded !== null && !isForwardedLoopbackOnly(forwarded)) return false;

  const xfh = readHeaderList(headers, "x-forwarded-host");
  if (xfh !== null && !isForwardedHostLoopback(xfh)) return false;

  return true;
}

