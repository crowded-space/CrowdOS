import { normalize, resolve, sep } from "node:path";

/**
 * Resolve an `app://` protocol request URL to a file path safely contained
 * inside `clientDistDir`, or return `null` on invalid URL / traversal escape.
 */
export function resolveAppProtocolFile(clientDistDir: string, reqUrl: string): string | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(reqUrl);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== "app:") return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0")) return null;
  if (pathname === "/" || pathname === "") pathname = "/index.html";

  const relPath = pathname.replace(/^[/\\]+/, "").replace(/\\/g, "/");
  const distBase = normalize(resolve(clientDistDir));
  const resolvedRaw = normalize(resolve(distBase, relPath || "index.html"));

  const normalizeCase = process.platform === "win32" ? (p: string) => p.toLowerCase() : (p: string) => p;
  const distCmp = normalizeCase(distBase);
  const distNorm =
    distCmp.length > 1 && !/^[a-z]:[\\/]?$/i.test(distCmp)
      ? distCmp.replace(/[\\/]+$/, "")
      : distCmp;
  const sepDist = distNorm.endsWith(sep) ? distNorm : `${distNorm}${sep}`;
  const resolvedNorm = normalizeCase(resolvedRaw);

  if (resolvedNorm === distNorm || resolvedNorm.startsWith(sepDist)) {
    return resolvedRaw;
  }
  return null;
}
