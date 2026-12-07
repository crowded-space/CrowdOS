import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { Guard } from "./safety/guard.js";
import { resolveToolRoot } from "./tool-root.js";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./tool-types.js";

const MAX_READ_BYTES = 1_048_576; // 1MB — matches read_workspace_local cap
const DEFAULT_GREP_MAX_MATCHES = 100;
const HARD_GREP_MAX_MATCHES = 500;
const MAX_GREP_LINE_CHARS = 300;
const MAX_GREP_PATTERN_CHARS = 500;
const DEFAULT_GLOB_MAX_RESULTS = 200;
const HARD_GLOB_MAX_RESULTS = 1000;
const MAX_WALK_FILES = 10_000;
const BINARY_PROBE_BYTES = 8192;

const SKIPPED_DIR_NAMES = new Set<string>([
  ".git",
  "node_modules",
  ".ssh",
  ".aws",
  ".gnupg",
]);

function checkAborted(ctx: ToolExecutionContext | undefined, toolId: string): ToolResult | null {
  if (ctx?.abortSignal?.aborted) {
    return {
      success: false,
      output: "",
      error: `Tool "${toolId}" execution aborted by caller.`,
    };
  }
  return null;
}

function toPosixRelative(rootReal: string, absPath: string): string {
  const rel = path.relative(rootReal, absPath);
  return rel.split(path.sep).join("/");
}

/**
 * Compile a glob pattern (*, **, ?, {a,b}) into a RegExp matching POSIX relative paths.
 * Patterns without a slash (e.g. "*.ts") match either the full relative path or basename.
 */
export function compileGlobMatcher(pattern: string): (relPosixPath: string) => boolean {
  const trimmed = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed) return () => false;

  const hasSlash = trimmed.includes("/");
  const regexStr = globToRegexSource(trimmed);
  const re = new RegExp(`^${regexStr}$`, process.platform === "win32" ? "i" : "");

  if (!hasSlash) {
    return (relPosixPath: string) => {
      const normalized = relPosixPath.replace(/\\/g, "/");
      const base = normalized.includes("/")
        ? normalized.slice(normalized.lastIndexOf("/") + 1)
        : normalized;
      return re.test(base) || re.test(normalized);
    };
  }

  return (relPosixPath: string) => re.test(relPosixPath.replace(/\\/g, "/"));
}

function globToRegexSource(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // Handle "**/" as zero-or-more path segments, trailing "**" as anything
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const closeIdx = glob.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const alternatives = glob
          .slice(i + 1, closeIdx)
          .split(",")
          .map((alt) => alt.replace(/[.+^${}()|[\]\\]/g, "\\$&"));
        out += `(?:${alternatives.join("|")})`;
        i = closeIdx + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function isHiddenSensitiveName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (SKIPPED_DIR_NAMES.has(lower)) return true;
  return false;
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

interface walkEntry {
  absPath: string;
  relPosix: string;
}

/**
 * Safely enumerate workspace files under `startReal`, enforcing:
 * - workspace root containment (`Guard.isInsideRoot`)
 * - `Guard.isPathBlacklisted` & skipped dir names (`.git`, `node_modules`, sensitive dotfiles)
 * - symlink realpath verification (never escapes `rootReal`, never follows blacklisted targets, cycle-safe)
 * - cooperative `AbortSignal` cancellation
 */
async function* walkWorkspaceFiles(opts: {
  rootReal: string;
  startReal: string;
  signal?: AbortSignal;
}): AsyncGenerator<walkEntry, void, unknown> {
  const { rootReal, startReal, signal } = opts;
  const startStat = await fs.stat(startReal).catch(() => null);
  if (!startStat) return;

  if (startStat.isFile()) {
    if (!Guard.isPathBlacklisted(startReal) && Guard.isInsideRoot(startReal, rootReal)) {
      yield { absPath: startReal, relPosix: toPosixRelative(rootReal, startReal) };
    }
    return;
  }

  if (!startStat.isDirectory()) return;

  const visitedDirs = new Set<string>([
    process.platform === "win32" ? startReal.toLowerCase() : startReal,
  ]);
  const stack: string[] = [startReal];
  let yieldedFiles = 0;

  while (stack.length > 0 && yieldedFiles < MAX_WALK_FILES) {
    if (signal?.aborted) return;
    const currentDir = stack.pop()!;

    let entries: Dirent[];
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Deterministic lexical order (push in reverse onto LIFO stack)
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const childDirs: string[] = [];
    for (const entry of entries) {
      if (signal?.aborted) return;
      const name = entry.name;
      if (isHiddenSensitiveName(name)) continue;

      const candidateAbs = path.join(currentDir, name);
      if (Guard.isPathBlacklisted(candidateAbs)) continue;

      if (entry.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await fs.realpath(candidateAbs);
        } catch {
          continue;
        }
        if (!Guard.isInsideRoot(targetReal, rootReal)) continue;
        if (Guard.isPathBlacklisted(targetReal)) continue;
        if (isHiddenSensitiveName(path.basename(targetReal))) continue;

        const st = await fs.stat(targetReal).catch(() => null);
        if (!st) continue;
        if (st.isDirectory()) {
          const dirKey = process.platform === "win32" ? targetReal.toLowerCase() : targetReal;
          if (!visitedDirs.has(dirKey)) {
            visitedDirs.add(dirKey);
            childDirs.push(targetReal);
          }
        } else if (st.isFile()) {
          yieldedFiles += 1;
          yield { absPath: targetReal, relPosix: toPosixRelative(rootReal, candidateAbs) };
          if (yieldedFiles >= MAX_WALK_FILES) return;
        }
      } else if (entry.isDirectory()) {
        const dirKey = process.platform === "win32" ? candidateAbs.toLowerCase() : candidateAbs;
        if (!visitedDirs.has(dirKey)) {
          visitedDirs.add(dirKey);
          childDirs.push(candidateAbs);
        }
      } else if (entry.isFile()) {
        yieldedFiles += 1;
        yield { absPath: candidateAbs, relPosix: toPosixRelative(rootReal, candidateAbs) };
        if (yieldedFiles >= MAX_WALK_FILES) return;
      }
    }

    for (let i = childDirs.length - 1; i >= 0; i--) {
      stack.push(childDirs[i]);
    }
  }
}

/**
 * Native `read_file` handler with optional 1-based inclusive line ranges and line numbering.
 * Calling `{ path }` with no range/lineNumbers stays byte-identical to legacy behavior.
 */
export async function readFileHandler(
  args: Record<string, any>,
  ctx: ToolExecutionContext,
): Promise<ToolResult> {
  const aborted = checkAborted(ctx, "read_file");
  if (aborted) return aborted;

  try {
    const resolved = await Guard.validatePath(args.path, await resolveToolRoot(ctx));
    const st = await fs.stat(resolved).catch(() => null);
    if (st && st.size > MAX_READ_BYTES) {
      return {
        success: false,
        output: "",
        error: `File is ${st.size} bytes, over the ${MAX_READ_BYTES}-byte read cap: ${args.path}`,
      };
    }

    const hasStart = args.startLine !== undefined && args.startLine !== null;
    const hasEnd = args.endLine !== undefined && args.endLine !== null;
    const isRanged = hasStart || hasEnd;

    let startLine: number | undefined;
    let endLine: number | undefined;
    if (hasStart) {
      startLine = Number(args.startLine);
      if (!Number.isInteger(startLine) || startLine < 1) {
        return { success: false, output: "", error: `Invalid startLine (${args.startLine}): must be a positive integer >= 1.` };
      }
    }
    if (hasEnd) {
      endLine = Number(args.endLine);
      if (!Number.isInteger(endLine) || endLine < 1) {
        return { success: false, output: "", error: `Invalid endLine (${args.endLine}): must be a positive integer >= 1.` };
      }
    }
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      return {
        success: false,
        output: "",
        error: `Invalid line range: endLine (${endLine}) must be >= startLine (${startLine}).`,
      };
    }

    const abortedBeforeRead = checkAborted(ctx, "read_file");
    if (abortedBeforeRead) return abortedBeforeRead;

    const content = await fs.readFile(resolved, "utf8");
    const showLineNumbers =
      typeof args.lineNumbers === "boolean" ? args.lineNumbers : isRanged;

    if (!isRanged && !showLineNumbers) {
      return {
        success: true,
        output: content.length > MAX_READ_BYTES ? `${content.slice(0, MAX_READ_BYTES)}…[truncated]` : content,
      };
    }

    const rawLines = content.length === 0 ? [] : content.split("\n");
    // Drop synthetic empty trailing line created by trailing newline when slicing
    const lines =
      rawLines.length > 0 && rawLines[rawLines.length - 1] === ""
        ? rawLines.slice(0, -1)
        : rawLines;

    if (lines.length === 0) {
      return { success: true, output: "" };
    }

    const from = startLine ?? 1;
    if (from > lines.length) {
      return {
        success: false,
        output: "",
        error: `Requested startLine ${from} exceeds file length (${lines.length} lines): ${args.path}`,
      };
    }
    const to = Math.min(endLine ?? lines.length, lines.length);

    const rendered: string[] = [];
    for (let lineNum = from; lineNum <= to; lineNum++) {
      const lineText = lines[lineNum - 1].replace(/\r$/, "");
      rendered.push(showLineNumbers ? `${lineNum}: ${lineText}` : lineText);
    }

    const output = rendered.join("\n");
    return {
      success: true,
      output: output.length > MAX_READ_BYTES ? `${output.slice(0, MAX_READ_BYTES)}…[truncated]` : output,
    };
  } catch (err: any) {
    return { success: false, output: "", error: err?.message || String(err) };
  }
}

export async function grepFilesHandler(
  args: Record<string, any>,
  ctx: ToolExecutionContext,
): Promise<ToolResult> {
  const aborted = checkAborted(ctx, "grep_files");
  if (aborted) return aborted;

  try {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (!pattern) {
      return { success: false, output: "", error: "grep_files requires a non-empty string pattern." };
    }
    if (pattern.length > MAX_GREP_PATTERN_CHARS) {
      return {
        success: false,
        output: "",
        error: `grep_files pattern exceeds maximum length of ${MAX_GREP_PATTERN_CHARS} characters.`,
      };
    }

    const caseSensitive = typeof args.caseSensitive === "boolean" ? args.caseSensitive : true;
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch (reErr: any) {
      return {
        success: false,
        output: "",
        error: `Invalid regular expression pattern "${pattern}": ${reErr?.message || String(reErr)}`,
      };
    }

    const rawMax = args.maxMatches !== undefined ? Number(args.maxMatches) : DEFAULT_GREP_MAX_MATCHES;
    const maxMatches = Number.isFinite(rawMax)
      ? Math.max(1, Math.min(HARD_GREP_MAX_MATCHES, Math.floor(rawMax)))
      : DEFAULT_GREP_MAX_MATCHES;

    const toolRoot = await resolveToolRoot(ctx);
    const rootDir = await Guard.getWorkspaceDir(toolRoot);
    const rootReal = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
    const startReal = await Guard.validatePath(args.path || ".", toolRoot);
    const globMatcher = typeof args.glob === "string" && args.glob.trim()
      ? compileGlobMatcher(args.glob)
      : null;

    const matches: string[] = [];
    let truncated = false;

    for await (const entry of walkWorkspaceFiles({
      rootReal,
      startReal,
      signal: ctx?.abortSignal,
    })) {
      const midAbort = checkAborted(ctx, "grep_files");
      if (midAbort) return midAbort;

      if (globMatcher && !globMatcher(entry.relPosix)) continue;

      const st = await fs.stat(entry.absPath).catch(() => null);
      if (!st || !st.isFile() || st.size > MAX_READ_BYTES) continue;

      let buf: Buffer;
      try {
        buf = await fs.readFile(entry.absPath);
      } catch {
        continue;
      }
      if (isLikelyBinaryBuffer(buf)) continue;

      const text = buf.toString("utf8");
      const lines = text.split("\n");
      for (let idx = 0; idx < lines.length; idx++) {
        if (ctx?.abortSignal?.aborted) {
          return { success: false, output: "", error: 'Tool "grep_files" execution aborted by caller.' };
        }
        const line = lines[idx].replace(/\r$/, "");
        if (regex.test(line)) {
          const clipped =
            line.length > MAX_GREP_LINE_CHARS
              ? `${line.slice(0, MAX_GREP_LINE_CHARS)}…`
              : line;
          matches.push(`${entry.relPosix}:${idx + 1}: ${clipped}`);
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }

    const postAbort = checkAborted(ctx, "grep_files");
    if (postAbort) return postAbort;

    if (matches.length === 0) {
      return { success: true, output: "No matches found." };
    }
    if (truncated) {
      matches.push(`... [truncated at ${maxMatches} matches]`);
    }
    return { success: true, output: matches.join("\n") };
  } catch (err: any) {
    return { success: false, output: "", error: err?.message || String(err) };
  }
}

export async function globFilesHandler(
  args: Record<string, any>,
  ctx: ToolExecutionContext,
): Promise<ToolResult> {
  const aborted = checkAborted(ctx, "glob_files");
  if (aborted) return aborted;

  try {
    const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
    if (!pattern) {
      return { success: false, output: "", error: "glob_files requires a non-empty string pattern." };
    }

    const rawMax = args.maxResults !== undefined ? Number(args.maxResults) : DEFAULT_GLOB_MAX_RESULTS;
    const maxResults = Number.isFinite(rawMax)
      ? Math.max(1, Math.min(HARD_GLOB_MAX_RESULTS, Math.floor(rawMax)))
      : DEFAULT_GLOB_MAX_RESULTS;

    const toolRoot = await resolveToolRoot(ctx);
    const rootDir = await Guard.getWorkspaceDir(toolRoot);
    const rootReal = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
    const startReal = await Guard.validatePath(args.path || ".", toolRoot);
    const matcher = compileGlobMatcher(pattern);

    const matched: string[] = [];
    let truncated = false;

    for await (const entry of walkWorkspaceFiles({
      rootReal,
      startReal,
      signal: ctx?.abortSignal,
    })) {
      const midAbort = checkAborted(ctx, "glob_files");
      if (midAbort) return midAbort;

      const matchTarget =
        startReal === rootReal
          ? entry.relPosix
          : toPosixRelative(startReal, entry.absPath);

      if (matcher(matchTarget) || matcher(entry.relPosix)) {
        matched.push(entry.relPosix);
        if (matched.length >= maxResults) {
          truncated = true;
          break;
        }
      }
    }

    const postAbort = checkAborted(ctx, "glob_files");
    if (postAbort) return postAbort;

    if (matched.length === 0) {
      return { success: true, output: "No matching files found." };
    }
    matched.sort();
    if (truncated) {
      matched.push(`... [truncated at ${maxResults} results]`);
    }
    return { success: true, output: matched.join("\n") };
  } catch (err: any) {
    return { success: false, output: "", error: err?.message || String(err) };
  }
}

export function registerCodeSearchTools(registry: { register: (def: ToolDefinition) => void }): void {
  registry.register({
    id: "grep_files",
    name: "grep_files",
    displayName: "Grep Files",
    description:
      "Search file contents inside the sandboxed workspace using a regular expression, skipping .git, node_modules, and blacklisted sensitive files.",
    category: "filesystem",
    sourceType: "native",
    effectClass: "read",
    dangerLevel: "safe",
    authLevelRequired: 3,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression pattern to search for" },
        path: { type: "string", description: "Optional subdirectory or file path relative to workspace root (default '.')" },
        glob: { type: "string", description: "Optional glob filter (e.g. '*.ts', 'src/**/*.tsx')" },
        maxMatches: { type: "integer", description: "Maximum number of matching lines to return (default 100, max 500)" },
        caseSensitive: { type: "boolean", description: "Case-sensitive regex matching (default true)" },
      },
      required: ["pattern"],
    },
    handler: grepFilesHandler,
  });

  registry.register({
    id: "glob_files",
    name: "glob_files",
    displayName: "Glob Files",
    description:
      "Find files inside the sandboxed workspace matching a glob pattern (*, **, ?, {a,b}), skipping .git, node_modules, and blacklisted sensitive files.",
    category: "filesystem",
    sourceType: "native",
    effectClass: "read",
    dangerLevel: "safe",
    authLevelRequired: 3,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern to match (e.g. '**/*.ts', 'src/*.json')" },
        path: { type: "string", description: "Optional starting subdirectory relative to workspace root (default '.')" },
        maxResults: { type: "integer", description: "Maximum number of file paths to return (default 200, max 1000)" },
      },
      required: ["pattern"],
    },
    handler: globFilesHandler,
  });
}
